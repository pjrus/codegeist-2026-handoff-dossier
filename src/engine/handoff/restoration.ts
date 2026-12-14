import { matchPlanIssues, restorationAccess } from './issueIdentity';
import {
  restorePreviousIssuePlan,
  wasNestedHandoffRestored,
  getHandoffPlanById,
  getRawHandoffPlanById,
  saveHandoffPlan,
  withHandoffLock,
} from '../historyStore';
import {
  fetchIssueAssignment,
  fetchIssuesByKeys,
  getCurrentUser,
  getSiteBaseUrl,
  postJiraComment,
  reassignJiraIssue,
} from '../jiraClient';
import { remainingRollbackKeys } from '../scoring';
import { mapWithConcurrency, normalizeIssueKey } from '../queryUtils';
import { ingestHandoffPlansToTeamworkGraph } from '../twgClient';
import {
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  ReclaimResult,
  RollbackResult,
} from '../types';
import { canStartHandoffWork } from './invocationBudget';

/**
 * Safely reverts all reassigned Jira issues in a handoff plan back to the outgoing owner
 * and records rollback metadata on the plan in Forge KVS.
 */
async function restoreTicketAssignee(
  plan: ExecutedHandoffPlan,
  ticket: ExecutedTicketResult,
  comment: string,
  openOnly = false
): Promise<boolean> {
  if (ticket.previousAssigneeAccountId === undefined) {
    throw new Error('This older plan did not record the original assignee. Verify Jira history and restore it in Jira.');
  }
  const issueKey = normalizeIssueKey(ticket.issueKey);
  const planId = plan.id;
  const reference = ticket.issueId ?? issueKey;
  return withHandoffLock(`issue:${reference}`, async () => {
    if (ticket.previousPlanId && await wasNestedHandoffRestored(planId, issueKey)) return false;
    const access = await restorationAccess(plan, ticket);
    if (access === 'blocked') {
      throw new Error('This plan no longer owns the active handoff. Verify the assignment in Jira.');
    }
    const live = await fetchIssueAssignment(reference);
    if (access === 'manual') {
      if (live.accountId !== ticket.previousAssigneeAccountId) {
        throw new Error('Verify the original owner and restore this older handoff in Jira first.');
      }
      return false;
    }
    if (openOnly && live.done) throw new Error('This issue was closed. Refresh the catch-up brief.');
    const restored = live.accountId === ticket.previousAssigneeAccountId && live.accountId !== ticket.newAssigneeAccountId;
    if (!restored && live.accountId !== ticket.newAssigneeAccountId) {
      throw new Error('The Jira assignee changed since this handoff. Review the issue in Jira.');
    }
    if (!restored) await reassignJiraIssue(reference, ticket.previousAssigneeAccountId ?? null, {
      expectedAssigneeAccountId: live.accountId,
      requireOpen: openOnly,
    });
    if (ticket.previousPlanId) {
      await restorePreviousIssuePlan(planId, issueKey, ticket.previousPlanId, ticket.previousAssigneeAccountId ?? null, ticket.issueId);
    }
    if (restored) return false;
    return postJiraComment(reference, comment).then(() => true, () => false);
  });
}

export function rollbackHandoffPlan(planId: string, issueKeys: string[]): Promise<RollbackResult> {
  return withHandoffLock(`plan:${planId}`, () => performRollback(planId, issueKeys));
}

