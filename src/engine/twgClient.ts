import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import api from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { graph, types as twgTypes } from '@forge/teamwork-graph';
import {
  getHandoffPlanById,
  hydratePlans,
  markPlanTwgIngested,
  queryHandoffPlans,
  TWG_CHANGE_PREFIX,
  withHandoffLock,
} from './historyStore';
import { getStudioUrl } from './jiraClient';
import { mapWithConcurrency } from './queryUtils';
import { ExecutedHandoffPlan, TwgCollaborationEdge } from './types';

const TWG_CONNECTION_PREFIX = 'baton:twg:conn:';
const LEGACY_TWG_CONNECTIONS_KEY = 'baton:twg:connections:v1';
const TWG_CONNECTIONS_KEY = 'baton:twg:connections:v2';
const TWG_INGEST_BATCH_SIZE = 100;
const PLAN_GRAPH_SCHEMA = 3;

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

interface TwgQueryResult {
  data?: Record<string, unknown> | null;
  errors?: unknown[];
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
  partial?: boolean;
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
    const asUser = api.asUser();
    const queryGraph = async (query: string, variables: Record<string, string>): Promise<TwgQueryResult> => {
      const response = await asUser.requestTeamworkGraph(query, variables);
      if (!response.ok) throw new Error(`Teamwork Graph returned ${response.status}.`);
      return (await response.json()) as TwgQueryResult;
    };

