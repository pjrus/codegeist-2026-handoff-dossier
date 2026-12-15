import { HandoffPlanPage, hydratePlans, queryHandoffPlans } from '../historyStore';
import { fetchIssuesByKeys, getCurrentUser, listJiraProjects } from '../jiraClient';
import {
  clampLimit,
  normalizeIssueKey,
  normalizeProjectKey,
} from '../queryUtils';
import { getPlanParticipantAccountIds } from '../twgClient';
import { ExecutedHandoffPlan, PendingHistoryPage } from '../types';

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

async function readVisibleKeys(plans: ExecutedHandoffPlan[]) {
  const keys = plans.flatMap(plan => plan.pendingExecution ? [] : plan.tickets.map(ticket => ticket.issueId ?? ticket.issueKey));
  if (!keys.length) return new Map<string, string>();
  const issues = await fetchIssuesByKeys([...new Set(keys)], { fields: ['status'], strict: true });
  const visible = new Map<string, string>();
  for (const issue of issues) {
    const key = normalizeIssueKey(issue.key);
    visible.set(key, key);
    if (issue.id) visible.set(issue.id, key);
  }
  return visible;
}

/**
 * Jira issue permissions gate ticket metadata. Plan participants also receive private plan fields.
 */
export async function redactPlanForViewer(
  plan: ExecutedHandoffPlan,
  userAccountId: string
): Promise<ExecutedHandoffPlan> {
  return projectVisiblePlan(plan, userAccountId, await readVisibleKeys([plan]));
}

function projectVisiblePlan(
  plan: ExecutedHandoffPlan,
  userAccountId: string,
  visibleKeys: Map<string, string>
): ExecutedHandoffPlan {
  if (plan.pendingExecution) {
    return { ...plan, pendingExecution: undefined, executionPending: true, notes: undefined, tickets: [] };
  }
  const participant = isPlanParticipant(plan, userAccountId);
  const visibleTickets = plan.tickets.filter(ticket => visibleKeys.has(ticket.issueId ?? normalizeIssueKey(ticket.issueKey)));
  const visiblePlanKeys = new Set(visibleTickets.map(ticket => normalizeIssueKey(ticket.issueKey)));
  const tickets = visibleTickets.map(ticket => {
    const currentIssueKey = visibleKeys.get(ticket.issueId ?? normalizeIssueKey(ticket.issueKey));
    return {
      ...ticket,
      previousPlanId: undefined,
      ...(currentIssueKey !== ticket.issueKey ? { currentIssueKey } : {}),
      ...(participant ? {} : { summary: '(Restricted — participant view only)', previousAssigneeAccountId: undefined }),
    };
  });
  return {
    ...plan,
    pendingDossierSpaceId: undefined,
    dossierPending: Boolean(plan.pendingDossierSpaceId && !plan.rolledBackAt && !plan.reclaimedAt &&
      plan.executedByAccountId === userAccountId),
    notes: participant ? plan.notes : undefined,
    leaveStartDate: participant ? plan.leaveStartDate : undefined,
    returnDate: participant ? plan.returnDate : undefined,
    tickets,
    totalTickets: tickets.length,
    reassignedCount: tickets.filter((ticket) => ticket.reassigned).length,
    criticalOrHighRiskCount: tickets.filter((ticket) => ['Critical', 'High'].includes(ticket.riskLevel)).length,
    tribalKnowledgeGapCount: tickets.length === plan.tickets.length ? plan.tribalKnowledgeGapCount
      : tickets.every(ticket => ticket.hasTribalKnowledgeGap !== undefined)
        ? tickets.filter(ticket => ticket.hasTribalKnowledgeGap).length : null,
    reclaimedIssueKeys: plan.reclaimedIssueKeys?.filter((key) => visiblePlanKeys.has(normalizeIssueKey(key))),
    rolledBackIssueKeys: plan.rolledBackIssueKeys?.filter((key) => visiblePlanKeys.has(normalizeIssueKey(key))),
    acknowledgments: plan.acknowledgments && Object.fromEntries(
      Object.entries(plan.acknowledgments).filter(([key]) => visiblePlanKeys.has(normalizeIssueKey(key)))
    ),
  };
}

/**
 * Pages through stored handoff plans until `limit` plans visible to the caller are found
 * bounded to 8 pages of 50. Dashboard summaries skip acknowledgment reads.
 * Fetch issue visibility once per batch, then filter each plan separately.
 */
export async function listVisibleHandoffHistory(
  limit: number,
  userAccountId: string,
  visibleProjectKeys: Set<string>,
  firstPage?: HandoffPlanPage,
  summaryOnly = false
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
            requireStorage: true,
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
      const hydrated = summaryOnly ? batch : await hydratePlans(batch);
      const readable = await readVisibleKeys(hydrated);
      const projected = hydrated.map(plan => projectVisiblePlan(plan, userAccountId, readable));
      visible.push(...projected.filter((plan) => plan.totalTickets > 0 || isPlanParticipant(plan, userAccountId)));
    }
    if (visible.length >= capped || !res.nextCursor) break;
    cursor = res.nextCursor;
  }

  return visible;
}

/**
 * Permission-checks a small list of candidate plans (such as active-leave lookups)
 * without scanning history or fetching Jira projects when the input is empty.
 */
export async function filterVisiblePlans(
  plans: ExecutedHandoffPlan[],
  userAccountId: string
): Promise<ExecutedHandoffPlan[]> {
  if (plans.length === 0) return [];
  const visibleProjects = await listJiraProjects(true);
  const visibleProjectKeys = new Set(
    visibleProjects.map((p) => normalizeProjectKey(p.key)).filter((k): k is string => Boolean(k))
  );
  const candidates = plans.filter((plan) => canUserViewPlan(plan, userAccountId, visibleProjectKeys));
  if (candidates.length === 0) return [];
  const readable = await readVisibleKeys(candidates);
  return candidates
    .map((plan) => projectVisiblePlan(plan, userAccountId, readable))
    .filter((plan) => plan.totalTickets > 0 || isPlanParticipant(plan, userAccountId));
}

/**
 * Lists recent Handoff Plans visible to the current Jira user (filtering out private
 * project handoffs that the caller does not have permission to view).
 */
export async function listHandoffHistory(limit = 10, summaryOnly = false): Promise<ExecutedHandoffPlan[]> {
  const [currentUser, visibleProjects, firstPage] = await Promise.all([
    getCurrentUser(),
    listJiraProjects(true),
    queryHandoffPlans({ limit: HISTORY_SCAN_PAGE_SIZE, requireStorage: true }),
  ]);
  const visibleProjectKeys = new Set(
    visibleProjects.map((p) => normalizeProjectKey(p.key)).filter((k): k is string => Boolean(k))
  );
  return listVisibleHandoffHistory(limit, currentUser.accountId, visibleProjectKeys, firstPage, summaryOnly);
}

// Only the executor can resume. Never return the pending ticket payloads.
export async function listPendingHandoffs(cursor?: string): Promise<PendingHistoryPage> {
  const [user, page] = await Promise.all([
    getCurrentUser(), queryHandoffPlans({ cursor, limit: HISTORY_SCAN_PAGE_SIZE, requireStorage: true }),
  ]);
  const plans = page.plans
    .filter(plan => plan.executedByAccountId === user.accountId && !plan.rolledBackAt && !plan.reclaimedAt &&
      (plan.pendingExecution || plan.pendingDossierSpaceId))
    .map(({ id, outgoingDisplayName, executedAt, totalTickets }) => ({ id, outgoingDisplayName, executedAt, totalTickets }));
  return { plans, nextCursor: page.nextCursor };
}
