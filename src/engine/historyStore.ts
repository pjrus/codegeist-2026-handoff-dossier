import { isActiveHandoff } from './scoring';
import { randomUUID } from 'node:crypto';
import { Filter, FilterConditions, kvs, WhereConditions } from '@forge/kvs';
import { clampLimit, mapWithConcurrency, normalizeIssueKey } from './queryUtils';
import { ExecutedHandoffPlan, HandoffAcknowledgment, PendingHandoffTicket, RovoHandoffDraft } from './types';

const PLAN_KEY_PREFIX = 'baton:plan:';
const PLAN_ID_INDEX_PREFIX = 'baton:plan-id:';
const ACTIVE_ISSUE_PREFIX = 'baton:active-issue:';
const USER_ACTIVE_PREFIX = 'baton:user-active:';
const ACK_KEY_PREFIX = 'baton:ack:';
const LEGACY_HISTORY_KEY = 'baton:handoff-history:v1';
export const TWG_CONNECTIONS_KEY = 'baton:twg:connections:v2';
export const TWG_CHANGE_PREFIX = 'baton:twg-change:';

function twgChangeKey() {
  return `${TWG_CHANGE_PREFIX}${Date.now()}:${randomUUID()}`;
}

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

type OwnerIndex = { id: string; sortKey: string }[];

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

export function saveExecutionTicket(planId: string, ticket: PendingHandoffTicket, claimIssue = false) {
  if (claimIssue) {
    const write = kvs.transact()
      .set(executionTicketKey(planId, ticket.issueKey), ticket)
      .set(buildActiveIssueKey(ticket.issueKey), planId);
    if (ticket.issueId) write.set(buildActiveIssueKey(ticket.issueId), planId);
    return write.execute();
  }
  return kvs.set(executionTicketKey(planId, ticket.issueKey), ticket);
}

export async function clearExecutionTickets(planId: string, tickets: PendingHandoffTicket[]) {
  await mapWithConcurrency(tickets, 6, (ticket) => kvs.delete(executionTicketKey(planId, ticket.issueKey)));
}

export async function withHandoffLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const entityName = 'handoff-lock';
  const lock = `baton:lock:${key}`;
  const owner = randomUUID();
  const now = Date.now();
  const value = { owner, expiresAt: now + 60_000 };
  try {
    await kvs.entity(entityName).set(lock, value, { keyPolicy: 'FAIL_IF_EXISTS' }).catch(() =>
      kvs.transact().set(lock, value, {
        entityName,
        conditions: new Filter<typeof value>().and('expiresAt', FilterConditions.lessThanEqualTo(now)),
      }).execute()
    );
  } catch (cause) {
    throw new Error('Could not acquire the handoff lock. If an update is already running, try again in a minute.', { cause });
  }
  try {
    return await operation();
  } finally {
    await kvs.transact().delete(lock, {
      entityName,
      conditions: new Filter<typeof value>().and('owner', FilterConditions.equalTo(owner)),
    }).execute().catch(() => undefined);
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

interface DossierDraft {
  accountId: string;
  projectKey?: string;
}

export async function saveDossierDraft(id: string, owner: string, draft: DossierDraft) {
  await kvs.set(`baton:dossier-draft:${id}`, { owner, draft }, {
    ttl: { value: 30, unit: 'DAYS' },
  });
}

export async function readDossierDraft(id: string, owner: string): Promise<DossierDraft | undefined> {
  if (!/^[\da-f-]{36}$/i.test(id)) return undefined;
  const entry = await kvs.get<{ owner: string; draft: DossierDraft }>(`baton:dossier-draft:${id}`);
  return entry?.owner === owner ? entry.draft : undefined;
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
  } catch {
    console.warn('Baton: unable to read per-ticket acknowledgments');
  }
  return merged;
}

async function readVersionedAcknowledgments(plan: ExecutedHandoffPlan) {
  const acknowledgments = { ...plan.acknowledgments };
  const keys = [...new Set(plan.tickets.filter((ticket) => ticket.reassigned)
    .map((ticket) => buildAckKey(plan.id, ticket.issueKey)))];
  for (let index = 0; index < keys.length; index += 25) {
    const batch = keys.slice(index, index + 25).map((key) => ({ key }));
    const { successfulKeys, failedKeys } = await kvs.batchGet<HandoffAcknowledgment>(batch);
    const retried = await mapWithConcurrency(failedKeys, 6, ({ key }) => kvs.get<HandoffAcknowledgment>(key));
    for (const acknowledgment of [...successfulKeys.map(({ value }) => value), ...retried]) {
      if (acknowledgment?.issueKey) acknowledgments[normalizeIssueKey(acknowledgment.issueKey)] = acknowledgment;
    }
  }
  return acknowledgments;
}