    const userAri = toUserAri(outgoingAccountId);
    let connected = false;
    let partial = false;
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
      const workRes = await queryGraph(assignedWorkQuery, { userId: userAri });
      if (!workRes.errors?.length && workRes.data) {
        connected = true;
        const conn = workRes.data.atlassianUserAssignedJiraWorkItems as
          | { edges?: Array<Record<string, unknown>> }
          | undefined;
        connectedWorkItemCount = conn?.edges?.length ?? 0;
      } else {
        partial = true;
      }
    } catch {
      partial = true;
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
      const teamsRes = await queryGraph(userTeamsQuery, { userId: userAri });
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
            queryGraph(teamMembersQuery, { teamAri }).catch(() => null)
          )
        );

        for (const res of memberResponses) {
          if (!res || res.errors?.length || !res.data) {
            partial = true;
            continue;
          }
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
      } else {
        partial = true;
      }
    } catch {
      partial = true;
    }

    return {
      edges: Array.from(edgesByTarget.values()),
      connectedWorkItemCount,
      connected,
      partial,
    };
  } catch {
    console.warn('Baton: Teamwork Graph read unavailable, falling back to Jira/Confluence signals');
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

export async function listTwgConnectionIds(requireStorage = false): Promise<string[]> {
  try {
    const connections = await kvs.get<string[]>(TWG_CONNECTIONS_KEY);
    if (connections) return connections;
  } catch (error) {
    if (requireStorage) throw error;
    console.warn('Baton: unable to read active Teamwork Graph connections');
    return [];
  }
  return readLegacyTwgConnectionIds(requireStorage);
}

async function readLegacyTwgConnectionIds(requireStorage: boolean): Promise<string[]> {
  const ids = new Set<string>();
  try {
    let cursor: string | undefined;
    do {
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
      cursor = res.nextCursor || undefined;
    } while (cursor);
  } catch (err) {
    if (requireStorage) throw err;
    console.warn('Baton: unable to query per-connection TWG keys from KVS');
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
    if (requireStorage) throw err;
    console.warn('Baton: unable to read legacy TWG connector connections from KVS');
  }

  return Array.from(ids);
}

export function registerTwgConnection(connectionId: string): Promise<string[]> {
  return updateTwgConnection(connectionId, true);
}

export async function unregisterTwgConnection(connectionId: string): Promise<string[]> {
  const connections = await updateTwgConnection(connectionId, false);
  if (connectionId.trim()) await kvs.delete(buildTwgConnectionKey(connectionId));
  return connections;
}

async function updateTwgConnection(connectionId: string, connected: boolean): Promise<string[]> {
  const id = connectionId.trim();
  if (!id) return listTwgConnectionIds();

  // A direct KVS read sees a registration as soon as it commits. The old,
  // eventually consistent prefix query is only needed when migrating existing installs.
  for (let attempt = 0; ; attempt++) {
    let acquired = false;
    try {
      return await withHandoffLock(TWG_CONNECTIONS_KEY, async () => {
        acquired = true;
        const current = await kvs.get<string[]>(TWG_CONNECTIONS_KEY);
        const connections = new Set(current ?? await readLegacyTwgConnectionIds(true));
        if (connected) connections.add(id);
        else connections.delete(id);
        const updated = [...connections];
        if (!current || updated.length !== current.length) await kvs.set(TWG_CONNECTIONS_KEY, updated);
        return updated;
      });
    } catch (error) {
      if (acquired || attempt === 3) throw error;
      await delay(100 * 2 ** attempt);
    }
  }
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
    `Executed At: ${plan.executedAt}`,
    `Acknowledged: ${ackCount}/${plan.reassignedCount}`,
  ];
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

  lines.push('Open Baton Handoff Studio to view Jira details available to you.');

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
  const acks = Object.values(plan.acknowledgments ?? {});
  const dates = [plan.executedAt, plan.updatedAt, plan.rolledBackAt, plan.reclaimedAt, ...acks.map((ack) => ack.acknowledgedAt)];
  const updateMs = Math.max(0, ...dates.map((date) => date ? Date.parse(date) : 0).filter(Number.isFinite));
  const lastUpdatedAt = new Date(updateMs).toISOString();
  const ackCount = acks.length;
  // Advance both stored and legacy revisions so the backfill replaces schema 2 documents.
  const updateSequenceNumber = plan.twgRevision === undefined
    ? updateMs * 1000 + Math.min(99, ackCount) + PLAN_GRAPH_SCHEMA * 100
    : plan.twgRevision + (PLAN_GRAPH_SCHEMA - 2) * 100;

  const cleanBase = (siteBaseUrl ?? plan.siteBaseUrl)?.trim().replace(/\/+$/, '');
  const studioUrl = getStudioUrl(cleanBase);
  const fallbackUrl = studioUrl
    ? `${studioUrl}?dossierPlan=${encodeURIComponent(plan.id)}`
    : cleanBase ? `${cleanBase}/jira` : 'https://www.atlassian.com/software/jira';
  const rawDossierUrl = plan.confluenceDossierUrl?.trim();
  const url =
    rawDossierUrl && /^https?:\/\//i.test(rawDossierUrl)
      ? rawDossierUrl
      : rawDossierUrl && cleanBase
        ? `${cleanBase}${rawDossierUrl.startsWith('/') ? '' : '/'}${rawDossierUrl}`
        : fallbackUrl;

  return {
    schemaVersion: '1.0',
    id: plan.id,
    updateSequenceNumber,
    displayName: `Baton Handoff Plan: ${plan.outgoingDisplayName}${statusTag}`,
    description: `${ackCount}/${plan.reassignedCount} acknowledged`,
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
      labels: ['baton-handoff', status],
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

  const objects = plans
    .filter((plan) => !plan.pendingExecution && plan.reassignedCount > 0)
    .map((plan) => buildHandoffPlanGraphObject(plan, options?.siteBaseUrl));
  let acceptedCount = 0;
  let rejectedCount = 0;
  const errors: string[] = [];
  const entityIds: string[] = [];

  for (const connectionId of connectionIds) {
    if (!options?.connectionIds) await ensureSyncTask(connectionId).catch(() => undefined);
    const candidates = await mapWithConcurrency(objects, 6, async (object) => ({
      object,
      state: await kvs.get<TwgObjectState>(twgObjectStateKey(connectionId, object.id)),
    }));
    const due = candidates.filter(({ object, state }) =>
      !state || state.version < object.updateSequenceNumber ||
      (state.version === object.updateSequenceNumber && state.retryAt !== undefined && state.retryAt <= Date.now())
    );

    for (let i = 0; i < due.length; i += TWG_INGEST_BATCH_SIZE) {
      const batch = due.slice(i, i + TWG_INGEST_BATCH_SIZE);
      const acceptedIds = new Set<string>();
      try {
        const result = await graph.setObjects({ connectionId, objects: batch.map(({ object }) => object) });
        for (const item of result.results?.accepted ?? []) {
          const id = extractAcceptedObjectId(item);
          if (id) acceptedIds.add(id);
        }
        const rejected = result.results?.rejected ?? [];
        if (!result.success || rejected.length > 0 || acceptedIds.size !== batch.length) {
          console.warn('Baton: Teamwork Graph upload incomplete', {
            sentCount: batch.length,
            acceptedCount: acceptedIds.size,
            rejectedCount: rejected.length,
          });
          errors.push('Teamwork Graph did not accept every object in the batch.');
        }
      } catch {
        errors.push('Teamwork Graph upload failed. The connector will retry.');
      }

      const receiptErrors = await mapWithConcurrency(batch, 6, async ({ object }) => {
        const key = twgObjectStateKey(connectionId, object.id);
        const version = object.updateSequenceNumber;
        // A scheduled sync and a Studio write can upload the same plan at once.
        // Guard the KVS comparison and write so a late response cannot undo a newer receipt.
        try {
          await withHandoffLock(key, async () => {
            const latest = await kvs.get<TwgObjectState>(key);
            if (latest && (latest.version > version || (latest.version === version && latest.retryAt === undefined))) return;
            if (acceptedIds.has(object.id)) {
              const entityId = `twg:${connectionId}:${object.id}`;
              await kvs.set(key, { version }, { ttl: { value: 90, unit: 'DAYS' } });
              await markPlanTwgIngested(object.id, entityId).catch(() => undefined);
              acceptedCount += 1;
              entityIds.push(entityId);
              return;
            }
            // Keep the retry already recorded by another upload of this revision.
            if (latest?.version === version && latest.retryAt !== undefined && latest.retryAt > Date.now()) return;
            const attempts = latest?.version === version ? (latest.attempts ?? 0) + 1 : 1;
            const delay = Math.min(6 * 60 * 60_000, 60_000 * 2 ** Math.min(attempts, 9));
            const retryAt = Date.now() + delay;
            await queueTwgPlan(connectionId, object.id, retryAt, version);
            await kvs.set(key, { version, attempts, retryAt }, { ttl: { value: 90, unit: 'DAYS' } });
            rejectedCount += 1;
          });
        } catch (error) {
          return new Error('Could not record Teamwork Graph sync progress.', { cause: error });
        }
      });
      const failedReceipt = receiptErrors.find((error) => error !== undefined);
      if (failedReceipt) throw failedReceipt;
    }
  }

  const ingested = acceptedCount > 0 && rejectedCount === 0 && errors.length === 0;
  return {
    ingested,
    acceptedCount,
    rejectedCount,
    connectionCount: connectionIds.length,
    entityIds,
    reason: ingested || (!errors.length && !rejectedCount) ? undefined : acceptedCount > 0 ? 'partial_failure' : 'error',
    errors,
  };
}

interface TwgObjectState {
  version: number;
  attempts?: number;
  retryAt?: number;
}

interface TwgSyncTask {
  taskId: string;
  scheduled?: boolean;
  completedScanId?: string;
  backfilledSchema?: number;
}

function connectionSyncKey(connectionId: string) {
  const hash = createHash('sha256').update(connectionId).digest('hex');
  return `baton:twg:sync:${hash}`;
}

function twgObjectStateKey(connectionId: string, planId: string) {
  return `${connectionSyncKey(connectionId)}:plan:${planId}`;
}

interface QueuedTwgPlan {
  planId: string;
  dueAt: number;
}

function twgQueuePrefix(connectionId: string) {
  return `${connectionSyncKey(connectionId)}:queue:`;
}

function queueTwgPlan(connectionId: string, planId: string, dueAt: number, revision: string | number) {
  const key = `${twgQueuePrefix(connectionId)}${String(dueAt).padStart(13, '0')}:${planId}:${revision}`;
  return kvs.set(key, { planId, dueAt }, { ttl: { value: 90, unit: 'DAYS' } });
}

async function distributeGraphChanges(currentConnectionId: string) {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(TWG_CHANGE_PREFIX))
    .limit(50).getMany<string>();
  if (!page.results.length) return;
  const connections = new Set(await listTwgConnectionIds(true));
  connections.add(currentConnectionId);
  for (const connectionId of connections) {
    await mapWithConcurrency(page.results, 6, (entry) => {
      // Changes and due retries share a queue ordered by time. Giving new changes
      // priority zero lets a full page of fresh changes postpone retries indefinitely.
      const timestamp = Number(entry.key.slice(TWG_CHANGE_PREFIX.length).split(':', 1)[0]);
      const dueAt = Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : 0;
      return queueTwgPlan(connectionId, entry.value, dueAt, entry.key);
    });
  }
  await mapWithConcurrency(page.results, 6, (entry) => kvs.delete(entry.key));
}

