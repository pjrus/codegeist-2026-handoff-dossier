import { kvs, WhereConditions } from '@forge/kvs';
import { mapWithConcurrency } from './queryUtils';
import { ExecutedHandoffPlan, HandoffAcknowledgment } from './types';

const PLAN_KEY_PREFIX = 'baton:plan:';
const PLAN_ID_INDEX_PREFIX = 'baton:plan-id:';
const ACTIVE_ISSUE_PREFIX = 'baton:active-issue:';
const ACK_KEY_PREFIX = 'baton:ack:';
const LEGACY_HISTORY_KEY = 'baton:handoff-history:v1';

function sanitizeKeySegment(value: string, maxLen = 32): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, maxLen);
}

/**
 * Generates a lexicographically descending key prefix so newer plans sort first in KVS queries.
 */
export function buildPlanKey(plan: ExecutedHandoffPlan): string {
  const ts = new Date(plan.executedAt).getTime();
  const safeTs = Number.isNaN(ts) ? Date.now() : ts;
  const reverseTs = String(9999999999999 - safeTs).padStart(13, '0');
  const safeId = sanitizeKeySegment(plan.id, 32);
  return `${PLAN_KEY_PREFIX}${reverseTs}:${safeId}`;
}

function buildPlanIdIndexKey(planId: string): string {
  return `${PLAN_ID_INDEX_PREFIX}${sanitizeKeySegment(planId, 32)}`;
}

function buildActiveIssueKey(issueKey: string): string {
  return `${ACTIVE_ISSUE_PREFIX}${sanitizeKeySegment(issueKey, 32)}`;
}

function buildAckPrefix(planId: string): string {
  return `${ACK_KEY_PREFIX}${sanitizeKeySegment(planId, 32)}:`;
}

function buildAckKey(planId: string, issueKey: string): string {
  return `${buildAckPrefix(planId)}${sanitizeKeySegment(issueKey, 32)}`;
}

/**
 * Reads all per-ticket acknowledgments stored under `baton:ack:<planId>:*` and merges
 * with any inline `plan.acknowledgments` written before per-ticket ack keys were introduced.
 */
export async function listAcknowledgmentsForPlan(
  planId: string,
  inlineAcks?: Record<string, HandoffAcknowledgment>
): Promise<Record<string, HandoffAcknowledgment>> {
  const merged: Record<string, HandoffAcknowledgment> = { ...(inlineAcks ?? {}) };
  try {
    const prefix = buildAckPrefix(planId);
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(prefix))
        .limit(100);
      if (cursor) {
        query = query.cursor(cursor);
      }
      const res = await query.getMany();
      for (const entry of res.results ?? []) {
        const ack = entry.value as HandoffAcknowledgment | undefined;
        if (ack?.issueKey) {
          merged[ack.issueKey] = ack;
        }
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
  } catch (err) {
    console.warn(`Baton: unable to read per-ticket acknowledgments for ${planId}`, err);
  }
  return merged;
}

async function hydratePlan(plan: ExecutedHandoffPlan): Promise<ExecutedHandoffPlan> {
  const acknowledgments = await listAcknowledgmentsForPlan(plan.id, plan.acknowledgments);
  if (Object.keys(acknowledgments).length === 0) {
    return plan;
  }
  return { ...plan, acknowledgments };
}

/**
 * Writes a single ticket's acknowledgment to its own KVS key so concurrent sign-offs
 * by different backup owners never overwrite one another.
 */
