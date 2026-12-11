import api from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { graph, types as twgTypes } from '@forge/teamwork-graph';
import { hydratePlans, markPlanTwgIngested, queryHandoffPlans } from './historyStore';
import { mapWithConcurrency } from './queryUtils';
import { ExecutedHandoffPlan, TwgCollaborationEdge } from './types';

const TWG_CONNECTION_PREFIX = 'baton:twg:conn:';
const LEGACY_TWG_CONNECTIONS_KEY = 'baton:twg:connections:v1';
const TWG_INGEST_BATCH_SIZE = 100;

function buildTwgConnectionKey(connectionId: string): string {
  const safeId = connectionId.trim().replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 128);
  return `${TWG_CONNECTION_PREFIX}${safeId}`;
}

/**
 * Everyone who is allowed to see a handoff plan in Baton: outgoing owner, executor,
 * and every incoming backup owner. Graph objects are restricted to exactly these users.
 */
export function getPlanParticipantAccountIds(plan: ExecutedHandoffPlan): string[] {
  const ids = new Set<string>();
  for (const id of [
    plan.outgoingAccountId,
    plan.executedByAccountId,
    ...plan.tickets.filter((t) => t.reassigned).map((t) => t.newAssigneeAccountId),
  ]) {
    const trimmed = id?.trim();
    if (trimmed) ids.add(trimmed);
  }
  return Array.from(ids);
}

interface TeamworkGraphCapableUser {
  requestTeamworkGraph?: (
    query: string,
    variables?: Record<string, unknown>
  ) => Promise<{ data?: Record<string, unknown> | null; errors?: unknown[] }>;
}

function toUserAri(accountId: string): string {
  return accountId.startsWith('ari:') ? accountId : `ari:cloud:identity::user/${accountId}`;
}

function extractAccountIdFromAri(ariOrId: string): string {
  const match = ariOrId.match(/user\/(.+)$/);
  return match?.[1] ?? ariOrId;
}

export interface TwgContextSignals {
  edges: TwgCollaborationEdge[];
  connectedWorkItemCount: number;
  connected: boolean;
}

/**
 * Queries Atlassian Teamwork Graph using official curated GraphQL queries
 * (`atlassianUserAssignedJiraWorkItems`, `atlassianUserInTeams`, `atlassianTeamMembers`)
 * with Atlassian user ARIs (`ari:cloud:identity::user/<accountId>`).
 * Gracefully degrades if Teamwork Graph preview is not enabled on a tenant.
 */