async function syncQueuedPlans(connectionId: string) {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(twgQueuePrefix(connectionId)))
    .limit(50).getMany<QueuedTwgPlan>();
  const due = page.results.filter((entry) => entry.value.dueAt <= Date.now());
  const ids = [...new Set(due.map((entry) => entry.value.planId))];
  const plans = await mapWithConcurrency(ids, 6, async (planId) => {
    const plan = await getHandoffPlanById(planId);
    if (!plan) await queueTwgPlan(connectionId, planId, Date.now() + 5 * 60_000, 'read-retry');
    return plan;
  });
  const result = await ingestHandoffPlansToTeamworkGraph(
    plans.filter((plan): plan is ExecutedHandoffPlan => Boolean(plan)),
    { connectionIds: [connectionId] }
  );
  await mapWithConcurrency(due, 6, (entry) => kvs.delete(entry.key));
  return plans.some((plan) => !plan) || result.errors.length > 0;
}

async function ensureSyncTask(connectionId: string) {
  const key = connectionSyncKey(connectionId);
  let task = await kvs.get<TwgSyncTask>(key);
  const scheduledKey = `${key}:scheduled`;
  if (task?.scheduled || await kvs.get<boolean>(scheduledKey)) return;
  if (!task) {
    const initial = { taskId: randomUUID() };
    try {
      await kvs.set(key, initial, { keyPolicy: 'FAIL_IF_EXISTS' });
      task = initial;
    } catch (error) {
      task = await kvs.get<TwgSyncTask>(key);
      if (!task) throw error;
    }
  }
  const result = await graph.scheduleOrUpdateTask({
    connectionId,
    scheduleInterval: { value: 5, timeUnit: 'minutes' },
    task: { taskId: task.taskId, taskType: 'entity_ingestion_incremental' },
  });
  if (result.error) throw new Error('Could not schedule Teamwork Graph sync.');
  // The first tick can record scan progress before scheduling returns.
  await kvs.set(scheduledKey, true, { ttl: { value: 90, unit: 'DAYS' } });
}

