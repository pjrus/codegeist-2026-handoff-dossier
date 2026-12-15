import { readThresholds, thresholdsByProject } from './thresholds';
import {
  clearExecutionTickets,
  discardPendingHandoff,
  getActiveIssuePlanId,
  getExecutionTicket,
  getRawHandoffPlanById,
  saveExecutionTicket,
  savePendingHandoff,
  withHandoffLock,
  saveHandoffPlan,
} from '../historyStore';
import { canStartHandoffWork } from '../handoffLifecycleService';
import {
  assignableUsersByProject,
  fetchIssueAssignment,
  fetchIssuesByKeys,
  fetchSingleIssue,
  getCurrentUser,
  getSiteBaseUrl,
  hasHandoffComment,
  listAssignableUsers,
  postJiraComment,
  reassignJiraIssue,
} from '../jiraClient';
import { executionSummary, computeRiskScore, hasTribalKnowledgeGap } from '../scoring';
import {
  jiraRejectedWrite,
  mapWithConcurrency,
  normalizeIssueKey,
  normalizeProjectKey,
} from '../queryUtils';
import {
  AnalyzedTicket,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  JiraUser,
  PendingHandoffTicket,
  ResumeHandoffResult,
  TicketAssignmentSelection,
} from '../types';
import { resolveLinkedConfluencePages } from './linkedPages';
import { validateLeaveWindow, planTicket, createPendingPlan, ticketResult } from './executionPlan';
import { publishPendingDossier } from './dossiers';

