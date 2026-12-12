import { normalizeIssueKey } from '../queryUtils';
import type { ExecutedHandoffPlan } from '../types';

export function isActiveHandoff(plan: ExecutedHandoffPlan): boolean {
  return !plan.pendingExecution && !plan.rolledBackAt && !plan.reclaimedAt && plan.reassignedCount > 0;
}

export function remainingRollbackKeys(plan: ExecutedHandoffPlan): string[] {
  const restored = new Set([
    ...(plan.rolledBackIssueKeys ?? []),
    ...(plan.reclaimedIssueKeys ?? []),
  ].map(normalizeIssueKey));
  return plan.tickets.filter(ticket => ticket.reassigned && !restored.has(normalizeIssueKey(ticket.issueKey)))
    .map(ticket => normalizeIssueKey(ticket.issueKey));
}
