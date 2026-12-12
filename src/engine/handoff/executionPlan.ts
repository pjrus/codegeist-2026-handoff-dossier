import { randomUUID } from 'node:crypto';
import { buildContinuityBriefText, hasTribalKnowledgeGap } from '../scoring';
import { normalizeIssueKey } from '../queryUtils';
import {
  AnalyzedTicket,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  JiraUser,
  PendingHandoffTicket,
  TicketAssignmentSelection,
} from '../types';

export function planTicket(
  ticket: AnalyzedTicket,
  outgoing: JiraUser,
  selection: TicketAssignmentSelection,
  newAssigneeDisplayName: string,
  input: Pick<ExecuteHandoffInput, 'handoffNotes' | 'leaveStartDate' | 'returnDate'>
): PendingHandoffTicket {
  return {
    issueKey: normalizeIssueKey(ticket.issue.key),
    summary: ticket.issue.summary,
    riskScore: ticket.riskScore,
    riskLevel: ticket.riskLevel,
    newAssigneeAccountId: selection.newAssigneeAccountId,
    newAssigneeDisplayName,
    previousAssigneeAccountId: ticket.issue.assignee?.accountId ?? null,
    reassigned: false,
    commentPosted: false,
    hasTribalKnowledgeGap: ticket.hasTribalKnowledgeGap,
    brief: buildContinuityBriefText(ticket, outgoing, newAssigneeDisplayName, undefined, {
      leaveStartDate: input.leaveStartDate,
      returnDate: input.returnDate,
      forJiraComment: true,
    }),
  };
}

export function ticketResult(ticket: PendingHandoffTicket): ExecutedTicketResult {
  const { brief, assignmentStarted, previousPlanId, commentStarted, finished, ...result } = ticket;
  return result;
}

function leaveDate(value?: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('Enter a valid calendar date in YYYY-MM-DD format.');
  }
  return value;
}

export function validateLeaveWindow(input: { leaveStartDate?: string; returnDate?: string }) {
  const start = leaveDate(input.leaveStartDate);
  const end = leaveDate(input.returnDate);
  if (start && end && start > end) throw new Error('Return date cannot precede the leave start date.');
}

export function createPendingPlan(params: {
  executor: JiraUser;
  outgoingUser: JiraUser;
  projectKey?: string;
  siteBaseUrl?: string;
  planned: PendingHandoffTicket[];
  input: ExecuteHandoffInput;
}): ExecutedHandoffPlan {
  const { executor, outgoingUser, projectKey, siteBaseUrl, planned, input } = params;
  return {
    id: `plan-${Date.now()}-${randomUUID().slice(0, 8)}`,
    executedAt: new Date().toISOString(),
    executedByAccountId: executor.accountId,
    outgoingAccountId: outgoingUser.accountId,
    outgoingDisplayName: outgoingUser.displayName,
    projectKey,
    siteBaseUrl,
    totalTickets: planned.length,
    reassignedCount: 0,
    criticalOrHighRiskCount: planned.filter((ticket) => ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High').length,
    tribalKnowledgeGapCount: planned.filter((ticket) => ticket.hasTribalKnowledgeGap).length,
    twgIngested: false,
    notes: input.handoffNotes,
    leaveStartDate: input.leaveStartDate?.trim() || undefined,
    returnDate: input.returnDate?.trim() || undefined,
    pendingExecution: { spaceId: input.spaceId, tickets: planned },
    tickets: planned.map(ticketResult),
  };
}