export async function fetchTeamworkGraphContext(
  outgoingAccountId: string
): Promise<TwgContextSignals> {
  try {
    const asUser = api.asUser() as unknown as TeamworkGraphCapableUser;
    if (typeof asUser.requestTeamworkGraph !== 'function') {
      return { edges: [], connectedWorkItemCount: 0, connected: false };
    }

    const userAri = toUserAri(outgoingAccountId);
    let connected = false;
    let connectedWorkItemCount = 0;
    const edgesByTarget = new Map<string, TwgCollaborationEdge>();

    // 1. Official curated query: user's assigned Jira work items in Teamwork Graph
    const assignedWorkQuery = `
      query BatonAssignedWork($userId: ID!) {
        atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25) {
          edges {
            node {
              ... on JiraWorkItem {
                id
                title
              }
            }
          }
        }
      }
    `;

    try {
      const workRes = await asUser.requestTeamworkGraph(assignedWorkQuery, { userId: userAri });
      if (!workRes.errors?.length && workRes.data) {
        connected = true;
        const conn = workRes.data.atlassianUserAssignedJiraWorkItems as
          | { edges?: Array<Record<string, unknown>> }
          | undefined;
        connectedWorkItemCount = conn?.edges?.length ?? 0;
      }
    } catch {
      // Continue to team collaboration query if work-item query is unavailable
    }

    // 2. Official curated queries: teams the user belongs to -> teammates in those teams
    const userTeamsQuery = `
      query BatonUserTeams($userId: ID!) {
        atlassianUserInTeams(userId: $userId, first: 5) {
          edges {
            node {
              ... on AtlassianTeam {
                id
                displayName
              }
            }
          }
        }
      }
    `;

    try {
      const teamsRes = await asUser.requestTeamworkGraph(userTeamsQuery, { userId: userAri });
      if (!teamsRes.errors?.length && teamsRes.data) {
        connected = true;
        const teamsConn = teamsRes.data.atlassianUserInTeams as
          | { edges?: Array<{ node?: { id?: string; displayName?: string } }> }
          | undefined;
        const teamIds = (teamsConn?.edges ?? [])
          .map((e) => e.node?.id)
          .filter((id): id is string => Boolean(id))
          .slice(0, 3);

        const teamMembersQuery = `
          query BatonTeamMembers($teamAri: ID!) {
            atlassianTeamMembers(teamAri: $teamAri, first: 25) {
              edges {
                node {
                  ... on AtlassianUser {
                    id
                    name
                  }
                }
              }
            }
          }
        `;

        const memberResponses = await Promise.all(
          teamIds.map((teamAri) =>
            asUser.requestTeamworkGraph!(teamMembersQuery, { teamAri }).catch(() => null)
          )
        );

        for (const res of memberResponses) {
          if (!res || res.errors?.length || !res.data) continue;
          const membersConn = res.data.atlassianTeamMembers as
            | { edges?: Array<{ node?: { id?: string; name?: string } }> }
            | undefined;

          for (const edge of membersConn?.edges ?? []) {
            const rawId = edge.node?.id;
            if (!rawId) continue;
            const targetAccountId = extractAccountIdFromAri(rawId);
            if (!targetAccountId || targetAccountId === outgoingAccountId) continue;

            const existing = edgesByTarget.get(targetAccountId);
            if (existing) {
              existing.weight += 2;
            } else {
              edgesByTarget.set(targetAccountId, {
                sourceAccountId: outgoingAccountId,
                targetAccountId,
                targetDisplayName: edge.node?.name,
                weight: 2,
                relationType: 'TEAM_COLLABORATOR',
              });
            }
          }
        }
      }
    } catch {
      // Gracefully degrade if team graph scope is unavailable on the tenant
    }

    return {
      edges: Array.from(edgesByTarget.values()),
      connectedWorkItemCount,
      connected,
    };
  } catch (err) {
    console.warn('Baton: Teamwork Graph read unavailable, falling back to Jira/Confluence signals', err);
    return { edges: [], connectedWorkItemCount: 0, connected: false };
  }
}

export interface TwgIngestionResult {
  ingested: boolean;
  acceptedCount: number;
  rejectedCount: number;
  connectionCount: number;
  entityIds: string[];
  reason?: 'no_active_connection' | 'empty_input' | 'partial_failure' | 'error';
  errors: string[];
}

export interface TwgConnectionChangeRequest {
  action?: 'CREATED' | 'UPDATED' | 'DELETED' | string;
  connectionId?: string;
  configProperties?: Record<string, unknown>;
}

export async function listTwgConnectionIds(): Promise<string[]> {
  const ids = new Set<string>();
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(TWG_CONNECTION_PREFIX))
        .limit(50);
      if (cursor) {
        query = query.cursor(cursor);
      }
      const res = await query.getMany();
      for (const entry of res.results ?? []) {
        const val = entry.value;
        if (typeof val === 'string' && val.trim().length > 0) {
          ids.add(val.trim());
        }
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
  } catch (err) {
    console.warn('Baton: unable to query per-connection TWG keys from KVS', err);
  }

  // Backwards-compatible read of legacy single-key connection array
  try {
    const legacy = (await kvs.get(LEGACY_TWG_CONNECTIONS_KEY)) as string[] | undefined;
    if (Array.isArray(legacy)) {
      for (const id of legacy) {
        if (typeof id === 'string' && id.trim().length > 0) {
          ids.add(id.trim());
        }
      }
    }
  } catch (err) {
    console.warn('Baton: unable to read legacy TWG connector connections from KVS', err);
  }

  return Array.from(ids);
}

export async function registerTwgConnection(connectionId: string): Promise<string[]> {
  const trimmed = connectionId.trim();
  if (!trimmed) return listTwgConnectionIds();
  // Write per-connection key so concurrent onConnectionChange events never overwrite each other
  await kvs.set(buildTwgConnectionKey(trimmed), trimmed);
  return listTwgConnectionIds();
}

export async function unregisterTwgConnection(connectionId: string): Promise<string[]> {
  const trimmed = connectionId.trim();
  if (trimmed) {
    await kvs.delete(buildTwgConnectionKey(trimmed));
    // Clean up legacy single-key array if present
    try {
      const legacy = (await kvs.get(LEGACY_TWG_CONNECTIONS_KEY)) as string[] | undefined;
      if (Array.isArray(legacy) && legacy.includes(trimmed)) {
        const remaining = legacy.filter((id) => id !== trimmed);
        if (remaining.length > 0) {
          await kvs.set(LEGACY_TWG_CONNECTIONS_KEY, remaining);
        } else {
          await kvs.delete(LEGACY_TWG_CONNECTIONS_KEY);
        }
      }
    } catch {
      // Non-fatal legacy cleanup
    }
  }
  return listTwgConnectionIds();
}