async function registeredConnections() {
  return kvs.get<string[]>(TWG_CONNECTIONS_KEY).catch(() => undefined);
}

async function hydratePlan(plan: ExecutedHandoffPlan, skipAcks = false, connections = registeredConnections()): Promise<ExecutedHandoffPlan> {
  if (plan.pendingExecution) return plan;
  const [acknowledgments, receipt, registered] = await Promise.all([
    skipAcks ? {} : plan.twgRevision
      ? readVersionedAcknowledgments(plan)
      : listAcknowledgmentsForPlan(plan.id, plan.acknowledgments),
    kvs.get<StoredGraphReceipt>(`baton:twg-ingested:${plan.id}`).catch(() => undefined),
    connections,
  ]);
  const receipts = graphReceipts(plan.id, receipt);
  const accepted = registered?.map(id => receipts?.find(item => item.connectionId === id &&
    item.revision === (plan.twgRevision ?? 0)));
  const current = Boolean(accepted?.length && accepted.every(Boolean));
  return {
    ...plan,
    twgIngested: current,
    twgEntityId: current ? accepted?.[0]?.entityId : undefined,
    twgSyncStatus: current || registered?.length === 0 ? undefined :
      registered && plan.reassignedCount > 0 && (!receipt || receipts.length) ? 'pending' :
      receipt || plan.twgIngested ? 'unverified' : undefined,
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
  const connections = registeredConnections();
  return mapWithConcurrency(plans, 6, (plan) =>
    hydratePlan(plan, Boolean(plan.rolledBackAt && !options?.includeRolledBack), connections)
  );
}

function nextGraphRevision(plan: ExecutedHandoffPlan): number {
  return Math.max(Date.now() * 1000 + 200, (plan.twgRevision ?? 0) + 1);
}

/**
 * Writes a single ticket's acknowledgment to its own KVS key so concurrent sign-offs
 * by different backup owners never overwrite one another.
 */
export async function saveTicketAcknowledgment(
  planId: string,
  acknowledgment: HandoffAcknowledgment
): Promise<number | undefined> {
  const plan = await getRawHandoffPlanById(planId);
  const normalizedKey = normalizeIssueKey(acknowledgment.issueKey);
  const transaction = kvs.transact()
    .set(buildAckKey(planId, normalizedKey), { ...acknowledgment, issueKey: normalizedKey })
    .set(twgChangeKey(), planId, undefined, { ttl: { value: 30, unit: 'DAYS' } });
  const twgRevision = plan && nextGraphRevision(plan);
  if (plan) {
    const key = buildPlanKey(plan);
    transaction.set(key, { ...plan, twgRevision }).set(buildPlanIdIndexKey(plan.id), key);
  }
  await transaction.execute();
  return twgRevision;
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
  repairIndexes?: boolean;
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

    if (options?.repairIndexes) {
      await mapWithConcurrency(queryResult.results, 6, async ({ key, value }) => {
        const plan = value as ExecutedHandoffPlan;
        if (!plan?.id || plan.pendingExecution) return;
        const index = buildPlanIdIndexKey(plan.id);
        if (await kvs.get(index)) return;
        try {
          await kvs.set(index, key, { keyPolicy: 'FAIL_IF_EXISTS' });
        } catch (error) {
          if (!await kvs.get(index)) throw error;
        }
      });
    }
    for (const entry of queryResult.results ?? []) {
      const plan = entry.value as ExecutedHandoffPlan | undefined;
      if (plan?.id) {
        plansById.set(plan.id, plan);
      }
    }
    nextCursor = queryResult.nextCursor || undefined;
  } catch (err) {
    if (options?.requireStorage) throw err;
    console.warn('Baton: unable to query per-plan handoff history from KVS');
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
    } catch (err) {
      if (options?.requireStorage) throw err;
      console.warn('Baton: unable to read legacy handoff history from KVS');
    }
  }

  const sorted = Array.from(plansById.values()).sort(
    (a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime()
  );

  return { plans: sorted, nextCursor };
}

/**
 * Stores each Handoff Plan and its direct plan-id and outgoing-owner indexes.
 * Issue ownership is recorded with the Jira write's execution receipt.
 */
