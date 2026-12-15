import { setTimeout as delay } from 'node:timers/promises';
import {
  findLatestActivePlanForIssue,
  getActiveIssuePlanId,
  getHandoffPlanById,
  saveTicketAcknowledgment,
  withHandoffLock,
} from '../historyStore';
import { fetchSingleIssue, getCurrentUser, getSiteBaseUrl } from '../jiraClient';
import { normalizeIssueKey } from '../queryUtils';
import { acknowledgmentCounts } from '../scoring';
import { ingestHandoffPlansToTeamworkGraph } from '../twgClient';
import { AcknowledgeHandoffResult, ExecutedHandoffPlan, HandoffAcknowledgment, JiraUser } from '../types';

async function withPlanLockRetry<T>(planId: string, operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let acquired = false;
    try {
      return await withHandoffLock(`plan:${planId}`, async () => {
        acquired = true;
        return operation();
      });
    } catch (error) {
      if (acquired || attempt === 3) throw error;
      await delay(100 * 2 ** attempt);
    }
  }
}

/**
 * Records incoming owner acknowledgment sign-off for a handed-off ticket on its active plan.
 * Verifies Jira issue access and participant authorization, and writes to a per-ticket KVS key
 * so concurrent acknowledgments never overwrite each other.
 */
export async function acknowledgeTicketHandoff(params: {
  issueKey: string;
  planId?: string;
}): Promise<AcknowledgeHandoffResult> {
  const issueKey = normalizeIssueKey(params.issueKey);
  if (!issueKey) throw new Error('issueKey is required to acknowledge a handoff.');
  const [currentUser, siteBaseUrl, lookup] = await Promise.all([
    getCurrentUser(),
    getSiteBaseUrl(),
    params.planId ? Promise.resolve(undefined) : fetchSingleIssue(issueKey),
  ]);
  const planId = params.planId ?? (await findLatestActivePlanForIssue(issueKey, lookup?.id))?.id;
  if (!planId) throw new Error(`No active handoff plan found for issue ${issueKey}.`);

  const { result, updatedPlan } = await withPlanLockRetry(planId, () =>
    performAcknowledgment(issueKey, planId, currentUser)
  );
  if (updatedPlan) {
    await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);
  }
  return result;
}

async function performAcknowledgment(
  requestedKey: string,
  planId: string,
  currentUser: JiraUser
): Promise<{ result: AcknowledgeHandoffResult; updatedPlan?: ExecutedHandoffPlan }> {
  const plan = await getHandoffPlanById(planId);

  if (!plan) {
    throw new Error(`No active handoff plan found for issue ${requestedKey}.`);
  }
  let ticketEntry = plan.tickets.find(t => normalizeIssueKey(t.issueKey) === requestedKey);
  if (!ticketEntry && plan.tickets.some(t => t.issueId)) {
    const current = await fetchSingleIssue(requestedKey);
    ticketEntry = plan.tickets.find(t => t.issueId && t.issueId === current.id);
  }
  const issueKey = ticketEntry ? normalizeIssueKey(ticketEntry.issueKey) : requestedKey;
  if (
    plan.rolledBackAt ||
    (plan.rolledBackIssueKeys ?? []).some((k) => normalizeIssueKey(k) === issueKey)
  ) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be acknowledged.`);
  }
  if (!ticketEntry || !ticketEntry.reassigned) {
    throw new Error(`Issue ${issueKey} was not reassigned in handoff plan ${plan.id}.`);
  }
  if (
    plan.reclaimedAt ||
    (plan.reclaimedIssueKeys ?? []).some((k) => normalizeIssueKey(k) === issueKey)
  ) {
    throw new Error(`Handoff plan ${plan.id} was already reclaimed and cannot be acknowledged.`);
  }

  // Enforce participant authorization + live Jira issue read access
  const isAuthorizedParticipant =
    currentUser.accountId === ticketEntry.newAssigneeAccountId ||
    currentUser.accountId === plan.executedByAccountId ||
    currentUser.accountId === plan.outgoingAccountId;
  if (!isAuthorizedParticipant) {
    throw new Error(
      'Only the assigned backup owner, outgoing owner, or handoff coordinator can acknowledge this ticket.'
    );
  }
  const existing = plan.acknowledgments?.[issueKey] ??
    Object.values(plan.acknowledgments ?? {}).find(ack => normalizeIssueKey(ack.issueKey) === issueKey);
  const { acknowledgment, twgRevision } = await withHandoffLock(`issue:${ticketEntry.issueId ?? issueKey}`, async () => {
    const [activePlanId, issue] = await Promise.all([
      getActiveIssuePlanId(issueKey, ticketEntry.issueId),
      fetchSingleIssue(requestedKey),
    ]);
    // Older plans may predate the per-issue pointer. They still require a matching live assignee.
    if ((ticketEntry.issueId && ticketEntry.issueId !== issue.id) || (activePlanId && activePlanId !== plan.id) || issue.assignee?.accountId !== ticketEntry.newAssigneeAccountId) {
      throw new Error('This handoff is no longer current for the issue. Refresh the continuity card.');
    }
    if (existing) return { acknowledgment: existing, twgRevision: plan.twgRevision };
    const acknowledgment: HandoffAcknowledgment = {
      issueKey,
      acknowledgedByAccountId: currentUser.accountId,
      acknowledgedByDisplayName: currentUser.displayName,
      acknowledgedAt: new Date().toISOString(),
    };
    const twgRevision = await saveTicketAcknowledgment(plan.id, acknowledgment);
    return { acknowledgment, twgRevision };
  });
  const acknowledgments = {
    ...plan.acknowledgments,
    [issueKey]: acknowledgment,
  };
  const updatedPlan = existing ? undefined : { ...plan, twgRevision, acknowledgments };

  const { acknowledgedCount, totalHandedOff } = acknowledgmentCounts({
    ...plan,
    acknowledgments,
  });

  return {
    updatedPlan,
    result: {
      planId: plan.id,
      issueKey: requestedKey,
      acknowledgment,
      acknowledgedCount,
      totalHandedOffCount: totalHandedOff,
    },
  };
}
