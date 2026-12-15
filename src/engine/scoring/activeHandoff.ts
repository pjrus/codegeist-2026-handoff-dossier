import { normalizeIssueKey } from '../queryUtils';
import type { ExecutedHandoffPlan } from '../types';

export function isActiveHandoff(plan: ExecutedHandoffPlan): boolean {
  return !plan.pendingExecution && !plan.executionPending && !plan.rolledBackAt && !plan.reclaimedAt && plan.reassignedCount > 0;
}

export function remainingRollbackKeys(plan: ExecutedHandoffPlan): string[] {
  const restored = new Set([
    ...(plan.rolledBackIssueKeys ?? []),
    ...(plan.reclaimedIssueKeys ?? []),
  ].map(normalizeIssueKey));
  return plan.tickets.filter(ticket => ticket.reassigned && !restored.has(normalizeIssueKey(ticket.issueKey)))
    .map(ticket => normalizeIssueKey(ticket.issueKey));
}

export function handoffStatus(plan: ExecutedHandoffPlan) {
  const pending = plan.pendingExecution || plan.executionPending;
  const partialRecovery = Boolean(plan.reclaimedIssueKeys?.length || plan.rolledBackIssueKeys?.length);
  const status = plan.rolledBackAt ? 'rolled-back' : plan.reclaimedAt ? 'reclaimed' :
    pending ? 'pending' : partialRecovery ? 'partially-restored' :
    plan.tickets.some(ticket => ticket.assignmentUnverified) ? 'verification-required' :
    plan.reassignedCount ? 'active' : 'no-confirmed-assignments';
  const outstandingCount = plan.rolledBackAt || plan.reclaimedAt ? 0 :
    pending ? null : plan.tickets.length ? remainingRollbackKeys(plan).length : plan.reassignedCount;
  return { status, outstandingCount, dossierPending: Boolean(plan.dossierPending) };
}

export function acknowledgmentCounts(
  plan: Pick<ExecutedHandoffPlan, 'tickets' | 'reassignedCount' | 'acknowledgments'>
): { acknowledgedCount: number; totalHandedOff: number } {
  const reassignedKeys = new Set(
    plan.tickets.filter((t) => t.reassigned).map((t) => normalizeIssueKey(t.issueKey))
  );
  const totalHandedOff = reassignedKeys.size || plan.reassignedCount;
  const ackKeys = new Set(
    Object.keys(plan.acknowledgments ?? {})
      .map(normalizeIssueKey)
      .filter((key) => (reassignedKeys.size > 0 ? reassignedKeys.has(key) : Boolean(key)))
  );
  return { acknowledgedCount: ackKeys.size, totalHandedOff };
}

export function executionSummary(plan: ExecutedHandoffPlan) {
  return {
    executionPending: plan.executionPending,
    dossierPending: plan.dossierPending,
    failedAssignments: plan.executionPending ? 0 : plan.tickets.filter(t => !t.reassigned && !t.assignmentUnverified).length,
    unverified: plan.tickets.filter(t => t.assignmentUnverified).length,
    failedComments: plan.executionPending ? 0 : plan.tickets.filter(t => t.reassigned && !t.commentPosted).length,
    reassignedCount: plan.reassignedCount,
    confluenceDossierError: plan.confluenceDossierError,
  };
}