export async function saveHandoffPlan(plan: ExecutedHandoffPlan): Promise<void> {
  const planKey = buildPlanKey(plan);
  const write = async (userPtrKey?: string) => {
    const current = await getRawHandoffPlanById(plan.id);
    const twgRevision = nextGraphRevision({ ...plan, twgRevision: current?.twgRevision ?? plan.twgRevision });
    const transaction = kvs.transact()
      .set(planKey, { ...plan, twgRevision })
      .set(buildPlanIdIndexKey(plan.id), planKey);
    if (plan.reassignedCount > 0) {
      transaction.set(twgChangeKey(), plan.id, undefined, { ttl: { value: 30, unit: 'DAYS' } });
    }
    if (userPtrKey) {
      const stored = await kvs.get<string | OwnerIndex>(userPtrKey);
      const entries = Array.isArray(stored) ? stored.filter(entry => entry.id !== plan.id) : [];
      if (typeof stored === 'string' && stored !== plan.id) {
        const legacy = await getRawHandoffPlanById(stored);
        if (!legacy) throw new Error('Could not verify the previous handoff. Resume from History.');
        if (isActiveHandoff(legacy)) entries.push({ id: legacy.id, sortKey: buildPlanKey(legacy) });
      }
      if (isActiveHandoff(plan)) entries.push({ id: plan.id, sortKey: planKey });
      entries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
      transaction.set(userPtrKey, entries);
    }
    await transaction.execute();
    plan.twgRevision = twgRevision;
  };
  const accountId = plan.outgoingAccountId?.trim();
  if (!accountId) return write();
  const key = buildUserActiveKey(accountId);
  await withHandoffLock(key, () => write(key));
}

// Called under the issue lock. A receipt lets a retry finish the plan if its
// final save failed after Jira and the active pointer were restored.
export function wasNestedHandoffRestored(planId: string, key: string) {
  return kvs.get<boolean>(`baton:restored:${planId}:${normalizeIssueKey(key)}`);
}

export async function restorePreviousIssuePlan(planId: string, key: string, previousId: string, assignee: string | null, issueId?: string) {
  const previous = await indexedPlan(previousId);
  if (!previous) throw new Error('Unable to verify the previous handoff. Retry restoration.');
  const original = previous.tickets.find(t => issueId && t.issueId ? t.issueId === issueId : normalizeIssueKey(t.issueKey) === normalizeIssueKey(key));
  if (!original) return;
  const issueKey = normalizeIssueKey(original.issueKey);
  // The previous owner may still have other tickets waiting for batch resume.
  const ticket = previous.pendingExecution
    ? await getExecutionTicket(previousId, issueKey)
    : original;
  if (!ticket?.reassigned || ticket.newAssigneeAccountId !== assignee || previous.rolledBackAt || previous.reclaimedAt ||
      [...(previous.reclaimedIssueKeys ?? []), ...(previous.rolledBackIssueKeys ?? [])]
        .some(k => normalizeIssueKey(k) === issueKey)) return;
  const write = kvs.transact()
    .set(buildActiveIssueKey(issueKey), previousId)
    .set(`baton:restored:${planId}:${normalizeIssueKey(key)}`, true);
  if (issueId) write.set(buildActiveIssueKey(issueId), previousId);
  await write.execute();
}

export async function getActiveIssuePlanId(issueKey: string, issueId?: string) {
  if (issueId) {
    const current = await kvs.get<string>(buildActiveIssueKey(issueId));
    if (current) return current;
  }
  return kvs.get<string>(buildActiveIssueKey(issueKey));
}

async function indexedPlan(id: string) {
  const key = await kvs.get<string>(buildPlanIdIndexKey(id));
  const plan = key ? await kvs.get<ExecutedHandoffPlan>(key) : undefined;
  return plan?.id === id ? plan : undefined;
}

// Backfill repairs old per-plan indexes. A queue batch must never scan history
// per missing ID or consume a missing-record retry on a storage failure.
export async function readQueuedPlans(ids: string[]): Promise<ExecutedHandoffPlan[]> {
  if (!ids.length) return [];
  const records = await mapWithConcurrency(ids, 6, indexedPlan);
  if (records.includes(undefined)) {
    const legacy = await kvs.get<ExecutedHandoffPlan[]>(LEGACY_HISTORY_KEY);
    const byId = new Map(legacy?.map(plan => [plan.id, plan]));
    ids.forEach((id, index) => { records[index] ??= byId.get(id); });
  }
  return hydratePlans(records.filter((plan): plan is ExecutedHandoffPlan => Boolean(plan)), {
    includeRolledBack: true,
  });
}

/**
 * Reads a raw plan record from KVS by ID without hydrating per-ticket acknowledgments.
 */
