import { kvs, WhereConditions } from '@forge/kvs';
import { clampLimit, mapWithConcurrency, normalizeIssueKey } from './queryUtils';
import { ExecutedHandoffPlan, HandoffAcknowledgment, PendingHandoffTicket, RovoHandoffDraft } from './types';

const PLAN_KEY_PREFIX = 'baton:plan:';
const PLAN_ID_INDEX_PREFIX = 'baton:plan-id:';
const ACTIVE_ISSUE_PREFIX = 'baton:active-issue:';
const USER_ACTIVE_PREFIX = 'baton:user-active:';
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
  return `${ACTIVE_ISSUE_PREFIX}${sanitizeKeySegment(normalizeIssueKey(issueKey), 32)}`;
}

function buildUserActiveKey(accountId: string): string {
  return `${USER_ACTIVE_PREFIX}${sanitizeKeySegment(accountId, 128)}`;
}

function buildAckPrefix(planId: string): string {
  return `${ACK_KEY_PREFIX}${sanitizeKeySegment(planId, 32)}:`;
}

function buildAckKey(planId: string, issueKey: string): string {
  return `${buildAckPrefix(planId)}${sanitizeKeySegment(normalizeIssueKey(issueKey), 32)}`;
}

export async function savePendingHandoff(plan: ExecutedHandoffPlan): Promise<void> {
  const key = buildPlanKey(plan);
  await kvs.transact().set(key, plan).set(buildPlanIdIndexKey(plan.id), key).execute();
}

export async function discardPendingHandoff(plan: ExecutedHandoffPlan): Promise<void> {
  await kvs.transact().delete(buildPlanKey(plan)).delete(buildPlanIdIndexKey(plan.id)).execute();
}

function executionTicketKey(planId: string, issueKey: string): string {
  return `baton:execution:${planId}:${issueKey}`;
}

export function getExecutionTicket(planId: string, issueKey: string) {
  return kvs.get<PendingHandoffTicket>(executionTicketKey(planId, issueKey));
}

export function saveExecutionTicket(planId: string, ticket: PendingHandoffTicket) {
  return kvs.set(executionTicketKey(planId, ticket.issueKey), ticket);
}

export async function clearExecutionTickets(planId: string, tickets: PendingHandoffTicket[]) {
  await mapWithConcurrency(tickets, 6, (ticket) => kvs.delete(executionTicketKey(planId, ticket.issueKey)));
}

export async function withHandoffLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const lock = `baton:lock:${key}`;
  // Longer than the function limit, so a second invocation cannot take over a running write.
  try {
    await kvs.set(lock, true, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 60, unit: 'SECONDS' } });
  } catch (cause) {
    throw new Error('Could not acquire the handoff lock. If an update is already running, try again in a minute.', { cause });
  }
  try {
    return await operation();
  } finally {
    await kvs.delete(lock).catch(() => undefined);
  }
}

export function saveRovoHandoffDraft(id: string, accountId: string, draft: RovoHandoffDraft) {
  return kvs.set(`baton:rovo-draft:${id}`, { accountId, draft }, {
    ttl: { value: 1, unit: 'HOURS' },
  });
}

export async function readRovoHandoffDraft(id: string, accountId: string): Promise<RovoHandoffDraft | undefined> {
  if (!/^[\da-f-]{36}$/i.test(id)) return undefined;
  const entry = await kvs.get<{ accountId: string; draft: RovoHandoffDraft }>(`baton:rovo-draft:${id}`);
  return entry?.accountId === accountId ? entry.draft : undefined;
}

export interface HandoffPlanPage {
  plans: ExecutedHandoffPlan[];
  nextCursor?: string;
}

/**
 * Reads all per-ticket acknowledgments stored under `baton:ack:<planId>:*` and merges
 * with any inline `plan.acknowledgments` written before per-ticket ack keys were introduced.
 */