interface TwgTaskRequest {
  connectionId: string;
  taskId: string;
  scanId: string;
  taskExecutionId: string;
}

interface TwgBackfillPage {
  scanId: string;
  rootTaskId: string;
  cursor: string;
  completed?: boolean;
}

async function syncBackfillPage(request: TwgTaskRequest, rootTaskId: string, cursor?: string) {
  const { connectionId, scanId, taskId, taskExecutionId } = request;
  const page = await queryHandoffPlans({ limit: 50, cursor, requireStorage: true });
  const eligible = page.plans.filter((plan) => !plan.pendingExecution && plan.reassignedCount > 0);
  const plans = await hydratePlans(eligible, { includeRolledBack: true });
  const result = await ingestHandoffPlansToTeamworkGraph(plans, { connectionIds: [connectionId] });
  const key = connectionSyncKey(connectionId);
  if (page.nextCursor) {
    // Only resume a cursor inside the same connector scan.
    const hash = createHash('sha256').update(JSON.stringify([connectionId, scanId, page.nextCursor])).digest('hex');
    const childId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    await kvs.set(`${key}:backfill:${childId}`, { scanId, rootTaskId, cursor: page.nextCursor }, {
      keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'DAYS' },
    }).catch(async (error: unknown) => {
      if (!await kvs.get(`${key}:backfill:${childId}`)) throw error;
    });
    const child = await graph.scheduleChildTask({
      connectionId, scanId, taskExecutionId,
      task: { parentTaskId: taskId, taskId: childId, taskType: 'entity_ingestion_incremental' },
    });
    if (child.error) throw new Error('Could not schedule the next Teamwork Graph backfill page.');
  } else {
    const latest = await kvs.get<TwgSyncTask>(key);
    if (latest?.taskId === rootTaskId) await kvs.set(key, { ...latest, backfilledSchema: PLAN_GRAPH_SCHEMA });
  }
  return result.errors.length > 0;
}