function resolvePlanStatusLabel(plan: ExecutedHandoffPlan): 'rolled-back' | 'reclaimed' | 'active' {
  if (plan.rolledBackAt) return 'rolled-back';
  if (plan.reclaimedAt) return 'reclaimed';
  return 'active';
}

function buildSearchablePlanContent(plan: ExecutedHandoffPlan): string {
  const status = resolvePlanStatusLabel(plan);
  const ackCount = Object.keys(plan.acknowledgments ?? {}).length;
  const lines: string[] = [
    `Baton Handoff Plan (${plan.id})`,
    `Status: ${status}`,
    `Outgoing Owner: ${plan.outgoingDisplayName}`,
    `Project: ${plan.projectKey ?? 'All Projects'}`,
    `Executed At: ${plan.executedAt}`,
    `Reassigned Tickets: ${plan.reassignedCount}/${plan.totalTickets} (Critical/High Risk: ${plan.criticalOrHighRiskCount}, Tribal Knowledge Gaps: ${plan.tribalKnowledgeGapCount}, Acknowledged: ${ackCount}/${plan.reassignedCount})`,
  ];

  if (plan.leaveStartDate || plan.returnDate) {
    lines.push(
      `Leave Window: ${plan.leaveStartDate ?? 'TBD'} to ${plan.returnDate ?? 'TBD'}`
    );
  }
  if (plan.confluenceDossierUrl) {
    lines.push(
      `Confluence Handoff Dossier: ${plan.confluenceDossierTitle ?? 'Handoff Dossier'} (${plan.confluenceDossierUrl})`
    );
  }
  if (plan.rolledBackAt) {
    lines.push(
      `Rolled Back: ${plan.rolledBackAt}${plan.rolledBackByDisplayName ? ` by ${plan.rolledBackByDisplayName}` : ''}`
    );
  }
  if (plan.reclaimedAt) {
    lines.push(`Reclaimed At: ${plan.reclaimedAt}`);
  }

  // Objects are restricted to plan participants, but still omit Jira ticket summaries and raw
  // manager notes so issue-level security and free-text notes never leave Jira/Baton.
  if (plan.tickets.length > 0) {
    lines.push('Tickets:');
    for (const t of plan.tickets) {
      const ack = plan.acknowledgments?.[t.issueKey];
      const ackNote = ack ? ` [Acknowledged by ${ack.acknowledgedByDisplayName}]` : '';
      lines.push(
        `- ${t.issueKey} -> ${t.newAssigneeDisplayName} (Risk ${t.riskScore}/100 ${t.riskLevel})${ackNote}`
      );
    }
  }

  return lines.join('\n');
}

/**
 * Deterministically maps an ExecutedHandoffPlan to a Teamwork Graph `atlassian:document`
 * object so it can be indexed and surfaced in Rovo Search and Rovo Chat.
 */
