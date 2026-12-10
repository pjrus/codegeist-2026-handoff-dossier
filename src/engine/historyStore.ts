import { kvs, WhereConditions } from '@forge/kvs';
import { ExecutedHandoffPlan } from './types';

const PLAN_KEY_PREFIX = 'baton:plan:';
const LEGACY_HISTORY_KEY = 'baton:handoff-history:v1';

/**
 * Generates a lexicographically descending key prefix so newer plans sort first in KVS queries.
 */
function buildPlanKey(plan: ExecutedHandoffPlan): string {
  const ts = new Date(plan.executedAt).getTime();
  const safeTs = Number.isNaN(ts) ? Date.now() : ts;
  const reverseTs = String(9999999999999 - safeTs).padStart(13, '0');
  const safeId = plan.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return `${PLAN_KEY_PREFIX}${reverseTs}:${safeId}`;
}

export async function listHandoffHistory(limit = 10): Promise<ExecutedHandoffPlan[]> {
  const capped = Math.max(1, Math.min(50, limit));
  const plansById = new Map<string, ExecutedHandoffPlan>();

  try {
    const queryResult = await kvs
      .query()
      .where('key', WhereConditions.beginsWith(PLAN_KEY_PREFIX))
      .limit(capped)
      .getMany();

    for (const entry of queryResult.results ?? []) {
      const plan = entry.value as ExecutedHandoffPlan | undefined;
      if (plan?.id) {
        plansById.set(plan.id, plan);
      }
    }
  } catch (err) {
    console.warn('Baton: unable to query per-plan handoff history from KVS', err);
  }

  // Backwards-compatible read of any plans written before per-plan keys were introduced
  if (plansById.size < capped) {
    try {
      const legacy = (await kvs.get(LEGACY_HISTORY_KEY)) as ExecutedHandoffPlan[] | undefined;
      if (Array.isArray(legacy)) {
        for (const plan of legacy) {
          if (plan?.id && !plansById.has(plan.id)) {
            plansById.set(plan.id, plan);
          }
        }
      }
    } catch {
      // Ignore legacy fallback errors
    }
  }

  return Array.from(plansById.values())
    .sort((a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime())
    .slice(0, capped);
}

/**
 * Stores each Handoff Plan under its own KVS key to avoid concurrent overwrite races
 * and stay far below Forge KVS's 240 KiB per-value limit.
 */
export async function saveHandoffPlan(plan: ExecutedHandoffPlan): Promise<void> {
  await kvs.set(buildPlanKey(plan), plan);
}

export async function getHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  const plans = await listHandoffHistory(50);
  return plans.find((p) => p.id === id);
}

/**
 * Finds the most recent active (neither rolled back nor reclaimed) handoff plan
 * in which the given Jira issue key was reassigned.
 */
export async function findLatestActivePlanForIssue(
  issueKey: string
): Promise<ExecutedHandoffPlan | undefined> {
  const plans = await listHandoffHistory(50);
  return plans.find(
    (p) =>
      !p.rolledBackAt &&
      !p.reclaimedAt &&
      p.tickets.some((t) => t.issueKey === issueKey && t.reassigned)
  );
}
