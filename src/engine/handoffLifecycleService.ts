import { getAppContext } from '@forge/api';
import {
  findLatestActivePlanForIssue,
  findLatestActivePlanForUser,
  getActiveIssuePlanId,
  getHandoffPlanById,
  getRawHandoffPlanById,
  HandoffPlanPage,
  hydratePlans,
  queryHandoffPlans,
  saveHandoffPlan,
  saveTicketAcknowledgment,
  withHandoffLock,
} from './historyStore';
import {
  fetchIssueAssignment,
  fetchIssuesByKeys,
  fetchJiraCommentsSince,
  fetchSingleIssue,
  getCurrentUser,
  getSiteBaseUrl,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
} from './jiraClient';
import {
  clampLimit,
  mapWithConcurrency,
  normalizeIssueKey,
  normalizeProjectKey,
} from './queryUtils';
import {
  getPlanParticipantAccountIds,
  ingestHandoffPlansToTeamworkGraph,
} from './twgClient';
import {
  AcknowledgeHandoffResult,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  HandoffAcknowledgment,
  JiraIssueSnapshot,
  ReclaimResult,
  RollbackResult,
  WelcomeBackDiff,
  WelcomeBackTicketDiff,
} from './types';

const MAX_HISTORY_SCAN_PAGES = 8;
const HISTORY_SCAN_PAGE_SIZE = 50;
const MIN_TICKET_TIME_MS = 6_000;

export function canStartHandoffWork(): boolean {
  return getAppContext().invocationRemainingTimeInMillis() > MIN_TICKET_TIME_MS;
}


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
  const planId = params.planId ?? (await findLatestActivePlanForIssue(issueKey))?.id;
  if (!planId) throw new Error(`No active handoff plan found for issue ${issueKey}.`);
  return withHandoffLock(`plan:${planId}`, () => performAcknowledgment(issueKey, planId));
}

