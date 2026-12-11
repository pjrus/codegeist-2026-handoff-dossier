import { HandoffPlanPage, hydratePlans, queryHandoffPlans } from '../historyStore';
import { fetchIssuesByKeys, getCurrentUser, listJiraProjects } from '../jiraClient';
import {
  clampLimit,
  mapWithConcurrency,
  normalizeIssueKey,
  normalizeProjectKey,
} from '../queryUtils';
import { getPlanParticipantAccountIds } from '../twgClient';
import { ExecutedHandoffPlan } from '../types';

const MAX_HISTORY_SCAN_PAGES = 8;

const HISTORY_SCAN_PAGE_SIZE = 50;

export function isPlanParticipant(plan: ExecutedHandoffPlan, userAccountId: string): boolean {
  return getPlanParticipantAccountIds(plan).includes(userAccountId);
}

export function canUserViewPlan(
  plan: ExecutedHandoffPlan,
  userAccountId: string,
  visibleProjectKeys: Set<string>
): boolean {
  if (plan.pendingExecution) return plan.executedByAccountId === userAccountId;
  if (isPlanParticipant(plan, userAccountId)) {
    return true;
  }
  const normalizedPlanProject = normalizeProjectKey(plan.projectKey);
  if (normalizedPlanProject) {
    return visibleProjectKeys.has(normalizedPlanProject);
  }
  const ticketProjects = Array.from(
    new Set(
      plan.tickets
        .map((t) => normalizeProjectKey(t.issueKey.split('-')[0]))
        .filter((k): k is string => Boolean(k))
    )
  );
  return ticketProjects.length > 0 && ticketProjects.every((pk) => visibleProjectKeys.has(pk));
}

/**
 * Jira issue permissions gate ticket metadata. Plan participants also receive private plan fields.
 */
export async function redactPlanForViewer(
  plan: ExecutedHandoffPlan,
  userAccountId: string
): Promise<ExecutedHandoffPlan> {
  if (plan.pendingExecution) {
    return { ...plan, pendingExecution: undefined, executionPending: true, notes: undefined, tickets: [] };
  }
  const participant = isPlanParticipant(plan, userAccountId);
  const readable = await fetchIssuesByKeys(plan.tickets.map((ticket) => ticket.issueKey), {
    fields: ['status'],
  }).catch(() => []);
  const visibleKeys = new Set(readable.map((issue) => normalizeIssueKey(issue.key)));
  const tickets = plan.tickets.filter((ticket) => visibleKeys.has(normalizeIssueKey(ticket.issueKey)))
    .map((ticket) => participant ? ticket : {
      ...ticket,
      summary: '(Restricted — participant view only)',
      previousAssigneeAccountId: undefined,
    });
  return {
    ...plan,
    pendingDossierSpaceId: undefined,
    executionPending: Boolean(plan.pendingDossierSpaceId && plan.executedByAccountId === userAccountId),
    notes: participant ? plan.notes : undefined,
    leaveStartDate: participant ? plan.leaveStartDate : undefined,
    returnDate: participant ? plan.returnDate : undefined,
    tickets,
    totalTickets: tickets.length,
    reassignedCount: tickets.filter((ticket) => ticket.reassigned).length,
    criticalOrHighRiskCount: tickets.filter((ticket) => ['Critical', 'High'].includes(ticket.riskLevel)).length,
    tribalKnowledgeGapCount: tickets.length === plan.tickets.length ? plan.tribalKnowledgeGapCount : 0,
    reclaimedIssueKeys: plan.reclaimedIssueKeys?.filter((key) => visibleKeys.has(normalizeIssueKey(key))),
    rolledBackIssueKeys: plan.rolledBackIssueKeys?.filter((key) => visibleKeys.has(normalizeIssueKey(key))),
    acknowledgments: plan.acknowledgments && Object.fromEntries(
      Object.entries(plan.acknowledgments).filter(([key]) => visibleKeys.has(normalizeIssueKey(key)))
    ),
  };
}

/**
 * Pages through stored handoff plans until `limit` plans visible to the caller are found
 * (bounded to 8 pages of 50), then hydrates acknowledgments ONLY on the final visible
 * non-rolled-back slice.
 */
export async function listVisibleHandoffHistory(
  limit: number,
  userAccountId: string,
  visibleProjectKeys: Set<string>,
  firstPage?: HandoffPlanPage
): Promise<ExecutedHandoffPlan[]> {
  const capped = clampLimit(limit, 10, 1, 50);
  const visible: ExecutedHandoffPlan[] = [];
  const seenIds = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_HISTORY_SCAN_PAGES; page++) {
    const res =
      page === 0 && firstPage
        ? firstPage
        : await queryHandoffPlans({
            limit: HISTORY_SCAN_PAGE_SIZE,
            cursor,
          });
    const candidates = res.plans.filter((plan) => {
      if (!plan?.id || seenIds.has(plan.id)) return false;
      seenIds.add(plan.id);
      return canUserViewPlan(plan, userAccountId, visibleProjectKeys);
    });
    let offset = 0;
    while (offset < candidates.length && visible.length < capped) {
      const batch = candidates.slice(offset, offset + capped - visible.length);
      offset += batch.length;
      const hydrated = await hydratePlans(batch);
      const projected = await mapWithConcurrency(hydrated, 4, (plan) => redactPlanForViewer(plan, userAccountId));
      visible.push(...projected.filter((plan) => plan.totalTickets > 0 || isPlanParticipant(plan, userAccountId)));
    }
    if (visible.length >= capped || !res.nextCursor) break;
    cursor = res.nextCursor;
  }

  return visible;
}

/**
 * Lists recent Handoff Plans visible to the current Jira user (filtering out private
 * project handoffs that the caller does not have permission to view).
 */
export async function listHandoffHistory(limit = 10): Promise<ExecutedHandoffPlan[]> {
  const [currentUser, visibleProjects, firstPage] = await Promise.all([
    getCurrentUser(),
    listJiraProjects().catch(() => []),
    queryHandoffPlans({ limit: HISTORY_SCAN_PAGE_SIZE }),
  ]);
  const visibleProjectKeys = new Set(
    visibleProjects.map((p) => normalizeProjectKey(p.key)).filter((k): k is string => Boolean(k))
  );
  return listVisibleHandoffHistory(limit, currentUser.accountId, visibleProjectKeys, firstPage);
}
