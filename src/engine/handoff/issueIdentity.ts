import { getActiveIssuePlanId, getRawHandoffPlanById } from '../historyStore';
import { normalizeIssueKey } from '../queryUtils';
import type { ExecutedHandoffPlan, ExecutedTicketResult, JiraIssueSnapshot } from '../types';

// Keep lifecycle receipts keyed by the original plan key. Jira's numeric ID
// follows a move and prevents a reused key from matching an unrelated issue.
export function matchPlanIssues(tickets: ExecutedTicketResult[], issues: JiraIssueSnapshot[]) {
  const byId = new Map(issues.map(issue => [issue.id, issue]));
  const byKey = new Map(issues.map(issue => [normalizeIssueKey(issue.key), issue]));
  const matches = new Map<string, JiraIssueSnapshot>();
  for (const ticket of tickets) {
    const key = normalizeIssueKey(ticket.issueKey);
    const issue = ticket.issueId ? byId.get(ticket.issueId) : byKey.get(key);
    if (issue) matches.set(key, issue);
  }
  return matches;
}

export async function restorationAccess(plan: ExecutedHandoffPlan, ticket: ExecutedTicketResult) {
  const key = normalizeIssueKey(ticket.issueKey);
  const owner = await getActiveIssuePlanId(key, ticket.issueId);
  if (owner === plan.id) return 'current';
  if (!owner || ticket.previousPlanId !== undefined || ticket.previousAssigneeAccountId === undefined ||
      ticket.previousAssigneeAccountId === ticket.newAssigneeAccountId) return 'blocked';

  // Before predecessor IDs, reversing a nested handoff left the closed plan
  // in the issue index. Permit bookkeeping only after manual Jira restoration.
  const successor = await getRawHandoffPlanById(owner);
  if (!successor || successor.pendingExecution || !(Date.parse(successor.executedAt) > Date.parse(plan.executedAt))) return 'blocked';
  const reversed = [...(successor.rolledBackIssueKeys ?? []), ...(successor.reclaimedIssueKeys ?? [])];
  const entry = successor.tickets.find(t => normalizeIssueKey(t.issueKey) === key);
  if (!entry?.reassigned || entry.previousPlanId !== undefined ||
      entry.previousAssigneeAccountId !== ticket.newAssigneeAccountId ||
      !reversed.some(k => normalizeIssueKey(k) === key)) return 'blocked';
  return 'manual';
}
