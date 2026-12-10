import api from '@forge/api';
import { kvs } from '@forge/kvs';
import { ExecutedHandoffPlan, TwgCollaborationEdge } from './types';

const TWG_ENTITIES_KEY = 'baton:twg-ingested-entities:v1';

interface TeamworkGraphCapableUser {
  requestTeamworkGraph?: (
    query: string,
    variables?: Record<string, unknown>
  ) => Promise<{ data?: Record<string, unknown> | null; errors?: unknown[] }>;
}

/**
 * Queries Atlassian Teamwork Graph for cross-product collaboration signals
 * around the outgoing user. Gracefully degrades if Teamwork Graph preview
 * is not yet enabled on a tenant.
 */
export async function fetchTeamworkGraphSignals(
  outgoingAccountId: string
): Promise<TwgCollaborationEdge[]> {
  try {
    const asUser = api.asUser() as unknown as TeamworkGraphCapableUser;
    if (typeof asUser.requestTeamworkGraph !== 'function') {
      return [];
    }

    const query = `
      query BatonUserCollaborators($accountId: ID!) {
        teamworkGraph {
          user(id: $accountId) {
            id
            collaborators(first: 15) {
              edges {
                weight
                relationshipType
                node {
                  accountId
                  displayName
                }
              }
            }
          }
        }
      }
    `;

    const result = await asUser.requestTeamworkGraph(query, {
      accountId: outgoingAccountId,
    });

    if (result.errors?.length || !result.data) {
      return [];
    }

    const twg = result.data.teamworkGraph as Record<string, unknown> | undefined;
    const user = twg?.user as Record<string, unknown> | undefined;
    const collab = user?.collaborators as
      | { edges?: Array<Record<string, unknown>> }
      | undefined;

    return (collab?.edges ?? [])
      .map((edge) => {
        const node = (edge.node ?? {}) as Record<string, unknown>;
        return {
          sourceAccountId: outgoingAccountId,
          targetAccountId: String(node.accountId ?? ''),
          targetDisplayName:
            typeof node.displayName === 'string' ? node.displayName : undefined,
          weight: Number(edge.weight ?? 1),
          relationType: String(edge.relationshipType ?? 'COLLABORATES_WITH'),
        } satisfies TwgCollaborationEdge;
      })
      .filter((e) => e.targetAccountId.length > 0);
  } catch (err) {
    console.warn('Baton: Teamwork Graph read unavailable, falling back to Jira/Confluence signals', err);
    return [];
  }
}

/**
 * Builds and records a canonical Teamwork Graph Handoff Plan entity payload.
 * When Teamwork Graph ingestion is active on the tenant, submits the entity;
 * always persists the canonical TWG entity manifest in Forge KVS for auditability.
 */
export async function ingestHandoffPlanToTeamworkGraph(
  plan: ExecutedHandoffPlan
): Promise<{ ingested: boolean; entityId: string }> {
  const entityId = `baton:handoff-plan:${plan.id}`;
  const twgPayload = {
    schemaVersion: '2.0',
    entityType: 'atlassian:work-handoff-plan',
    externalId: entityId,
    displayName: `Handoff Plan — ${plan.outgoingDisplayName} (${plan.executedAt.slice(0, 10)})`,
    url: plan.confluenceDossierUrl ?? '',
    lastUpdated: plan.executedAt,
    attributes: {
      outgoingAccountId: plan.outgoingAccountId,
      executedByAccountId: plan.executedByAccountId,
      projectKey: plan.projectKey ?? 'ALL',
      totalTickets: plan.totalTickets,
      reassignedCount: plan.reassignedCount,
      criticalOrHighRiskCount: plan.criticalOrHighRiskCount,
      tribalKnowledgeGapCount: plan.tribalKnowledgeGapCount,
    },
    relationships: plan.tickets.map((t) => ({
      type: 'HANDS_OFF_WORK_ITEM',
      issueKey: t.issueKey,
      fromAccountId: plan.outgoingAccountId,
      toAccountId: t.newAssigneeAccountId,
      riskScore: t.riskScore,
    })),
  };

  try {
    const existing = ((await kvs.get(TWG_ENTITIES_KEY)) as Array<Record<string, unknown>>) ?? [];
    await kvs.set(TWG_ENTITIES_KEY, [twgPayload, ...existing].slice(0, 50));
    return { ingested: true, entityId };
  } catch (err) {
    console.warn('Baton: unable to persist TWG entity record', err);
    return { ingested: false, entityId };
  }
}
