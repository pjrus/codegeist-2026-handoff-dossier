import {
  findLatestActivePlanForIssue,
  getActiveIssuePlanId,
  getHandoffPlanById,
  saveTicketAcknowledgment,
  withHandoffLock,
} from '../historyStore';
import { fetchSingleIssue, getCurrentUser, getSiteBaseUrl } from '../jiraClient';
import { normalizeIssueKey } from '../queryUtils';
import { ingestHandoffPlansToTeamworkGraph } from '../twgClient';
import { AcknowledgeHandoffResult, HandoffAcknowledgment } from '../types';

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
  const lookup = params.planId ? undefined : await fetchSingleIssue(issueKey);
  const planId = params.planId ?? (await findLatestActivePlanForIssue(issueKey, lookup?.id))?.id;
  if (!planId) throw new Error(`No active handoff plan found for issue ${issueKey}.`);
  return withHandoffLock(`plan:${planId}`, () => performAcknowledgment(issueKey, planId));
}

async function performAcknowledgment(requestedKey: string, planId: string): Promise<AcknowledgeHandoffResult> {
  const [currentUser, plan, siteBaseUrl] = await Promise.all([
    getCurrentUser(),
    getHandoffPlanById(planId),
    getSiteBaseUrl(),
  ]);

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

  if (!existing) {
    const updatedPlan = { ...plan, twgRevision, acknowledgments };
    await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);
  }

  const reassignedTickets = plan.tickets.filter((t) => t.reassigned);
  const trackedKeys = new Set(reassignedTickets.map((t) => normalizeIssueKey(t.issueKey)));
  const acknowledgedCount = new Set(Object.keys(acknowledgments).map(normalizeIssueKey)
    .filter(key => trackedKeys.has(key))).size;

  return {
    planId: plan.id,
    issueKey: requestedKey,
    acknowledgment,
    acknowledgedCount,
    totalHandedOffCount: reassignedTickets.length,
  };
}