export async function saveTicketAcknowledgment(
  planId: string,
  acknowledgment: HandoffAcknowledgment
): Promise<void> {
  await kvs.set(buildAckKey(planId, acknowledgment.issueKey), acknowledgment);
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

  const sorted = Array.from(plansById.values())
    .sort((a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime())
    .slice(0, capped);

  return mapWithConcurrency(sorted, 6, (plan) => hydratePlan(plan));
}

/**
 * Stores each Handoff Plan under its own KVS key, plus O(1) lookup pointers by plan ID
 * and active issue key so lookups scale past 50 plans without scanning history.
 */
export async function saveHandoffPlan(plan: ExecutedHandoffPlan): Promise<void> {
  const planKey = buildPlanKey(plan);
  await kvs.set(planKey, plan);

  // Maintain O(1) direct index from plan.id -> planKey
  try {
    await kvs.set(buildPlanIdIndexKey(plan.id), planKey);
  } catch (err) {
    console.warn('Baton: failed to update plan-id index in KVS', err);
  }

  // Maintain O(1) active-handoff pointers per reassigned issue (clearing any already-reclaimed keys)
  const isActive = !plan.rolledBackAt && !plan.reclaimedAt;
  const reclaimedSet = new Set(plan.reclaimedIssueKeys ?? []);
  const reassignedKeys = plan.tickets.filter((t) => t.reassigned).map((t) => t.issueKey);
  if (reassignedKeys.length > 0) {
    await mapWithConcurrency(reassignedKeys, 6, async (issueKey) => {
      try {
        const ptrKey = buildActiveIssueKey(issueKey);
        if (isActive && !reclaimedSet.has(issueKey)) {
          await kvs.set(ptrKey, plan.id);
        } else {
          const currentPtr = (await kvs.get(ptrKey)) as string | undefined;
          if (currentPtr === plan.id) {
            await kvs.delete(ptrKey);
          }
        }
      } catch {
        // Non-fatal index maintenance error
      }
    });
  }
}

/**
 * Re-reads the latest stored plan immediately before updating Teamwork Graph ingestion
 * metadata so slow connector backfills do not overwrite concurrent reclaim/rollback updates.
 */
export async function markPlanTwgIngested(planId: string, twgEntityId: string): Promise<void> {
  const latest = await getHandoffPlanById(planId);
  if (!latest) return;
  await kvs.set(buildPlanKey(latest), {
    ...latest,
    twgIngested: true,
    twgEntityId,
  });
}

export async function getHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  if (!id?.trim()) return undefined;

  // 1. O(1) direct index lookup (works regardless of total plan count)
  try {
    const indexedKey = (await kvs.get(buildPlanIdIndexKey(id))) as string | undefined;
    if (indexedKey) {
      const plan = (await kvs.get(indexedKey)) as ExecutedHandoffPlan | undefined;
      if (plan?.id === id) {
        return hydratePlan(plan);
      }
    }
  } catch {
    // Fall through to cursor scan
  }

  // 2. Paginated fallback for plans written before the plan-id index existed
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(PLAN_KEY_PREFIX))
        .limit(50);
      if (cursor) {
        query = query.cursor(cursor);
      }
      const res = await query.getMany();
      for (const entry of res.results ?? []) {
        const plan = entry.value as ExecutedHandoffPlan | undefined;
        if (plan?.id === id) {
          return hydratePlan(plan);
        }
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
  } catch (err) {
    console.warn('Baton: paginated plan lookup failed', err);
  }

  // 3. Legacy single-key array fallback
  try {
    const legacy = (await kvs.get(LEGACY_HISTORY_KEY)) as ExecutedHandoffPlan[] | undefined;
    const match = Array.isArray(legacy) ? legacy.find((p) => p?.id === id) : undefined;
    if (match) return hydratePlan(match);
  } catch {
    // Ignore legacy fallback errors
  }

  return undefined;
}

/**
 * Finds the most recent active (neither rolled back nor reclaimed) handoff plan
 * in which the given Jira issue key was reassigned.
 * Uses the O(1) `baton:active-issue:<key>` pointer written by `saveHandoffPlan`
 * so non-handed-off Jira issues never scan KVS history on every issue view.
 */
export async function findLatestActivePlanForIssue(
  issueKey: string
): Promise<ExecutedHandoffPlan | undefined> {
  if (!issueKey?.trim()) return undefined;

  try {
    const planId = (await kvs.get(buildActiveIssueKey(issueKey))) as string | undefined;
    if (!planId) return undefined;

    const plan = await getHandoffPlanById(planId);
    if (
      plan &&
      !plan.rolledBackAt &&
      !plan.reclaimedAt &&
      !(plan.reclaimedIssueKeys ?? []).includes(issueKey) &&
      plan.tickets.some((t) => t.issueKey === issueKey && t.reassigned)
    ) {
      return plan;
    }
  } catch (err) {
    console.warn(`Baton: unable to look up active handoff pointer for ${issueKey}`, err);
  }

  return undefined;
}
