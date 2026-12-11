import type { ExecutedHandoffPlan } from '../types';

export function isActiveHandoff(plan: ExecutedHandoffPlan): boolean {
  return !plan.rolledBackAt && !plan.reclaimedAt && plan.reassignedCount > 0;
}
