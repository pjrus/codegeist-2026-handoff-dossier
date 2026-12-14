import {
  findLatestActivePlanForUser,
  queryHandoffPlans,
  wasNestedHandoffRestored,
  getHandoffPlanById,
} from '../historyStore';
import {
  fetchIssuesByKeys,
  fetchJiraCommentsSince,
  getCurrentUser,
  listJiraProjects,
} from '../jiraClient';
import { mapWithConcurrency, normalizeIssueKey, normalizeProjectKey } from '../queryUtils';
import {
  ExecutedHandoffPlan,
  WelcomeBackDiff,
  WelcomeBackTicketDiff,
} from '../types';
import { isActiveHandoff } from '../scoring';
import { canStartHandoffWork } from './invocationBudget';
import { matchPlanIssues, restorationAccess } from './issueIdentity';
import { canUserViewPlan } from './historyReads';

export async function getWelcomeBackDiff(planId?: string): Promise<WelcomeBackDiff> {
  let plan: ExecutedHandoffPlan | undefined;
  if (planId) {
    plan = await getHandoffPlanById(planId);
  } else {
    const currentUser = await getCurrentUser();
    // O(1) lookup for the caller's own active handoff even if >50 plans occurred in other teams
    plan = await findLatestActivePlanForUser(currentUser.accountId);
    // Legacy plans can predate the owner index. Bound their fallback to two pages.
    let cursor: string | undefined;
    for (let pageNumber = 0; !plan && pageNumber < 2; pageNumber++) {
      if (!canStartHandoffWork()) {
        throw new Error('History scan incomplete. Open the handoff directly from Handoff History.');
      }
      const page = await queryHandoffPlans({ cursor, limit: 50, requireStorage: true });
      for (const entry of page.plans) {
        if (entry.outgoingAccountId !== currentUser.accountId || !isActiveHandoff(entry)) continue;
        const current = await getHandoffPlanById(entry.id);
        if (current?.outgoingAccountId === currentUser.accountId && isActiveHandoff(current)) {
          plan = current;
          break;
        }
      }
      if (!page.nextCursor) break;
      if (!plan && pageNumber === 1) throw new Error('Older handoffs may exist. Specify the plan ID for an exact lookup.');
      cursor = page.nextCursor;
    }
  }

  if (!plan || plan.pendingExecution) {
    throw new Error('No executed handoff plan found to generate a Welcome Back diff.');
  }

  if (planId) {
    const [currentUser, visibleProjects] = await Promise.all([
      getCurrentUser(),
      listJiraProjects().catch(() => []),
    ]);
    const visibleProjectKeys = new Set(
      visibleProjects.map((p) => normalizeProjectKey(p.key)).filter((k): k is string => Boolean(k))
    );
    if (!canUserViewPlan(plan, currentUser.accountId, visibleProjectKeys)) {
      throw new Error(`You do not have permission to view handoff plan ${plan.id}.`);
    }
  }

  const executedMs = new Date(plan.executedAt).getTime();
  const handedOffTickets = plan.tickets.filter((t) => t.reassigned);
  const planFullyReclaimed = Boolean(plan.reclaimedAt);
  const reclaimedSet = new Set((plan.reclaimedIssueKeys ?? []).map(normalizeIssueKey));
  const rolledBackSet = new Set((plan.rolledBackIssueKeys ?? []).map(normalizeIssueKey));

  // Batch-fetch all handed-off tickets in 1 JQL request (skipping unused `/remotelink` calls)
  const liveIssues = handedOffTickets.length ? await fetchIssuesByKeys(
    handedOffTickets.map(t => t.issueId ?? t.issueKey),
    { fields: ['summary', 'status', 'assignee', 'comment'] }
  ) : [];
  const liveByKey = matchPlanIssues(handedOffTickets, liveIssues);

  const rows = await mapWithConcurrency(handedOffTickets, 4, async (t): Promise<WelcomeBackTicketDiff | undefined> => {
    const normKey = normalizeIssueKey(t.issueKey);
    const alreadyReclaimed = planFullyReclaimed || reclaimedSet.has(normKey);
    const live = liveByKey.get(normKey);
    if (!live) return undefined;

    const { comments, partial } = live.commentsTruncated
      ? await fetchJiraCommentsSince(live.key, executedMs, canStartHandoffWork)
      : { comments: live.comments.filter((comment) => Date.parse(comment.created) > executedMs), partial: false };
    const newComments = comments.filter((comment) => comment.batonPlanId !== plan.id);
    const latest = newComments.reduce<(typeof newComments)[number] | undefined>(
      (latest, comment) => !latest || Date.parse(comment.created) > Date.parse(latest.created) ? comment : latest,
      undefined,
    );
    const isDone = live.statusCategory.toLowerCase() === 'done';
    const currentAssignee = live.assignee?.accountId ?? null;
    const outstanding = !isDone && !plan.rolledBackAt && !alreadyReclaimed && !rolledBackSet.has(normKey);
    const access = outstanding && t.previousAssigneeAccountId !== undefined ? await restorationAccess(plan, t) : 'blocked';
    const manualRestore = outstanding && (access === 'manual' || t.previousAssigneeAccountId === undefined);
    const canReclaim = outstanding && t.previousAssigneeAccountId !== undefined &&
      ((access === 'manual' && currentAssignee === t.previousAssigneeAccountId) ||
       (access === 'current' && (currentAssignee === t.newAssigneeAccountId || currentAssignee === t.previousAssigneeAccountId)) ||
       Boolean(t.previousPlanId && await wasNestedHandoffRestored(plan.id, normKey)));
    return {
      issueKey: live.key,
      summary: live.summary,
      currentStatus: live.status,
      isDone,
      alreadyReclaimed,
      canReclaim,
      manualRestore: manualRestore || undefined,
      currentAssigneeName: live.assignee?.displayName ?? 'Unassigned',
      commentsPartial: partial || undefined,
      newCommentsCount: newComments.length,
      latestCommentExcerpt: latest?.excerpt,
    };
  });
  const tickets = rows.filter((ticket) => ticket !== undefined);

  const resolvedCount = tickets.filter((t) => t.isDone).length;
  const stillOpenCount = tickets.length - resolvedCount;
  const reclaimableCount = tickets.filter((ticket) => ticket.canReclaim).length;
  const canComplete = !plan.rolledBackAt && !planFullyReclaimed && handedOffTickets.length > 0 &&
    handedOffTickets.every((ticket) => {
      const key = normalizeIssueKey(ticket.issueKey);
      return reclaimedSet.has(key) || rolledBackSet.has(key) ||
        liveByKey.get(key)?.statusCategory.toLowerCase() === 'done';
    });
  const totalNewComments = tickets.reduce((sum, t) => sum + t.newCommentsCount, 0);

  return {
    planId: plan.id,
    outgoingDisplayName: plan.outgoingDisplayName,
    executedAt: plan.executedAt,
    resolvedCount,
    stillOpenCount,
    reclaimableCount,
    canComplete,
    isFullyReclaimed: planFullyReclaimed,
    commentsPartial: tickets.some(ticket => ticket.commentsPartial) || undefined,
    totalNewComments,
    tickets,
  };
}