export function buildHandoffPlanGraphObject(
  plan: ExecutedHandoffPlan,
  siteBaseUrl?: string
): twgTypes.DocumentObject {
  const status = resolvePlanStatusLabel(plan);
  const statusTag =
    status === 'rolled-back' ? ' [Rolled Back]' : status === 'reclaimed' ? ' [Reclaimed]' : '';
  const projectTag = plan.projectKey ? ` (${plan.projectKey})` : '';
  const lastUpdatedAt = plan.rolledBackAt ?? plan.reclaimedAt ?? plan.executedAt;
  const parsedUpdateMs = new Date(lastUpdatedAt).getTime();
  const ackCount = Object.keys(plan.acknowledgments ?? {}).length;
  // Incorporate acknowledgment count so acknowledgment updates advance updateSequenceNumber monotonically.
  const updateSequenceNumber = (Number.isNaN(parsedUpdateMs) ? Date.now() : parsedUpdateMs) + ackCount;

  const cleanBase = (siteBaseUrl ?? plan.siteBaseUrl)?.trim().replace(/\/+$/, '');
  const fallbackUrl = cleanBase ? `${cleanBase}/jira` : 'https://www.atlassian.com/software/jira';
  const rawDossierUrl = plan.confluenceDossierUrl?.trim();
  const url =
    rawDossierUrl && /^https?:\/\//i.test(rawDossierUrl)
      ? rawDossierUrl
      : rawDossierUrl && cleanBase
        ? `${cleanBase}${rawDossierUrl.startsWith('/') ? '' : '/'}${rawDossierUrl}`
        : fallbackUrl;

  const labels = ['baton-handoff', status];
  if (plan.projectKey) {
    labels.push(plan.projectKey);
  }

  const descriptionParts = [
    `${plan.reassignedCount}/${plan.totalTickets} tickets reassigned`,
    `${plan.criticalOrHighRiskCount} Critical/High risk`,
  ];
  if (plan.leaveStartDate || plan.returnDate) {
    descriptionParts.push(`Leave: ${plan.leaveStartDate ?? 'TBD'} → ${plan.returnDate ?? 'TBD'}`);
  }
  if (plan.reassignedCount > 0) {
    descriptionParts.push(`${ackCount}/${plan.reassignedCount} acknowledged`);
  }

  return {
    schemaVersion: '1.0',
    id: plan.id,
    updateSequenceNumber,
    displayName: `Baton Handoff Plan: ${plan.outgoingDisplayName}${projectTag}${statusTag}`,
    description: descriptionParts.join(' • '),
    url,
    createdAt: plan.executedAt,
    lastUpdatedAt,
    // Participant-only native Atlassian user ACL (no external user-mapping call needed).
    permissions: [
      {
        accessControls: [
          {
            principals: getPlanParticipantAccountIds(plan).map((accountId) => ({
              type: 'USER' as const,
              atlassianAccountId: accountId,
            })),
          },
        ],
      },
    ],
    'atlassian:document': {
      type: {
        category: 'DOCUMENT',
        mimeType: 'text/plain',
      },
      content: {
        mimeType: 'text/plain',
        text: buildSearchablePlanContent(plan),
      },
      labels,
    },
  };
}

