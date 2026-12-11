import { types as twgTypes } from '@forge/teamwork-graph';
import { getStudioUrl } from '../jiraClient';
import { ExecutedHandoffPlan } from '../types';

export const PLAN_GRAPH_SCHEMA = 3;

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