export async function executeSingleTicketHandoff(params: TicketAssignmentSelection & {
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
}): Promise<ExecutedTicketResult> {
  validateLeaveWindow(params);
  const [issue, executor, siteBaseUrl] = await Promise.all([
    fetchSingleIssue(normalizeIssueKey(params.issueKey)),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (issue.statusCategory.toLowerCase() === 'done') {
    throw new Error('This ticket is closed. Refresh the preview before executing a handoff.');
  }
  const outgoingUser = issue.assignee ?? { accountId: '', displayName: 'Unassigned' };
  const previousAssignee = issue.assignee?.accountId ?? null;
  if (params.expectedAssigneeAccountId !== undefined && previousAssignee !== params.expectedAssigneeAccountId) {
    throw new Error('The Jira assignee changed. Refresh the preview before executing a handoff.');
  }
  const teammates = params.newAssigneeDisplayName ? [] : await listAssignableUsers(issue.projectKey).catch(() => []);
  const targetName = params.newAssigneeDisplayName?.trim()
    || (teammates.find((user) => user.accountId === params.newAssigneeAccountId)?.displayName
    ?? (params.newAssigneeAccountId === executor.accountId ? executor.displayName : params.newAssigneeAccountId));
  const linkedPages = resolveLinkedConfluencePages(issue, new Map());
  const analyzed = {
    issue,
    ...computeRiskScore(issue, linkedPages.length, undefined, (await readThresholds(issue.projectKey, issue.projectId)).urgencyDays),
    linkedPages,
    hasTribalKnowledgeGap: hasTribalKnowledgeGap(issue, linkedPages.length),
    recommendedReplacements: [],
  };
  const ticket = planTicket(analyzed, outgoingUser, params, targetName);
  const plan = createPendingPlan({
    executor, outgoingUser, siteBaseUrl, projectKey: issue.projectKey, planned: [ticket],
    input: { ...params, outgoingAccountId: outgoingUser.accountId, assignments: [params] },
  });
  await savePendingHandoff(plan);
  const result = await resumeBatchHandoff(plan.id, executor);
  if (result.executionPending) {
    throw new Error('Handoff paused. Open Handoff History and select Resume handoff.');
  }
  return { ...result.tickets[0], previousPlanId: undefined };
}

/**
 * Lightweight context builder for `executeBatchHandoff`:
 * fetches ONLY the selected issue keys (skipping team WIP counts, Teamwork Graph queries,
 * and replacement ranking) to reserve the invocation budget for Jira writes.
 */
async function buildLightweightExecutionPreview(
  input: ExecuteHandoffInput,
  executor: JiraUser
) {
  const outgoingAccountId =
    !input.outgoingAccountId || input.outgoingAccountId === 'current'
      ? executor.accountId
      : input.outgoingAccountId;
  const requestedKeys = input.assignments
    .filter((s) => Boolean(s.newAssigneeAccountId) && Boolean(s.issueKey?.trim()))
    .map((s) => normalizeIssueKey(s.issueKey));

  const normalizedProjectKey = normalizeProjectKey(input.projectKey);
  const [fetchedIssues, scopedTeammates] = await Promise.all([
    fetchIssuesByKeys(requestedKeys, { includeRemoteLinks: true }),
    normalizedProjectKey ? listAssignableUsers(normalizedProjectKey) : Promise.resolve([]),
  ]);

  const openSelectedIssues = fetchedIssues.filter(
    (issue) =>
      issue.statusCategory.toLowerCase() !== 'done' &&
      (!issue.assignee?.accountId || issue.assignee.accountId === outgoingAccountId) &&
      (!normalizedProjectKey || normalizeProjectKey(issue.projectKey) === normalizedProjectKey)
  );

  const usersByProject = await assignableUsersByProject(
    new Set(openSelectedIssues.map((issue) => issue.projectKey)),
    normalizedProjectKey,
    scopedTeammates
  );
  const teammates = Array.from(
    new Map(
      [...scopedTeammates, ...[...usersByProject.values()].flat(), executor]
        .filter((u) => Boolean(u.accountId))
        .map((u) => [u.accountId, u])
    ).values()
  );

  const outgoingUser =
    teammates.find((u) => u.accountId === outgoingAccountId) ??
    openSelectedIssues.find((i) => i.assignee?.accountId === outgoingAccountId)?.assignee ??
    (outgoingAccountId === executor.accountId
      ? executor
      : { accountId: outgoingAccountId, displayName: 'Selected User' });

  const thresholds = await thresholdsByProject(openSelectedIssues);
  const analyzedTickets: AnalyzedTicket[] = openSelectedIssues.map((issue) => {
    const linkedPages = resolveLinkedConfluencePages(issue, new Map());
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length, undefined, thresholds.get(issue.projectKey)?.urgencyDays);
    return {
      issue,
      riskScore,
      riskLevel,
      riskFactors,
      linkedPages,
      hasTribalKnowledgeGap: hasTribalKnowledgeGap(issue, linkedPages.length),
      recommendedReplacements: [],
    };
  });

  return {
    outgoingUser,
    projectKey: normalizedProjectKey,
    tickets: analyzedTickets,
    availableTeammates: teammates,
  };
}

export async function executeBatchHandoff(
  input: ExecuteHandoffInput
): Promise<ExecutedHandoffPlan> {
  validateLeaveWindow(input);
  const [executor, siteBaseUrl] = await Promise.all([getCurrentUser(), getSiteBaseUrl()]);
  const preview = await buildLightweightExecutionPreview(input, executor);

  const ticketByKey = new Map(preview.tickets.map((ticket) => [normalizeIssueKey(ticket.issue.key), ticket]));
  const teammateById = new Map(preview.availableTeammates.map((user) => [user.accountId, user]));
  const distinct = new Map(input.assignments.map((selection) => [normalizeIssueKey(selection.issueKey), selection]));
  const planned = Array.from(distinct, ([issueKey, selection]) => {
    const ticket = ticketByKey.get(issueKey);
    const assignee = ticket?.issue.assignee?.accountId ?? null;
    if (!ticket || (selection.expectedAssigneeAccountId !== undefined && selection.expectedAssigneeAccountId !== assignee)) {
      return {
        ...selection, issueKey, summary: 'Issue unavailable or changed',
        riskLevel: 'Low' as const, riskScore: 0,
        newAssigneeDisplayName: selection.newAssigneeAccountId, hasTribalKnowledgeGap: false,
        reassigned: false, commentPosted: false, brief: '', finished: true,
        error: 'Issue unavailable, closed, or assigned to someone else. Refresh the preview.',
      };
    }
    const targetName = teammateById.get(selection.newAssigneeAccountId)?.displayName ?? selection.newAssigneeAccountId;
    return planTicket(ticket, preview.outgoingUser, selection, targetName);
  });
  if (!planned.some((ticket) => !ticket.finished)) {
    throw new Error('No selected open tickets remain to hand off. Refresh the preview and try again.');
  }

  const plan = createPendingPlan({
    executor, outgoingUser: preview.outgoingUser, projectKey: preview.projectKey, siteBaseUrl, planned, input,
  });
  await savePendingHandoff(plan);
  const result = await resumeBatchHandoff(plan.id, executor);
  return { ...result, tickets: result.tickets.map(ticket => ({ ...ticket, previousPlanId: undefined })) };
}

async function executePendingTicket(plan: ExecutedHandoffPlan, initial: PendingHandoffTicket) {
  if (initial.finished) return initial;
  return withHandoffLock(`issue:${initial.issueId ?? initial.issueKey}`, async () => {
    const ticket = (await getExecutionTicket(plan.id, initial.issueKey)) ?? { ...initial };
    if (ticket.finished) return ticket;
    const live = await fetchIssueAssignment(ticket.issueKey).catch((error: unknown) => {
      if (!jiraRejectedWrite(error)) throw error;
      return undefined;
    });
    if (!live) {
      ticket.assignmentUnverified = Boolean(ticket.assignmentStarted && !ticket.reassigned);
      ticket.error = ticket.assignmentUnverified
        ? 'Jira access changed before Baton could confirm the assignment. Verify this issue in Jira.'
        : 'This issue is no longer accessible. Review its Jira permissions.';
      ticket.finished = true;
      await saveExecutionTicket(plan.id, ticket);
      return ticket;
    }
    if (ticket.issueId && live.issueId && ticket.issueId !== live.issueId) {
      ticket.error = 'This issue key now refers to a different Jira issue. Review the original ticket.';
      ticket.assignmentUnverified = Boolean(ticket.assignmentStarted && !ticket.reassigned);
      ticket.finished = true;
      await saveExecutionTicket(plan.id, ticket);
      return ticket;
    }
    let assignedNow = false;
    if (!ticket.reassigned) {
      const activePlanId = await getActiveIssuePlanId(ticket.issueKey, ticket.issueId) ?? null;
      if (ticket.assignmentStarted && ticket.previousPlanId !== undefined && activePlanId !== ticket.previousPlanId) {
        ticket.error = 'A newer handoff owns this issue. Review the assignment in Jira.';
        ticket.finished = true;
        await saveExecutionTicket(plan.id, ticket);
        return ticket;
      }
      const alreadyApplied = ticket.assignmentStarted && live.accountId === ticket.newAssigneeAccountId;
      if (alreadyApplied) {
        // A manual edit by the executor is indistinguishable from an app write
        // in Jira history. Only a stored success response proves acceptance.
        if (!ticket.assignmentAccepted) {
          ticket.assignmentUnverified = true;
          ticket.error = 'No saved Jira confirmation. Check issue history and complete this handoff manually.';
          ticket.finished = true;
          await saveExecutionTicket(plan.id, ticket);
          return ticket;
        }
        ticket.reassigned = true;
      } else if (ticket.assignmentAccepted || live.done || live.accountId !== ticket.previousAssigneeAccountId) {
        ticket.error = 'Jira status or assignee changed. Review the issue before handing it off.';
      } else {
        ticket.assignmentStarted = true;
        ticket.previousPlanId = activePlanId;
        await saveExecutionTicket(plan.id, ticket);
        try {
          await reassignJiraIssue(ticket.issueId ?? ticket.issueKey, ticket.newAssigneeAccountId, {
            expectedAssigneeAccountId: live.accountId,
            requireOpen: true,
            onAccepted: async () => {
              await saveExecutionTicket(plan.id, { ...ticket, assignmentAccepted: true });
              ticket.assignmentAccepted = true;
            },
          });
          ticket.reassigned = true;
          assignedNow = true;
        } catch (err) {
          if (!jiraRejectedWrite(err)) throw err;
          ticket.error = err instanceof Error ? err.message : 'Jira rejected the assignee.';
        }
      }
      await saveExecutionTicket(plan.id, ticket, ticket.reassigned);
    }

    if (ticket.reassigned && !ticket.commentPosted && !assignedNow &&
        (live.accountId !== ticket.newAssigneeAccountId || await getActiveIssuePlanId(ticket.issueKey, ticket.issueId) !== plan.id)) {
      ticket.error = 'The current Jira assignment no longer matches this handoff. Baton did not post the brief.';
    } else if (ticket.reassigned && !ticket.commentPosted) {
      const marker = `[Baton plan ${plan.id}]`;
      if (ticket.commentStarted && await hasHandoffComment(
        ticket.issueId ?? ticket.issueKey, plan.id, plan.executedAt, plan.executedByAccountId, canStartHandoffWork,
      )) {
        ticket.commentPosted = true;
      } else {
        ticket.commentStarted = true;
        await saveExecutionTicket(plan.id, ticket);
        try {
          const notes = plan.notes?.trim();
          // Pending plans created before date redaction already contain a rendered brief.
          const brief = ticket.brief.replace(/^(?:Leave Window|Leave Start|Expected Return): .*\n/gm, '');
          const text = [brief, ...(notes ? [`Manager Notes: ${notes}`] : []), marker].join('\n\n');
          await postJiraComment(ticket.issueId ?? ticket.issueKey, text);
          ticket.commentPosted = true;
        } catch (err) {
          if (!jiraRejectedWrite(err)) throw err;
          ticket.error = err instanceof Error ? err.message : 'Jira rejected the continuity comment.';
        }
      }
    }
    ticket.finished = true;
    await saveExecutionTicket(plan.id, ticket);
    return ticket;
  });
}

export async function resumeBatchHandoff(planId: string, authenticatedExecutor?: JiraUser): Promise<ExecutedHandoffPlan> {
  const executor = authenticatedExecutor ?? await getCurrentUser();
  return withHandoffLock(`plan:${planId}`, async () => {
    const plan = await getRawHandoffPlanById(planId);
    if (!plan || plan.executedByAccountId !== executor.accountId) {
      throw new Error('This handoff is unavailable to the current user.');
    }
    if (plan.rolledBackAt || plan.reclaimedAt) {
      throw new Error('This handoff is already closed. Refresh Handoff History.');
    }
    if (!plan.pendingExecution) {
      return publishPendingDossier(plan, true);
    }

    const { spaceId, tickets } = plan.pendingExecution;
    const outcomes = await mapWithConcurrency(tickets, 4, async (ticket) => {
      try {
        if (!ticket.finished && !canStartHandoffWork()) {
          const receipt = await getExecutionTicket(plan.id, ticket.issueKey);
          return { ticket: receipt ?? ticket, paused: !receipt?.finished };
        }
        return { ticket: await executePendingTicket(plan, ticket) };
      } catch (error) {
        return { error };
      }
    });
    const interrupted = outcomes.find((outcome) => 'error' in outcome);
    if (interrupted) {
      throw new Error('Handoff interrupted. Open Handoff History and select Resume to reconcile Jira and continue.', {
        cause: interrupted.error,
      });
    }

    const result: ExecutedHandoffPlan = {
      ...plan,
      pendingExecution: undefined,
      pendingDossierSpaceId: spaceId,
      tickets: outcomes.flatMap((outcome) => outcome.ticket ? [ticketResult(outcome.ticket)] : []),
    };
    result.reassignedCount = result.tickets.filter((ticket) => ticket.reassigned).length;
    if (outcomes.some((outcome) => outcome.paused)) {
      return { ...result, pendingDossierSpaceId: undefined, executionPending: true };
    }
    if (!result.reassignedCount && !result.tickets.some((ticket) => ticket.assignmentUnverified)) {
      await discardPendingHandoff(plan);
      await clearExecutionTickets(plan.id, tickets).catch(() => undefined);
      return result;
    }

    if (!result.reassignedCount) result.pendingDossierSpaceId = undefined;
    await saveHandoffPlan(result);
    await clearExecutionTickets(plan.id, tickets).catch(() => undefined);
    return publishPendingDossier(result);
  });
}

// Return aggregate outcomes only. Jira access may have changed since the preview.
export async function resumeHandoffSummary(planId: string): Promise<ResumeHandoffResult> {
  return executionSummary(await resumeBatchHandoff(planId));
}