async function performRollback(planId: string, issueKeys: string[]): Promise<RollbackResult> {
  const [plan, currentUser, siteBaseUrl] = await Promise.all([
    getHandoffPlanById(planId),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (!plan || plan.pendingExecution) {
    throw new Error(`No completed handoff plan found for ${planId}.`);
  }
  const canRollback =
    currentUser.accountId === plan.executedByAccountId ||
    currentUser.accountId === plan.outgoingAccountId;
  if (!canRollback) {
    throw new Error(
      `Only the handoff coordinator or outgoing owner can roll back handoff plan ${plan.id}.`
    );
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${planId} was already rolled back.`);
  }
  if (plan.reclaimedAt) {
    throw new Error(`Handoff plan ${planId} was already reclaimed and cannot be rolled back.`);
  }

  const remaining = remainingRollbackKeys(plan);
  const confirmed = new Set(issueKeys.map(normalizeIssueKey));
  const eligible = new Set(remaining.filter(key => confirmed.has(key)));
  const targetTickets = plan.tickets.filter(ticket => ticket.reassigned && eligible.has(normalizeIssueKey(ticket.issueKey)));
  if (targetTickets.length === 0) {
    throw new Error('No confirmed tickets remain eligible for rollback. Refresh Handoff History.');
  }
  const revertedKeys: string[] = [];
  const unconfirmedCommentKeys: string[] = [];
  const failedKeys: Array<{ issueKey: string; error: string }> = [];

  await mapWithConcurrency(targetTickets, 4, async (ticket) => {
    try {
      if (!canStartHandoffWork()) {
        throw new Error('Baton paused before the time limit. Retry rollback to restore this issue.');
      }
      const commented = await restoreTicketAssignee(
        plan,
        ticket,
        `[Baton Handoff Rolled Back]\nRestored the previous Jira assignee by ${currentUser.displayName} (Handoff Plan ${plan.id}).`
      );
      if (!commented) unconfirmedCommentKeys.push(ticket.issueKey);
      revertedKeys.push(ticket.issueKey);
    } catch (err) {
      failedKeys.push({
        issueKey: ticket.issueKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const rolledBackAt = new Date().toISOString();
  const partial = failedKeys.length > 0 || eligible.size < remaining.length;

  if (revertedKeys.length > 0) {
    // Re-read raw stored plan immediately before writing so concurrent TWG ingestion or
    // partial reclaim updates are preserved and per-ticket acks are never inlined.
    const latestRaw = (await getRawHandoffPlanById(plan.id)) ?? {
      ...plan,
      acknowledgments: undefined,
    };
    const mergedRolledBackKeys = Array.from(
      new Set([
        ...(latestRaw.rolledBackIssueKeys ?? plan.rolledBackIssueKeys ?? []).map(normalizeIssueKey),
        ...revertedKeys.map(normalizeIssueKey),
      ])
    );
    const updatedPlan: ExecutedHandoffPlan = {
      ...latestRaw,
      updatedAt: rolledBackAt,
      rolledBackIssueKeys: mergedRolledBackKeys,
      ...(partial
        ? {}
        : {
            pendingDossierSpaceId: undefined,
            confluenceDossierError: undefined,
            rolledBackAt,
            rolledBackByAccountId: currentUser.accountId,
            rolledBackByDisplayName: currentUser.displayName,
          }),
    };
    await saveHandoffPlan(updatedPlan);
    const planForTwg: ExecutedHandoffPlan = plan.acknowledgments
      ? { ...updatedPlan, acknowledgments: plan.acknowledgments }
      : updatedPlan;
    if (canStartHandoffWork()) {
      await ingestHandoffPlansToTeamworkGraph([planForTwg], { siteBaseUrl }).catch(() => undefined);
    }
  }

  return {
    planId: plan.id,
    revertedKeys,
    failedKeys,
    unconfirmedCommentKeys,
    rolledBackAt,
    rolledBackByDisplayName: currentUser.displayName,
    partial,
  };
}

export function reclaimHandoffTickets(params: {
  planId: string;
  issueKeys?: string[];
}): Promise<ReclaimResult> {
  return withHandoffLock(`plan:${params.planId}`, () => performReclaim(params));
}

async function performReclaim(params: { planId: string; issueKeys?: string[] }): Promise<ReclaimResult> {
  const [plan, currentUser, siteBaseUrl] = await Promise.all([
    getHandoffPlanById(params.planId),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (!plan || plan.pendingExecution) {
    throw new Error(`No completed handoff plan found for ${params.planId}.`);
  }
  const canReclaim =
    currentUser.accountId === plan.outgoingAccountId ||
    currentUser.accountId === plan.executedByAccountId;
  if (!canReclaim) {
    throw new Error(
      `Only the outgoing owner (${plan.outgoingDisplayName}) or handoff coordinator can reclaim tickets for plan ${plan.id}.`
    );
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be reclaimed.`);
  }
  if (plan.reclaimedAt) {
    throw new Error(`Handoff plan ${plan.id} was already reclaimed.`);
  }

  const handedOffKeys = plan.tickets
    .filter((t) => t.reassigned)
    .map((t) => normalizeIssueKey(t.issueKey));
  const alreadyReclaimedOrRolledBack = new Set([
    ...(plan.reclaimedIssueKeys ?? []).map(normalizeIssueKey),
    ...(plan.rolledBackIssueKeys ?? []).map(normalizeIssueKey),
  ]);
  const planTicketByKey = new Map(plan.tickets.map(ticket => [normalizeIssueKey(ticket.issueKey), ticket]));
  const reference = (key: string) => planTicketByKey.get(key)?.issueId ?? key;
  const liveIssues = handedOffKeys.length ? await fetchIssuesByKeys(handedOffKeys.map(reference), {
    includeRemoteLinks: false, fields: ['status', 'assignee'],
  }) : [];
  const liveByKey = matchPlanIssues(plan.tickets, liveIssues);

  // Jira search can lag behind a reopen. Confirm every indexed Done or missing issue
  // directly before excluding it from a plan's outstanding work.
  const remainingKeys = handedOffKeys.filter((key) => !alreadyReclaimedOrRolledBack.has(key));
  const keysToVerify = remainingKeys.filter((key) => {
    const issue = liveByKey.get(key);
    return !issue || issue.statusCategory.toLowerCase() === 'done';
  });
  const verified = new Map(await mapWithConcurrency(keysToVerify, 4, async (key) => {
    const issue = canStartHandoffWork() ? await fetchIssueAssignment(reference(key)).catch(() => undefined) : undefined;
    return [key, issue] as const;
  }));
  const openKeys = remainingKeys.filter((key) => !verified.get(key)?.done);

  const requestedKeySet = params.issueKeys && new Set(params.issueKeys.map(normalizeIssueKey).filter(Boolean));
  const targetKeys = requestedKeySet
    ? openKeys.filter(k => requestedKeySet.has(normalizeIssueKey(liveByKey.get(k)?.key ?? k)))
    : openKeys;

  const reclaimedKeys: string[] = [];
  const unconfirmedCommentKeys: string[] = [];
  const failedKeys: string[] = [];

  await mapWithConcurrency(targetKeys, 4, async (key) => {
    if (!canStartHandoffWork()) {
      failedKeys.push(key);
      return;
    }
    try {
      const ticket = planTicketByKey.get(key);
      if (!ticket || (verified.has(key) && !verified.get(key))) {
        throw new Error('The original handoff ticket is unavailable.');
      }
      const commented = await restoreTicketAssignee(
        plan,
        ticket,
        `[Baton Welcome Back]\nRestored the previous Jira assignee following their return (Handoff Plan ${plan.id}).`,
        true
      );
      if (!commented) unconfirmedCommentKeys.push(key);
      reclaimedKeys.push(key);
    } catch {
      failedKeys.push(key);
    }
  });

  const reclaimedAt = new Date().toISOString();

  if (requestedKeySet?.size === 0 && openKeys.length > 0) {
    throw new Error('Some tickets still need review. Refresh the catch-up brief before completing this handoff.');
  }

  if (reclaimedKeys.length > 0 || (openKeys.length === 0 && !plan.reclaimedAt)) {
    // Re-read raw stored plan immediately before writing so concurrent TWG ingestion or
    // partial rollback/reclaim updates are preserved and per-ticket acks are never inlined.
    const latestRaw = (await getRawHandoffPlanById(plan.id)) ?? {
      ...plan,
      acknowledgments: undefined,
    };
    const mergedReclaimedSet = new Set([
      ...(latestRaw.reclaimedIssueKeys ?? plan.reclaimedIssueKeys ?? []).map(normalizeIssueKey),
      ...reclaimedKeys,
    ]);
    const allOpenReclaimed =
      failedKeys.length === 0 && openKeys.every((k) => mergedReclaimedSet.has(k));
    const updatedPlan: ExecutedHandoffPlan = {
      ...latestRaw,
      updatedAt: reclaimedAt,
      reclaimedIssueKeys: Array.from(mergedReclaimedSet),
      ...(allOpenReclaimed ? { pendingDossierSpaceId: undefined, confluenceDossierError: undefined } : {}),
      reclaimedAt: allOpenReclaimed ? reclaimedAt : latestRaw.reclaimedAt,
    };
    await saveHandoffPlan(updatedPlan);
    const planForTwg: ExecutedHandoffPlan = plan.acknowledgments
      ? { ...updatedPlan, acknowledgments: plan.acknowledgments }
      : updatedPlan;
    if (canStartHandoffWork()) {
      await ingestHandoffPlansToTeamworkGraph([planForTwg], { siteBaseUrl }).catch(() => undefined);
    }
  }

  return {
    planId: plan.id,
    reclaimedKeys,
    failedKeys,
    unconfirmedCommentKeys,
    reclaimedAt,
  };
}