function extractAcceptedObjectId(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const rec = item as { id?: unknown; entityId?: Record<string, unknown> };
  if (typeof rec.id === 'string' && rec.id) return rec.id;
  const entityId = rec.entityId;
  if (entityId && typeof entityId === 'object') {
    const candidate = entityId.id ?? entityId.externalId ?? Object.values(entityId)[0];
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

function summarizeRejectedItems(rejected: unknown[]): Array<{ id?: string; reason: string }> {
  return rejected.slice(0, 10).map((item) => {
    if (!item || typeof item !== 'object') return { reason: 'rejected' };
    const rec = item as {
      id?: unknown;
      key?: { entityId?: Record<string, unknown> };
      error?: unknown;
      errors?: Array<{ key?: unknown; message?: unknown }>;
    };
    const id =
      (typeof rec.id === 'string' && rec.id) ||
      extractAcceptedObjectId(rec.key) ||
      undefined;
    const errorList = Array.isArray(rec.errors)
      ? rec.errors
          .map((e) => [e?.key, e?.message].filter((v) => typeof v === 'string' && v).join(': '))
          .filter(Boolean)
          .join('; ')
      : '';
    const reason =
      errorList || (typeof rec.error === 'string' && rec.error) || 'rejected';
    return { id, reason: reason.slice(0, 160) };
  });
}

/**
 * Ingests one or more ExecutedHandoffPlans into Atlassian Teamwork Graph via `@forge/teamwork-graph`.
 * Always inspects both `response.success` and `response.results?.rejected`, and degrades gracefully
 * when no `graph:connector` connection has been enabled yet on the tenant.
 */
export async function ingestHandoffPlansToTeamworkGraph(
  plans: ExecutedHandoffPlan[],
  options?: { connectionIds?: string[]; siteBaseUrl?: string }
): Promise<TwgIngestionResult> {
  if (plans.length === 0) {
    return {
      ingested: false,
      acceptedCount: 0,
      rejectedCount: 0,
      connectionCount: 0,
      entityIds: [],
      reason: 'empty_input',
      errors: [],
    };
  }

  const connectionIds = options?.connectionIds ?? (await listTwgConnectionIds());
  if (connectionIds.length === 0) {
    return {
      ingested: false,
      acceptedCount: 0,
      rejectedCount: 0,
      connectionCount: 0,
      entityIds: [],
      reason: 'no_active_connection',
      errors: [],
    };
  }

  const objects = plans.map((plan) => buildHandoffPlanGraphObject(plan, options?.siteBaseUrl));
  let acceptedCount = 0;
  let rejectedCount = 0;
  const errors: string[] = [];
  const entityIds: string[] = [];

  for (const connectionId of connectionIds) {
    for (let i = 0; i < objects.length; i += TWG_INGEST_BATCH_SIZE) {
      const batch = objects.slice(i, i + TWG_INGEST_BATCH_SIZE);
      try {
        const result = await graph.setObjects({
          connectionId,
          objects: batch,
        });

        const accepted = result.results?.accepted ?? [];
        const rejected = result.results?.rejected ?? [];
        acceptedCount += accepted.length;
        rejectedCount += rejected.length;

        if (!result.success || rejected.length > 0) {
          for (const item of accepted) {
            const acceptedId = extractAcceptedObjectId(item);
            if (acceptedId) {
              entityIds.push(`twg:${connectionId}:${acceptedId}`);
            }
          }
          const detail = result.error
            ? String(result.error)
            : `${rejected.length} object(s) rejected`;
          console.error('Baton: Teamwork Graph setObjects reported failure/rejections', {
            connectionId,
            acceptedCount: accepted.length,
            rejectedCount: rejected.length,
            rejectedSummary: summarizeRejectedItems(rejected),
            error: result.error ? String(result.error).slice(0, 160) : undefined,
          });
          errors.push(`connection ${connectionId}: ${detail}`);
        } else {
          for (const obj of batch) {
            entityIds.push(`twg:${connectionId}:${obj.id}`);
          }
        }
      } catch (err) {
        rejectedCount += batch.length;
        const message = err instanceof Error ? err.message : String(err);
        console.warn('Baton: Teamwork Graph setObjects threw an error', {
          connectionId,
          error: message,
        });
        errors.push(`connection ${connectionId}: ${message}`);
      }
    }
  }

  const ingested = acceptedCount > 0 && rejectedCount === 0 && errors.length === 0;
  return {
    ingested,
    acceptedCount,
    rejectedCount,
    connectionCount: connectionIds.length,
    entityIds,
    reason: ingested ? undefined : acceptedCount > 0 ? 'partial_failure' : 'error',
    errors,
  };
}

/**
 * Forge `graph:connector` `onConnectionChange` handler.
 * Note: Forge passes the request object directly as the first argument (not wrapped in event.payload).
 */
export async function onTwgConnectionChangeHandler(
  request: TwgConnectionChangeRequest
): Promise<{ success: boolean; message?: string }> {
  const action = request?.action?.toUpperCase();
  const connectionId = request?.connectionId?.trim();

  if (!connectionId) {
    console.warn('Baton: onTwgConnectionChangeHandler invoked without connectionId');
    return { success: false, message: 'Missing connectionId in connection change request.' };
  }

  if (action === 'DELETED' || action === 'UNINSTALLED') {
    await unregisterTwgConnection(connectionId);
    console.log(`Baton: TWG connector disconnected (${action}, ${connectionId})`);
    return { success: true };
  }

  await registerTwgConnection(connectionId);

  // Backfill only Handoff Plans that have not yet been synced to this connection
  const { plans: storedPlans } = await queryHandoffPlans({ limit: 50 });
  const acceptedPrefix = `twg:${connectionId}:`;
  const unsyncedPlans = storedPlans.filter(
    (plan) => !plan.twgEntityId?.startsWith(acceptedPrefix)
  );
  if (unsyncedPlans.length > 0) {
    const hydratedPlans = await hydratePlans(unsyncedPlans);
    const ingestion = await ingestHandoffPlansToTeamworkGraph(hydratedPlans, {
      connectionIds: [connectionId],
    });
    const acceptedEntityByPlanId = new Map<string, string>();
    for (const entityId of ingestion.entityIds) {
      if (entityId.startsWith(acceptedPrefix)) {
        acceptedEntityByPlanId.set(entityId.slice(acceptedPrefix.length), entityId);
      }
    }
    if (acceptedEntityByPlanId.size > 0) {
      await mapWithConcurrency(Array.from(acceptedEntityByPlanId.entries()), 6, ([planId, entityId]) =>
        markPlanTwgIngested(planId, entityId).catch(() => undefined)
      );
    }
    console.log(
      `Baton: TWG connector ${action ?? 'CREATED'} backfill complete (${ingestion.acceptedCount} accepted, ${ingestion.rejectedCount} rejected)`
    );
  } else {
    console.log(
      `Baton: TWG connector ${action ?? 'CREATED'} registered (${connectionId}); all recent plans already synced.`
    );
  }

  return { success: true };
}
