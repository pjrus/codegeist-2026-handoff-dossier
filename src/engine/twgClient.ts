import api from '@forge/api';
import { TwgCollaborationEdge } from './types';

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