export async function listAcknowledgmentsForPlan(
  planId: string,
  inlineAcks?: Record<string, HandoffAcknowledgment>
): Promise<Record<string, HandoffAcknowledgment>> {
  const merged: Record<string, HandoffAcknowledgment> = {};
  for (const [key, ack] of Object.entries(inlineAcks ?? {})) {
    const normalized = normalizeIssueKey(ack?.issueKey || key);
    if (normalized && ack) {
      merged[normalized] = { ...ack, issueKey: normalized };
    }
  }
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
          const normalized = normalizeIssueKey(ack.issueKey);
          merged[normalized] = { ...ack, issueKey: normalized };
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
  if (plan.pendingExecution) return plan;
  const [acknowledgments, entityId] = await Promise.all([
    listAcknowledgmentsForPlan(plan.id, plan.acknowledgments),
    kvs.get<string>(`baton:twg-ingested:${plan.id}`).catch(() => undefined),
  ]);
  return {
    ...plan,
    ...(entityId ? { twgIngested: true, twgEntityId: entityId } : {}),
    ...(Object.keys(acknowledgments).length ? { acknowledgments } : {}),
  };
}

/**
 * Hydrates per-ticket acknowledgments only for non-rolled-back plans so rolled-back
 * or filtered-out history entries do not trigger unnecessary KVS queries.
 */
export async function hydratePlans(
  plans: ExecutedHandoffPlan[],
  options?: { includeRolledBack?: boolean }
): Promise<ExecutedHandoffPlan[]> {
  return mapWithConcurrency(plans, 6, (plan) =>
    plan.rolledBackAt && !options?.includeRolledBack ? Promise.resolve(plan) : hydratePlan(plan)
  );
}

/**
 * Writes a single ticket's acknowledgment to its own KVS key so concurrent sign-offs
 * by different backup owners never overwrite one another.
 */
export async function saveTicketAcknowledgment(
  planId: string,
  acknowledgment: HandoffAcknowledgment
): Promise<void> {
  const normalizedKey = normalizeIssueKey(acknowledgment.issueKey);
  await kvs.set(buildAckKey(planId, normalizedKey), {
    ...acknowledgment,
    issueKey: normalizedKey,
  });
}

/**
 * Reads a single raw page of handoff plans from KVS (newest first) without eagerly
 * hydrating per-ticket acknowledgments. Callers can paginate via `nextCursor` to scan
 * across hidden-project plans in multi-team tenants.
 */