async function performAcknowledgment(issueKey: string, planId: string): Promise<AcknowledgeHandoffResult> {
  const [currentUser, plan, siteBaseUrl] = await Promise.all([
    getCurrentUser(),
    getHandoffPlanById(planId),
    getSiteBaseUrl(),
  ]);

  if (!plan) {
    throw new Error(`No active handoff plan found for issue ${issueKey}.`);
  }
  if (
    plan.rolledBackAt ||
    (plan.rolledBackIssueKeys ?? []).some((k) => normalizeIssueKey(k) === issueKey)
  ) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be acknowledged.`);
  }
  const ticketEntry = plan.tickets.find((t) => normalizeIssueKey(t.issueKey) === issueKey);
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
  const { acknowledgment, twgRevision } = await withHandoffLock(`issue:${issueKey}`, async () => {
    const [activePlanId, issue] = await Promise.all([
      getActiveIssuePlanId(issueKey),
      fetchSingleIssue(issueKey),
    ]);
    // Older plans may predate the per-issue pointer. They still require a matching live assignee.
    if ((activePlanId && activePlanId !== plan.id) || issue.assignee?.accountId !== ticketEntry.newAssigneeAccountId) {
      throw new Error('This handoff is no longer current for the issue. Refresh the continuity card.');
    }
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

  const updatedPlan: ExecutedHandoffPlan = {
    ...plan,
    twgRevision,
    acknowledgments,
  };
  await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);

  const reassignedTickets = plan.tickets.filter((t) => t.reassigned);
  const trackedTickets = reassignedTickets.length > 0 ? reassignedTickets : plan.tickets;
  const trackedKeys = new Set(trackedTickets.map((t) => normalizeIssueKey(t.issueKey)));
  const acknowledgedCount = Object.keys(acknowledgments).filter((k) =>
    trackedKeys.has(normalizeIssueKey(k))
  ).length;

  return {
    planId: plan.id,
    issueKey,
    acknowledgment,
    acknowledgedCount,
    totalHandedOffCount: trackedTickets.length,
  };
}

/**
 * Safely reverts all reassigned Jira issues in a handoff plan back to the outgoing owner
 * and records rollback metadata on the plan in Forge KVS.
 */
async function restoreTicketAssignee(
  planId: string,
  ticket: ExecutedTicketResult,
  comment: string,
  openOnly = false
): Promise<void> {
  if (ticket.previousAssigneeAccountId === undefined) {
    throw new Error('This older plan did not record the original assignee. Verify Jira history and restore it in Jira.');
  }
  const issueKey = normalizeIssueKey(ticket.issueKey);
  await withHandoffLock(`issue:${issueKey}`, async () => {
    if (await getActiveIssuePlanId(issueKey) !== planId) {
      throw new Error('This plan no longer owns the active handoff. Verify the assignment in Jira.');
    }
    const live = await fetchIssueAssignment(issueKey);
    if (openOnly && live.done) throw new Error('This issue was closed. Refresh the catch-up brief.');
    if (live.accountId === ticket.previousAssigneeAccountId && live.accountId !== ticket.newAssigneeAccountId) {
      return;
    }
    if (live.accountId !== ticket.newAssigneeAccountId) {
      throw new Error('The Jira assignee changed since this handoff. Review the issue in Jira.');
    }
    await reassignJiraIssue(issueKey, ticket.previousAssigneeAccountId ?? null, {
      expectedAssigneeAccountId: live.accountId,
      requireOpen: openOnly,
    });
    await postJiraComment(issueKey, comment).catch(() => undefined);
  });
}

export function rollbackHandoffPlan(planId: string): Promise<RollbackResult> {
  return withHandoffLock(`plan:${planId}`, () => performRollback(planId));
}

async function performRollback(planId: string): Promise<RollbackResult> {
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

  const alreadyRolledBack = new Set(
    (plan.rolledBackIssueKeys ?? []).map((k) => normalizeIssueKey(k))
  );
  const alreadyReclaimed = new Set(
    (plan.reclaimedIssueKeys ?? []).map((k) => normalizeIssueKey(k))
  );
  const targetTickets = plan.tickets.filter((t) => {
    if (!t.reassigned) return false;
    const norm = normalizeIssueKey(t.issueKey);
    return !alreadyRolledBack.has(norm) && !alreadyReclaimed.has(norm);
  });
  if (targetTickets.length === 0) {
    throw new Error(`Handoff plan ${planId} has no reassigned tickets to roll back.`);
  }
  const revertedKeys: string[] = [];
  const failedKeys: Array<{ issueKey: string; error: string }> = [];

  await mapWithConcurrency(targetTickets, 4, async (ticket) => {
    try {
      if (!canStartHandoffWork()) {
        throw new Error('Baton paused before the time limit. Retry rollback to restore this issue.');
      }
      await restoreTicketAssignee(
        plan.id,
        ticket,
        `[Baton Handoff Rolled Back]\nRestored the previous Jira assignee by ${currentUser.displayName} (Handoff Plan ${plan.id}).`
      );
      revertedKeys.push(ticket.issueKey);
    } catch (err) {
      failedKeys.push({
        issueKey: ticket.issueKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const rolledBackAt = new Date().toISOString();
  const partial = failedKeys.length > 0;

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
    rolledBackAt,
    rolledBackByDisplayName: currentUser.displayName,
    partial,
  };
}

export async function getWelcomeBackDiff(planId?: string): Promise<WelcomeBackDiff> {
  let plan: ExecutedHandoffPlan | undefined;
  let hasFullPlan = true;
  if (planId) {
    plan = await getHandoffPlanById(planId);
  } else {
    const currentUser = await getCurrentUser();
    // O(1) lookup for the caller's own active handoff even if >50 plans occurred in other teams
    plan = await findLatestActivePlanForUser(currentUser.accountId);
    if (!plan) {
      const visiblePlans = (await listHandoffHistory(20)).filter((entry) =>
        !entry.executionPending && entry.reassignedCount > 0
      );
      plan =
        visiblePlans.find(
          (p) => p.outgoingAccountId === currentUser.accountId && !p.rolledBackAt && !p.reclaimedAt
        ) ??
        visiblePlans.find(
          (p) => p.outgoingAccountId === currentUser.accountId && !p.rolledBackAt
        ) ??
        visiblePlans.find((p) => !p.rolledBackAt && !p.reclaimedAt) ??
        visiblePlans.find((p) => !p.rolledBackAt) ??
        visiblePlans[0];
      const fullPlan = plan && await getHandoffPlanById(plan.id);
      hasFullPlan = Boolean(fullPlan);
      plan = fullPlan ?? plan;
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
  const liveByKey = new Map<string, JiraIssueSnapshot>();
  if (handedOffTickets.length > 0) {
    const liveIssues = await fetchIssuesByKeys(
      handedOffTickets.map((t) => t.issueKey),
      { fields: ['summary', 'status', 'assignee', 'comment'] }
    );
    for (const issue of liveIssues) {
      liveByKey.set(normalizeIssueKey(issue.key), issue);
    }
  }

  const rows = await mapWithConcurrency(handedOffTickets, 4, async (t): Promise<WelcomeBackTicketDiff | undefined> => {
    const normKey = normalizeIssueKey(t.issueKey);
    const alreadyReclaimed = planFullyReclaimed || reclaimedSet.has(normKey);
    const live = liveByKey.get(normKey);
    if (!live) return undefined;

    const comments = live.commentsTruncated
      ? await fetchJiraCommentsSince(live.key, executedMs)
      : live.comments.filter((comment) => Date.parse(comment.created) > executedMs);
    const newComments = comments.filter((comment) => comment.batonPlanId !== plan.id);
    const latest = newComments.reduce<(typeof newComments)[number] | undefined>(
      (latest, comment) => !latest || Date.parse(comment.created) > Date.parse(latest.created) ? comment : latest,
      undefined,
    );
    const isDone = live.statusCategory.toLowerCase() === 'done';
    const currentAssignee = live.assignee?.accountId ?? null;
    const canReclaim = !isDone && !plan.rolledBackAt && !alreadyReclaimed && !rolledBackSet.has(normKey) &&
      t.previousAssigneeAccountId !== undefined &&
      (currentAssignee === t.newAssigneeAccountId || currentAssignee === t.previousAssigneeAccountId) &&
      await getActiveIssuePlanId(normKey) === plan.id;
    return {
      issueKey: live.key,
      summary: live.summary,
      currentStatus: live.status,
      isDone,
      alreadyReclaimed,
      canReclaim,
      currentAssigneeName: live.assignee?.displayName ?? 'Unassigned',
      newCommentsCount: newComments.length,
      latestCommentExcerpt: latest?.excerpt,
    };
  });
  const tickets = rows.filter((ticket) => ticket !== undefined);

  const resolvedCount = tickets.filter((t) => t.isDone).length;
  const stillOpenCount = tickets.length - resolvedCount;
  const reclaimableCount = tickets.filter((ticket) => ticket.canReclaim).length;
  const canComplete = hasFullPlan && !plan.rolledBackAt && !planFullyReclaimed && handedOffTickets.length > 0 &&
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
    totalNewComments,
    tickets,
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
  const liveByKey = new Map<string, JiraIssueSnapshot>();

  if (handedOffKeys.length > 0) {
    const liveIssues = await fetchIssuesByKeys(handedOffKeys, {
      includeRemoteLinks: false,
      fields: ['status', 'assignee'],
    });
    for (const issue of liveIssues) {
      liveByKey.set(normalizeIssueKey(issue.key), issue);
    }
  }

  // Jira search can lag behind a reopen. Confirm every indexed Done or missing issue
  // directly before excluding it from a plan's outstanding work.
  const remainingKeys = handedOffKeys.filter((key) => !alreadyReclaimedOrRolledBack.has(key));
  const keysToVerify = remainingKeys.filter((key) => {
    const issue = liveByKey.get(key);
    return !issue || issue.statusCategory.toLowerCase() === 'done';
  });
  const verified = new Map(await mapWithConcurrency(keysToVerify, 4, async (key) => {
    const issue = canStartHandoffWork() ? await fetchIssueAssignment(key).catch(() => undefined) : undefined;
    return [key, issue] as const;
  }));
  const openKeys = remainingKeys.filter((key) => !verified.get(key)?.done);

  const requestedKeySet = params.issueKeys && new Set(params.issueKeys.map(normalizeIssueKey).filter(Boolean));
  const targetKeys = requestedKeySet
    ? openKeys.filter((k) => requestedKeySet.has(k))
    : openKeys;

  const planTicketByKey = new Map(plan.tickets.map((ticket) => [normalizeIssueKey(ticket.issueKey), ticket]));
  const reclaimedKeys: string[] = [];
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
      await restoreTicketAssignee(
        plan.id,
        ticket,
        `[Baton Welcome Back]\nRestored the previous Jira assignee following their return (Handoff Plan ${plan.id}).`,
        true
      );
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
    reclaimedAt,
  };
}