export async function getRawHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  if (!id?.trim()) return undefined;

  // 1. O(1) direct index lookup (works regardless of total plan count)
  try {
    const plan = await indexedPlan(id);
    if (plan) return plan;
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
  } catch {
    console.warn('Baton: paginated plan lookup failed');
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
interface AcceptedRevision {
  connectionId: string;
  revision: number;
  entityId: string;
}
type StoredGraphReceipt = { connections: AcceptedRevision[] } | Omit<AcceptedRevision, 'connectionId'> | string;

function graphReceipts(planId: string, receipt?: StoredGraphReceipt): AcceptedRevision[] {
  if (!receipt || typeof receipt === 'string') return [];
  if ('connections' in receipt) return receipt.connections;
  // Before per-connection receipts, the entity ID embedded the accepting connection.
  const suffix = ':' + planId;
  if (!receipt.entityId.startsWith('twg:') || !receipt.entityId.endsWith(suffix)) return [];
  return [{ ...receipt, connectionId: receipt.entityId.slice(4, -suffix.length) }];
}

export async function markPlanTwgIngested(planId: string, entityId: string, revision: number, connectionId: string): Promise<void> {
  const key = `baton:twg-ingested:${planId}`;
  await withHandoffLock(key, async () => {
    const previous = await kvs.get<StoredGraphReceipt>(key);
    const entries = graphReceipts(planId, previous);
    if (entries.some(item => item.connectionId === connectionId && item.revision > revision)) return;
    await kvs.set(key, { connections: [
      ...entries.filter(item => item.connectionId !== connectionId),
      { connectionId, revision, entityId },
    ] });
  });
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
  issueKey: string, issueId?: string
): Promise<ExecutedHandoffPlan | undefined> {
  const normalizedKey = normalizeIssueKey(issueKey ?? '');
  if (!normalizedKey) return undefined;

  try {
    const planId = await getActiveIssuePlanId(normalizedKey, issueId);
    if (!planId) return undefined;

    const plan = await getHandoffPlanById(planId);
    const ticket = plan?.tickets.find(t => issueId && t.issueId ? t.issueId === issueId : normalizeIssueKey(t.issueKey) === normalizedKey);
    if (plan && ticket?.reassigned && !plan.rolledBackAt && !plan.reclaimedAt &&
        ![...(plan.reclaimedIssueKeys ?? []), ...(plan.rolledBackIssueKeys ?? [])]
          .some(k => normalizeIssueKey(k) === normalizeIssueKey(ticket.issueKey))) {
      return plan;
    }
  } catch {
    console.warn('Baton: unable to look up active issue handoff pointer');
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
    const index = await kvs.get<string | OwnerIndex>(buildUserActiveKey(trimmed));
    const planId = typeof index === 'string' ? index : index?.[0]?.id;
    if (!planId) return undefined;

    const plan = await getHandoffPlanById(planId);
    if (
      plan &&
      plan.outgoingAccountId === trimmed &&
      isActiveHandoff(plan)
    ) {
      return plan;
    }
  } catch {
    console.warn('Baton: unable to look up active user handoff pointer');
  }

  return undefined;
}

/**
 * Looks up active handoff plans for a list of teammates in batches via the O(1)
 * `baton:user-active:<accountId>` index so active-leave detection does not scan
 * recent history or miss teammates out for more than 25 plans.
 */
export async function findActivePlansForUsers(
  accountIds: string[]
): Promise<ExecutedHandoffPlan[]> {
  const uniqueIds = Array.from(new Set(accountIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const planIdByAccount = new Map<string, string>();
  const keyToAccount = new Map(uniqueIds.map((id) => [buildUserActiveKey(id), id]));
  const keys = Array.from(keyToAccount.keys());

  for (let index = 0; index < keys.length; index += 25) {
    const batch = keys.slice(index, index + 25).map((key) => ({ key }));
    const { successfulKeys, failedKeys } = await kvs.batchGet<string | OwnerIndex>(batch);
    const retried = await mapWithConcurrency(failedKeys, 6, async ({ key }) => ({
      key,
      value: await kvs.get<string | OwnerIndex>(key),
    }));
    for (const entry of [...successfulKeys, ...retried]) {
      const accountId = keyToAccount.get(entry.key);
      const value = entry.value;
      const planId = typeof value === 'string' ? value : value?.[0]?.id;
      if (accountId && planId) {
        planIdByAccount.set(accountId, planId);
      }
    }
  }

  if (planIdByAccount.size === 0) return [];

  const results = await mapWithConcurrency(
    Array.from(planIdByAccount.entries()),
    6,
    async ([accountId, planId]) => {
      const plan = await getRawHandoffPlanById(planId);
      return plan && plan.outgoingAccountId === accountId && isActiveHandoff(plan)
        ? plan
        : undefined;
    }
  );
  return results.filter((plan): plan is ExecutedHandoffPlan => Boolean(plan));
}