async function reportTwgTaskStatus(request: twgTypes.TaskStatusUpdateRequest): Promise<{ success: boolean }> {
  try {
    const response = await graph.updateTaskStatus(request);
    if (!response.error) return { success: request.status === 'success' };
  } catch {
    // Report an unsuccessful invocation so a later delivery can retry the status update.
  }
  console.warn('Baton: Teamwork Graph did not record the sync task status');
  return { success: false };
}

export async function runTwgSyncTask(request: TwgTaskRequest): Promise<{ success: boolean }> {
  const { connectionId, taskId, scanId, taskExecutionId } = request;
  const key = connectionSyncKey(connectionId);
  const status = { connectionId, scanId, taskExecutionId, task: { taskId } };
  try {
    const task = await kvs.get<TwgSyncTask>(key);
    const childKey = `${key}:backfill:${taskId}`;
    const isRoot = task?.taskId === taskId;
    const child = isRoot ? undefined : await kvs.get<TwgBackfillPage>(childKey);
    if (!task || (!isRoot && (child?.rootTaskId !== task.taskId || child.scanId !== scanId))) {
      return reportTwgTaskStatus({ ...status, status: 'failure', failureReason: 'ENTITY_NOT_FOUND' });
    }
    let failed = false;
    if (isRoot) {
      const completionKey = `${key}:completed:${createHash('sha256').update(scanId).digest('hex')}`;
      if (task.completedScanId === scanId || await kvs.get<boolean>(completionKey)) {
        return reportTwgTaskStatus({ ...status, status: 'success' });
      }
      await distributeGraphChanges(connectionId);
      failed = await syncQueuedPlans(connectionId);
      if (task.backfilledSchema !== PLAN_GRAPH_SCHEMA) {
        failed = await syncBackfillPage(request, taskId) || failed;
      }
      if (!failed) await kvs.set(completionKey, true, { ttl: { value: 1, unit: 'DAYS' } });
    } else if (child && !child.completed) {
      failed = await syncBackfillPage(request, child.rootTaskId, child.cursor);
      if (!failed) await kvs.set(childKey, { ...child, completed: true }, { ttl: { value: 1, unit: 'DAYS' } });
    }
    if (failed) throw new Error('Teamwork Graph rejected an upload.');
  } catch {
    return reportTwgTaskStatus({ ...status, status: 'failure', failureReason: 'RETRYABLE_ERROR' });
  }
  return reportTwgTaskStatus({ ...status, status: 'success' });
}

export async function onTwgConnectionChangeHandler(
  request: TwgConnectionChangeRequest & { body?: TwgConnectionChangeRequest }
): Promise<{ success: boolean; message?: string }> {
  const payload = request?.body ?? request;
  const action = payload?.action?.toUpperCase();
  const connectionId = payload?.connectionId?.trim();
  if (!connectionId) return { success: false, message: 'Missing connectionId in connection change request.' };

  if (action === 'DELETED' || action === 'UNINSTALLED') {
    await unregisterTwgConnection(connectionId);
    const syncKey = connectionSyncKey(connectionId);
    await Promise.all([kvs.delete(syncKey), kvs.delete(`${syncKey}:scheduled`)]);
    // Disconnected connection IDs are never reused. Expiring markers need no bulk delete.
    return { success: true };
  }

  if (action !== 'CREATED' && action !== 'UPDATED') {
    return { success: false, message: 'Unsupported Teamwork Graph connection action.' };
  }

  await registerTwgConnection(connectionId);
  await ensureSyncTask(connectionId);
  return { success: true };
}