export async function queryHandoffPlans(options?: {
  limit?: number;
  cursor?: string;
  requireStorage?: boolean;
}): Promise<HandoffPlanPage> {
  const pageSize = clampLimit(options?.limit, 50, 1, 50);
  const plansById = new Map<string, ExecutedHandoffPlan>();
  let nextCursor: string | undefined;

  try {
    let query = kvs
      .query()
      .where('key', WhereConditions.beginsWith(PLAN_KEY_PREFIX))
      .limit(pageSize);
    if (options?.cursor) {
      query = query.cursor(options.cursor);
    }
    const queryResult = await query.getMany();

    for (const entry of queryResult.results ?? []) {
      const plan = entry.value as ExecutedHandoffPlan | undefined;
      if (plan?.id) {
        plansById.set(plan.id, plan);
      }
    }
    nextCursor = queryResult.nextCursor || undefined;
  } catch (err) {
    if (options?.requireStorage) throw err;
    console.warn('Baton: unable to query per-plan handoff history from KVS', err);
  }

  // Backwards-compatible read of legacy single-key plans when reaching the end of per-plan keys
  if (!nextCursor) {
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

  const sorted = Array.from(plansById.values()).sort(
    (a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime()
  );

  return { plans: sorted, nextCursor };
}

/**
 * Stores each Handoff Plan under its own KVS key, plus O(1) lookup pointers by plan ID,
 * outgoing user, and active issue key so lookups scale past 50 plans without scanning history.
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

  // Maintain O(1) active-handoff pointers per reassigned issue (clearing reclaimed or rolled-back keys)
  const isActive = !plan.rolledBackAt && !plan.reclaimedAt;
  const inactiveKeySet = new Set([
    ...(plan.reclaimedIssueKeys ?? []).map(normalizeIssueKey),
    ...(plan.rolledBackIssueKeys ?? []).map(normalizeIssueKey),
  ]);
  const reassignedKeys = plan.tickets.filter((t) => t.reassigned).map((t) => t.issueKey);
  if (reassignedKeys.length > 0) {
    await mapWithConcurrency(reassignedKeys, 6, async (issueKey) => {
      try {
        const normalizedKey = normalizeIssueKey(issueKey);
        const ptrKey = buildActiveIssueKey(normalizedKey);
        if (isActive && !inactiveKeySet.has(normalizedKey)) {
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

  // Maintain O(1) active-handoff pointer for the outgoing user
  if (plan.outgoingAccountId?.trim()) {
    try {
      const userPtrKey = buildUserActiveKey(plan.outgoingAccountId.trim());
      if (isActive) {
        await kvs.set(userPtrKey, plan.id);
      } else {
        const currentPtr = (await kvs.get(userPtrKey)) as string | undefined;
        if (currentPtr === plan.id) {
          await kvs.delete(userPtrKey);
        }
      }
    } catch {
      // Non-fatal index maintenance error
    }
  }
}

/**
 * Clears the O(1) active-handoff pointer for a Jira issue (e.g. when a standalone
 * single-ticket handoff supersedes a prior batch plan).
 */
export async function clearActiveIssuePointer(issueKey: string): Promise<void> {
  const normalizedKey = normalizeIssueKey(issueKey ?? '');
  if (!normalizedKey) return;
  await kvs.delete(buildActiveIssueKey(normalizedKey));
}

/**
 * Reads a raw plan record from KVS by ID without hydrating per-ticket acknowledgments.
 */
export async function getRawHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  if (!id?.trim()) return undefined;

  // 1. O(1) direct index lookup (works regardless of total plan count)
  try {
    const indexedKey = (await kvs.get(buildPlanIdIndexKey(id))) as string | undefined;
    if (indexedKey) {
      const plan = (await kvs.get(indexedKey)) as ExecutedHandoffPlan | undefined;
      if (plan?.id === id) {
        return plan;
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
          return plan;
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
    if (match) return match;
  } catch {
    // Ignore legacy fallback errors
  }

  return undefined;
}

// Separate from the plan so a background sync cannot overwrite lifecycle updates.
export async function markPlanTwgIngested(planId: string, twgEntityId: string): Promise<void> {
  await kvs.set(`baton:twg-ingested:${planId}`, twgEntityId);
}

export async function getHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  const raw = await getRawHandoffPlanById(id);
  return raw ? hydratePlan(raw) : undefined;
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
  const normalizedKey = normalizeIssueKey(issueKey ?? '');
  if (!normalizedKey) return undefined;

  try {
    const planId = (await kvs.get(buildActiveIssueKey(normalizedKey))) as string | undefined;
    if (!planId) return undefined;

    const plan = await getHandoffPlanById(planId);
    if (
      plan &&
      !plan.rolledBackAt &&
      !plan.reclaimedAt &&
      !(plan.reclaimedIssueKeys ?? []).some((k) => normalizeIssueKey(k) === normalizedKey) &&
      !(plan.rolledBackIssueKeys ?? []).some((k) => normalizeIssueKey(k) === normalizedKey) &&
      plan.tickets.some((t) => normalizeIssueKey(t.issueKey) === normalizedKey && t.reassigned)
    ) {
      return plan;
    }
  } catch (err) {
    console.warn(`Baton: unable to look up active handoff pointer for ${normalizedKey}`, err);
  }

  return undefined;
}

/**
 * Finds the most recent active (neither rolled back nor reclaimed) handoff plan
 * where the given user is the outgoing owner, in O(1) via `baton:user-active:<accountId>`.
 */
export async function findLatestActivePlanForUser(
  accountId: string
): Promise<ExecutedHandoffPlan | undefined> {
  const trimmed = accountId?.trim();
  if (!trimmed) return undefined;

  try {
    const planId = (await kvs.get(buildUserActiveKey(trimmed))) as string | undefined;
    if (!planId) return undefined;

    const plan = await getHandoffPlanById(planId);
    if (
      plan &&
      plan.outgoingAccountId === trimmed &&
      !plan.rolledBackAt &&
      !plan.reclaimedAt
    ) {
      return plan;
    }
  } catch (err) {
    console.warn(`Baton: unable to look up active handoff pointer for user ${trimmed}`, err);
  }

  return undefined;
}
