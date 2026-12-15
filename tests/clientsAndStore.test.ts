import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan, HandoffAcknowledgment } from '../src/engine/types';

// In-memory KVS double supporting get/set/delete/query(beginsWith + limit + cursor)
const kvsStore = vi.hoisted(() => new Map<string, unknown>());

interface MockCondition {
  field: string;
  comparison: { kind: 'eq' | 'lte'; value: string | number };
}

function checkCondition(entry: unknown, condition?: MockCondition) {
  if (!condition) return;
  const actual = (entry as Record<string, unknown> | undefined)?.[condition.field];
  const { kind, value } = condition.comparison;
  if (kind === 'eq' ? actual !== value : typeof actual !== 'number' || actual > Number(value)) {
    throw new Error('Transaction condition failed');
  }
}

const mockKvs = vi.hoisted(() => ({
  get: vi.fn(async (key: string) => kvsStore.get(key)),
  batchGet: vi.fn(async (items: Array<{ key: string }>) => ({
    successfulKeys: items.filter(({ key }) => kvsStore.has(key))
      .map(({ key }) => ({ key, value: kvsStore.get(key) })),
    failedKeys: [],
  })),
  set: vi.fn(async (key: string, value: unknown) => {
    kvsStore.set(key, value);
  }),
  delete: vi.fn(async (key: string) => {
    kvsStore.delete(key);
  }),
  entity: (name: string) => ({
    set: async (key: string, value: unknown) => {
      const storageKey = `${name}:${key}`;
      if (kvsStore.has(storageKey)) throw new Error('Key exists');
      kvsStore.set(storageKey, value);
    },
  }),
  transact: vi.fn(() => {
    const operations: Array<() => void> = [];
    const builder = {
      set: (key: string, value: unknown, entity?: { entityName: string; conditions: MockCondition }) => {
        operations.push(() => {
          const storageKey = entity ? `${entity.entityName}:${key}` : key;
          checkCondition(kvsStore.get(storageKey), entity?.conditions);
          kvsStore.set(storageKey, value);
        });
        return builder;
      },
      delete: (key: string, entity?: { entityName: string; conditions: MockCondition }) => {
        operations.push(() => {
          const storageKey = entity ? `${entity.entityName}:${key}` : key;
          checkCondition(kvsStore.get(storageKey), entity?.conditions);
          kvsStore.delete(storageKey);
        });
        return builder;
      },
      execute: async () => { operations.forEach((operation) => operation()); },
    };
    return builder;
  }),
  query: vi.fn(() => {
    let prefix = '';
    let maxLimit = 10;
    let startAfter = 0;
    const builder = {
      where: (_prop: string, cond: { value: string }) => {
        prefix = cond.value;
        return builder;
      },
      limit: (n: number) => {
        maxLimit = n;
        return builder;
      },
      cursor: (c: string) => {
        startAfter = Number(c);
        return builder;
      },
      getMany: async () => {
        const matching = Array.from(kvsStore.entries())
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        const slice = matching.slice(startAfter, startAfter + maxLimit);
        const nextIndex = startAfter + slice.length;
        return {
          results: slice.map(([key, value]) => ({ key, value })),
          nextCursor: nextIndex < matching.length ? String(nextIndex) : undefined,
        };
      },
    };
    return builder;
  }),
}));

const mockRequestJira = vi.hoisted(() => vi.fn());
const mockRequestConfluence = vi.hoisted(() => vi.fn());

vi.mock('@forge/kvs', () => ({
  kvs: mockKvs,
  Filter: class {
    and(field: string, comparison: MockCondition['comparison']) {
      return { field, comparison };
    }
  },
  FilterConditions: {
    equalTo: (value: string) => ({ kind: 'eq', value }),
    lessThanEqualTo: (value: number) => ({ kind: 'lte', value }),
  },
  WhereConditions: {
    beginsWith: (value: string) => ({ type: 'beginsWith', value }),
  },
}));

vi.mock('@forge/api', () => ({
  default: {
    asUser: () => ({
      requestJira: mockRequestJira,
      requestConfluence: mockRequestConfluence,
    }),
  },
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), ''),
}));

import {
  buildPlanKey,
  getActiveIssuePlanId,
  restorePreviousIssuePlan,
  wasNestedHandoffRestored,
  findLatestActivePlanForIssue,
  findLatestActivePlanForUser,
  findActivePlansForUsers,
  getHandoffPlanById,
  getRawHandoffPlanById,
  hydratePlans,
  markPlanTwgIngested,
  queryHandoffPlans,
  readQueuedPlans,
  saveHandoffPlan,
  saveExecutionTicket,
  withHandoffLock,
  saveTicketAcknowledgment,
} from '../src/engine/historyStore';
import {
  buildAdfDoc,
  canAdministerProject,
  countOpenWipByAssignee,
  createBackupDocReviewJiraTask,
  fetchIssuesByKeys,
  findOpenContinuityGapTask,
  findReviewByRequest,
  getProjectId,
  fetchOpenIssuesForUser,
  hasHandoffComment,
  fetchJiraCommentsSince,
  fetchLatestJiraComment,
  linkConfluencePageToJiraIssue,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
} from '../src/engine/jiraClient';
import {
  createConfluenceRunbookStub,
  fetchConfluencePageDetailsById,
  fetchConfluencePagesForUser,
  listConfluencePagesBySpaceKey,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from '../src/engine/confluenceClient';

function makePlan(id: string, executedAt: string, issueKey = 'REL-1'): ExecutedHandoffPlan {
  return {
    id,
    executedAt,
    executedByAccountId: 'acc-mgr',
    outgoingAccountId: 'acc-alex',
    outgoingDisplayName: 'Alex Rivera',
    projectKey: 'REL',
    totalTickets: 1,
    reassignedCount: 1,
    criticalOrHighRiskCount: 1,
    tribalKnowledgeGapCount: 0,
    twgIngested: false,
    tickets: [
      {
        issueKey,
        summary: 'Task',
        riskLevel: 'High',
        riskScore: 60,
        newAssigneeAccountId: 'acc-maya',
        newAssigneeDisplayName: 'Maya Chen',
        reassigned: true,
        commentPosted: true,
      },
    ],
  };
}

describe('historyStore — KVS indexing, pagination, and concurrent acks', () => {
  it('replaces an expired lock but leaves a live lock with its owner', async () => {
    const key = 'handoff-lock:baton:lock:plan:lease';
    kvsStore.set(key, { owner: 'timed-out-invocation', expiresAt: Date.now() - 1 });
    await expect(withHandoffLock('plan:lease', async () => {
      await expect(withHandoffLock('plan:lease', async () => undefined)).rejects.toThrow(/acquire/);
      return 'resumed';
    })).resolves.toBe('resumed');
    expect(kvsStore.has(key)).toBe(false);
  });
  beforeEach(() => {
    kvsStore.clear();
    vi.clearAllMocks();
  });

  it('follows the numeric issue pointer after a move and rejects a recycled key', async () => {
    const plan = makePlan('moved', '2026-12-01T00:00:00Z');
    plan.tickets[0].issueId = '101';
    await saveHandoffPlan(plan);
    await saveExecutionTicket(plan.id, { ...plan.tickets[0], brief: '' }, true);
    expect((await findLatestActivePlanForIssue('OPS-9', '101'))?.id).toBe(plan.id);
    expect(await findLatestActivePlanForIssue('REL-1', '999')).toBeUndefined();
    const next = { ...plan.tickets[0], issueKey: 'OPS-9', brief: '' };
    await saveExecutionTicket('next', next, true);
    await restorePreviousIssuePlan('next', 'OPS-9', plan.id, 'acc-maya', '101');
    expect(await getActiveIssuePlanId('OPS-9', '101')).toBe(plan.id);
    expect(await wasNestedHandoffRestored('next', 'OPS-9')).toBe(true);
  });

  it('returns a nested issue to its earlier active plan and records the restoration', async () => {
    const prior = makePlan('prior', '2026-12-01T00:00:00Z');
    await saveHandoffPlan(prior);
    await saveExecutionTicket('newer', { ...prior.tickets[0], brief: '', newAssigneeAccountId: 'sam' }, true);
    await restorePreviousIssuePlan('newer', 'REL-1', 'prior', 'acc-maya');
    expect((await findLatestActivePlanForIssue('REL-1'))?.id).toBe('prior');
    expect(await wasNestedHandoffRestored('newer', 'REL-1')).toBe(true);
    await saveHandoffPlan({ ...prior, reclaimedAt: '2026-12-03T00:00:00Z' });
    await saveExecutionTicket('third', { ...prior.tickets[0], brief: '' }, true);
    await restorePreviousIssuePlan('third', 'REL-1', 'prior', 'acc-maya');
    expect(await getActiveIssuePlanId('REL-1')).toBe('third');
  });

  it('keeps the newer Welcome Back plan when an older plan is edited', async () => {
    const older = makePlan('plan-older', '2026-12-01T10:00:00.000Z', 'REL-1');
    const newer = makePlan('plan-newer', '2026-12-02T10:00:00.000Z', 'REL-2');
    await saveHandoffPlan(older);
    await saveHandoffPlan(newer);
    await saveHandoffPlan({ ...older, reclaimedIssueKeys: ['REL-1'] });
    expect((await findLatestActivePlanForUser(older.outgoingAccountId))?.id).toBe(newer.id);
    await saveHandoffPlan({ ...newer, reclaimedAt: '2026-12-04T10:00:00Z' });
    mockKvs.query.mockClear();
    expect((await findLatestActivePlanForUser(older.outgoingAccountId))?.id).toBe(older.id);
    expect(mockKvs.query).not.toHaveBeenCalled();
  });

  it('keeps the last active handoff when a newer plan records only unverified assignments', async () => {
    const active = makePlan('plan-confirmed', '2026-12-01T10:00:00.000Z', 'REL-1');
    const unverified = makePlan('plan-unverified', '2026-12-02T10:00:00.000Z', 'REL-2');
    unverified.reassignedCount = 0;
    unverified.tickets[0] = { ...unverified.tickets[0], reassigned: false, assignmentUnverified: true };
    await saveHandoffPlan(active);
    await saveHandoffPlan(unverified);

    expect(await getRawHandoffPlanById(unverified.id)).toMatchObject({ reassignedCount: 0 });
    expect(await findLatestActivePlanForUser(active.outgoingAccountId)).toMatchObject({ id: active.id });
  });

  it('repairs direct lookup beyond 500 records during paginated backfill', async () => {
    const start = Date.parse('2026-12-01T10:00:00Z');
    for (let i = 0; i <= 500; i++) {
      const plan = makePlan(`old-${i}`, new Date(start - i * 1000).toISOString());
      kvsStore.set(buildPlanKey(plan), plan);
    }
    let cursor: string | undefined;
    do {
      const page = await queryHandoffPlans({ cursor, requireStorage: true, repairIndexes: true });
      cursor = page.nextCursor;
    } while (cursor);
    mockKvs.query.mockClear();
    expect((await getRawHandoffPlanById('old-500'))?.id).toBe('old-500');
    expect(mockKvs.query).not.toHaveBeenCalled();
  });

  it('checks the legacy array once and never scans history for a full page of missing IDs', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `missing-${i}`);
    expect(await readQueuedPlans(ids)).toEqual([]);
    expect(mockKvs.query).not.toHaveBeenCalled();
    expect(mockKvs.get.mock.calls.filter(([key]) => key === 'baton:handoff-history:v1')).toHaveLength(1);
  });

  it('propagates queue storage errors instead of reporting absent plans', async () => {
    mockKvs.get.mockRejectedValueOnce(new Error('Index unavailable'));
    await expect(readQueuedPlans(['gone'])).rejects.toThrow('Index unavailable');
    mockKvs.get.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Legacy unavailable'));
    await expect(readQueuedPlans(['gone'])).rejects.toThrow('Legacy unavailable');
    mockKvs.get.mockResolvedValueOnce('plan-key').mockRejectedValueOnce(new Error('Plan unavailable'));
    await expect(readQueuedPlans(['gone'])).rejects.toThrow('Plan unavailable');
  });

  it('fails a strict backfill read when legacy history is temporarily unavailable', async () => {
    mockKvs.get.mockRejectedValueOnce(new Error('Legacy history unavailable'));
    await expect(queryHandoffPlans({ requireStorage: true })).rejects.toThrow('Legacy history unavailable');
  });

  it('advances graph revisions across an acknowledgment and rollback in the same millisecond', async () => {
    const plan = makePlan('plan-revision', '2026-12-01T10:00:00.000Z', 'REL-1');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T11:00:00.000Z'));
    try {
      await saveHandoffPlan(plan);
      const acknowledged = await saveTicketAcknowledgment(plan.id, {
        issueKey: 'REL-1', acknowledgedAt: '2026-12-01T11:00:00.000Z',
        acknowledgedByAccountId: 'maya', acknowledgedByDisplayName: 'Maya',
      });
      const rolledBack = { ...plan, rolledBackAt: '2026-12-01T11:00:00.000Z' };
      await saveHandoffPlan(rolledBack);
      expect(acknowledged).toBeGreaterThan(plan.twgRevision!);
      expect(rolledBack.twgRevision).toBeGreaterThan(acknowledged!);
      expect((await getHandoffPlanById(plan.id))?.acknowledgments?.['REL-1']).toBeDefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('finds plans past the 50-plan boundary in O(1) via plan-id index and active-issue pointer', async () => {
    const oldest = makePlan('plan-old-1', '2026-01-01T00:00:00.000Z', 'REL-OLD');
    await saveHandoffPlan(oldest);

    for (let i = 0; i < 55; i++) {
      const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString();
      await saveHandoffPlan(makePlan(`plan-new-${i}`, ts, `REL-${i}`));
    }

    const foundById = await getHandoffPlanById('plan-old-1');
    expect(foundById?.id).toBe('plan-old-1');

    await saveExecutionTicket(oldest.id, { ...oldest.tickets[0], brief: '' }, true);
    const foundByIssue = await findLatestActivePlanForIssue('REL-OLD');
    expect(foundByIssue?.id).toBe('plan-old-1');

    // Removing active status clears active-issue pointer cleanly
    await saveHandoffPlan({ ...oldest, rolledBackAt: '2026-06-02T00:00:00.000Z' });
    const afterRollback = await findLatestActivePlanForIssue('REL-OLD');
    expect(afterRollback).toBeUndefined();
  });

  it('findLatestActivePlanForIssue returns undefined in O(1) without scanning KVS history on pointer miss', async () => {
    await saveHandoffPlan(makePlan('plan-1', '2026-12-01T00:00:00.000Z', 'REL-1'));
    mockKvs.query.mockClear();

    const missing = await findLatestActivePlanForIssue('REL-NEVER-HANDED-OFF');
    expect(missing).toBeUndefined();
    expect(mockKvs.query).not.toHaveBeenCalled();
  });

  it('stores per-ticket acknowledgments separately so concurrent sign-offs never overwrite each other', async () => {
    const plan = makePlan('plan-concurrent', '2026-12-10T10:00:00.000Z', 'REL-1');
    plan.tickets.push({
      issueKey: 'REL-2',
      summary: 'Task 2',
      riskLevel: 'Medium',
      riskScore: 30,
      newAssigneeAccountId: 'acc-sam',
      newAssigneeDisplayName: 'Sam Patel',
      reassigned: true,
      commentPosted: true,
    });
    await saveHandoffPlan(plan);

    const ack1: HandoffAcknowledgment = {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    };
    const ack2: HandoffAcknowledgment = {
      issueKey: 'REL-2',
      acknowledgedByAccountId: 'acc-sam',
      acknowledgedByDisplayName: 'Sam Patel',
      acknowledgedAt: '2026-12-10T11:00:01.000Z',
    };

    await Promise.all([
      saveTicketAcknowledgment(plan.id, ack1),
      saveTicketAcknowledgment(plan.id, ack2),
    ]);

    const loaded = await getHandoffPlanById(plan.id);
    expect(loaded?.acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(loaded?.acknowledgments?.['REL-2']?.acknowledgedByAccountId).toBe('acc-sam');

    const { plans } = await queryHandoffPlans({ limit: 5 });
    const listed = await hydratePlans(plans);
    expect(Object.keys(listed[0].acknowledgments ?? {})).toHaveLength(2);

    const raw = await getRawHandoffPlanById(plan.id);
    expect(raw?.acknowledgments).toBeUndefined();
  });

  it('preserves a previous single-connection receipt when upgrading a second connection', async () => {
    const plan = makePlan('upgrade', '2026-12-10T10:00:00Z');
    await saveHandoffPlan(plan);
    kvsStore.set('baton:twg:connections:v2', ['A', 'B']);
    kvsStore.set('baton:twg-ingested:upgrade', { revision: plan.twgRevision, entityId: 'twg:A:upgrade' });
    expect((await getHandoffPlanById(plan.id))?.twgSyncStatus).toBe('pending');
    await markPlanTwgIngested(plan.id, 'twg:B:upgrade', plan.twgRevision!, 'B');
    expect((await getHandoffPlanById(plan.id))?.twgIngested).toBe(true);
  });

  it('requires every active connection to accept the same revision', async () => {
    const plan = makePlan('dual', '2026-12-10T10:00:00Z');
    await saveHandoffPlan(plan);
    kvsStore.set('baton:twg:connections:v2', ['A', 'B']);
    await markPlanTwgIngested(plan.id, 'a', plan.twgRevision!, 'A');
    expect(await getHandoffPlanById(plan.id)).toMatchObject({ twgIngested: false, twgSyncStatus: 'pending' });
    await markPlanTwgIngested(plan.id, 'b', plan.twgRevision!, 'B');
    expect((await getHandoffPlanById(plan.id))?.twgIngested).toBe(true);
    kvsStore.set('baton:twg:connections:v2', []);
    expect((await getHandoffPlanById(plan.id))?.twgIngested).toBe(false);
  });

  it('shows stale Graph receipts as pending until the current revision is accepted', async () => {
    kvsStore.set('baton:twg:connections:v2', ['conn-1']);
    const plan = makePlan('plan-sync', '2026-12-10T10:00:00.000Z');
    await saveHandoffPlan(plan);
    kvsStore.set(`baton:twg-ingested:${plan.id}`, 'legacy-entity');
    expect(await getHandoffPlanById(plan.id)).toMatchObject({ twgSyncStatus: 'unverified', twgIngested: false });
    const first = plan.twgRevision!;
    await markPlanTwgIngested(plan.id, 'first', first, 'conn-1');
    expect((await getHandoffPlanById(plan.id))?.twgIngested).toBe(true);
    const reclaimed = { ...plan, reclaimedAt: '2026-12-11T10:00:00.000Z' };
    await saveHandoffPlan(reclaimed);
    expect(await getHandoffPlanById(plan.id)).toMatchObject({ twgSyncStatus: 'pending', twgIngested: false });
    await markPlanTwgIngested(plan.id, 'current', reclaimed.twgRevision!, 'conn-1');
    await markPlanTwgIngested(plan.id, 'late', first, 'conn-1');
    expect(await getHandoffPlanById(plan.id)).toMatchObject({
      twgSyncStatus: undefined, twgIngested: true, twgEntityId: 'current',
    });
  });

  it('stores Graph sync metadata separately from the plan and its acknowledgments', async () => {
    kvsStore.set('baton:twg:connections:v2', ['conn-1']);
    const plan = makePlan('plan-backfill', '2026-12-10T10:00:00.000Z');
    await saveHandoffPlan(plan);
    await saveTicketAcknowledgment(plan.id, {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    });
    await saveHandoffPlan({ ...plan, rolledBackAt: '2026-12-10T12:00:00.000Z' });

    mockKvs.query.mockClear();
    const current = (kvsStore.get(buildPlanKey(plan)) as ExecutedHandoffPlan).twgRevision!;
    await markPlanTwgIngested(plan.id, 'twg:conn-1:plan-backfill', current, 'conn-1');
    // Must not run an ack query when marking TWG ingestion
    expect(mockKvs.query).not.toHaveBeenCalled();

    const rawStored = kvsStore.get(buildPlanKey(plan)) as ExecutedHandoffPlan | undefined;
    expect(rawStored?.twgIngested).toBe(false);
    expect(rawStored?.rolledBackAt).toBe('2026-12-10T12:00:00.000Z');
    expect(rawStored?.acknowledgments).toBeUndefined();

    // Hydrated read still merges the separate per-ticket ack
    const latest = await getHandoffPlanById(plan.id);
    expect(latest?.twgIngested).toBe(true);
    expect(latest?.acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(buildPlanKey(plan)).toContain('baton:plan:');
  });

  it('hides partially reclaimed tickets while keeping unreclaimed ones active', async () => {
    const plan: ExecutedHandoffPlan = {
      ...makePlan('plan-partial-reclaim', '2026-12-10T10:00:00.000Z'),
      totalTickets: 2,
      reassignedCount: 2,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket 1',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Ticket 2',
          riskLevel: 'High',
          riskScore: 55,
          newAssigneeAccountId: 'acc-sam',
          newAssigneeDisplayName: 'Sam Patel',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    await saveHandoffPlan(plan);
    for (const ticket of plan.tickets) await saveExecutionTicket(plan.id, { ...ticket, brief: '' }, true);
    expect((await findLatestActivePlanForIssue('REL-1'))?.id).toBe(plan.id);
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);

    await saveHandoffPlan({ ...plan, reclaimedIssueKeys: ['REL-1'] });
    expect(await findLatestActivePlanForIssue('REL-1')).toBeUndefined();
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);
  });

  it('keeps the newest issue ownership when an older plan saves again', async () => {
    const plan: ExecutedHandoffPlan = {
      ...makePlan('plan-partial-rb', '2026-12-10T10:00:00.000Z'),
      totalTickets: 2,
      reassignedCount: 2,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket 1',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Ticket 2',
          riskLevel: 'High',
          riskScore: 55,
          newAssigneeAccountId: 'acc-sam',
          newAssigneeDisplayName: 'Sam Patel',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    await saveHandoffPlan(plan);
    for (const ticket of plan.tickets) await saveExecutionTicket(plan.id, { ...ticket, brief: '' }, true);
    await saveHandoffPlan({ ...plan, rolledBackIssueKeys: ['REL-1'] });
    expect(await findLatestActivePlanForIssue('REL-1')).toBeUndefined();
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);

    const newer = makePlan('plan-new-rollback', '2026-12-11T10:00:00.000Z', 'REL-2');
    await saveExecutionTicket(newer.id, { ...newer.tickets[0], brief: '' }, true);
    await saveHandoffPlan(newer);
    await saveHandoffPlan({ ...plan, rolledBackIssueKeys: ['REL-1', 'REL-2'] });
    expect(await getActiveIssuePlanId('REL-2')).toBe(newer.id);
  });

  it('normalizes lowercase issue keys for active-issue lookup and per-ticket acknowledgments', async () => {
    const plan = makePlan('plan-case', '2026-12-10T10:00:00.000Z', 'REL-42');
    await saveHandoffPlan(plan);
    await saveExecutionTicket(plan.id, { ...plan.tickets[0], brief: '' }, true);

    const found = await findLatestActivePlanForIssue('  rel-42 ');
    expect(found?.id).toBe('plan-case');

    await saveTicketAcknowledgment(plan.id, {
      issueKey: 'rel-42',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    });

    const loaded = await getHandoffPlanById(plan.id);
    expect(loaded?.acknowledgments?.['REL-42']?.issueKey).toBe('REL-42');
    expect(loaded?.acknowledgments?.['REL-42']?.acknowledgedByAccountId).toBe('acc-maya');
  });

  it('maintains per-user active plan pointer across >50 other plans and clears on rollback or reclaim', async () => {
    const alexPlan: ExecutedHandoffPlan = {
      ...makePlan('plan-alex-active', '2026-01-01T00:00:00.000Z', 'REL-100'),
      outgoingAccountId: '712020:alex-uuid-1234',
    };
    await saveHandoffPlan(alexPlan);

    // 55 plans in other departments
    for (let i = 0; i < 55; i++) {
      const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString();
      await saveHandoffPlan({
        ...makePlan(`plan-other-${i}`, ts, `OPS-${i}`),
        outgoingAccountId: `acc-other-${i}`,
        projectKey: 'OPS',
      });
    }

    mockKvs.query.mockClear();
    const found = await findLatestActivePlanForUser('712020:alex-uuid-1234');
    expect(found?.id).toBe('plan-alex-active');

    // Reclaiming clears the user-active pointer
    await saveHandoffPlan({ ...alexPlan, reclaimedAt: '2026-06-05T00:00:00.000Z' });
    expect(await findLatestActivePlanForUser('712020:alex-uuid-1234')).toBeUndefined();
  });

  it('queryHandoffPlans paginates raw pages without ack queries and hydratePlans skips rolled-back plans', async () => {
    const activePlan = makePlan('plan-active', '2026-12-10T12:00:00.000Z', 'REL-1');
    const rolledBackPlan: ExecutedHandoffPlan = {
      ...makePlan('plan-rb', '2026-12-10T11:00:00.000Z', 'REL-2'),
      rolledBackAt: '2026-12-10T11:30:00.000Z',
    };
    await saveHandoffPlan(activePlan);
    await saveHandoffPlan(rolledBackPlan);
    await saveTicketAcknowledgment(activePlan.id, {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T12:05:00.000Z',
    });

    mockKvs.query.mockClear();
    const page1 = await queryHandoffPlans({ limit: 1 });
    expect(page1.plans).toHaveLength(1);
    expect(page1.plans[0].id).toBe('plan-active');
    expect(page1.plans[0].acknowledgments).toBeUndefined();
    expect(page1.nextCursor).toBeDefined();
    // Only 1 query call (plans page), zero ack hydration queries
    expect(mockKvs.query).toHaveBeenCalledTimes(1);

    const page2 = await queryHandoffPlans({ limit: 1, cursor: page1.nextCursor });
    expect(page2.plans).toHaveLength(1);
    expect(page2.plans[0].id).toBe('plan-rb');

    mockKvs.query.mockClear();
    const hydrated = await hydratePlans([...page1.plans, ...page2.plans]);
    expect(hydrated[0].acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(hydrated[1].acknowledgments).toBeUndefined();
    // Versioned plans use strictly consistent per-ticket reads.
    expect(mockKvs.query).not.toHaveBeenCalled();
  });
});

describe('jiraClient — pagination, retries, ADF, and batch fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('looks up moved issues by numeric ID alongside key-only legacy tickets', async () => {
    mockRequestJira.mockResolvedValueOnce({ ok: true, json: async () => ({ issues: [] }) });
    await fetchIssuesByKeys(['101', 'REL-2']);
    expect(JSON.parse(mockRequestJira.mock.calls[0][1].body).jql).toBe('id in (101) OR key in ("REL-2")');
  });

  it('persists only successful Jira assignment responses before the verification read', async () => {
    const onAccepted = vi.fn(async () => {});
    const guard = { expectedAssigneeAccountId: 'a', requireOpen: true, onAccepted };
    const current = { ok: true, json: async () => ({ fields: { assignee: { accountId: 'a' } } }) };
    mockRequestJira.mockResolvedValueOnce(current).mockRejectedValueOnce(new Error('lost response'));
    await expect(reassignJiraIssue('101', 'b', guard)).rejects.toThrow('lost response');
    expect(onAccepted).not.toHaveBeenCalled();
    mockRequestJira.mockResolvedValueOnce(current).mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('read failed'));
    await expect(reassignJiraIssue('101', 'b', guard)).rejects.toThrow(/confirm/);
    expect(onAccepted).toHaveBeenCalledOnce();
  });

  it('stops pagination before the deadline and never mistakes a partial read for an absent brief', async () => {
    const response = { ok: true, json: async () => ({ total: 2, comments: [{ created: '2026-12-01', body: 'update' }] }) };
    mockRequestJira.mockResolvedValueOnce(response).mockResolvedValueOnce(response);
    const budget = () => vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const result = await fetchJiraCommentsSince('REL-1', 0, budget());
    expect(result.partial).toBe(true);
    expect(result.comments).toHaveLength(1);
    await expect(hasHandoffComment('REL-1', 'plan', '2026-11-01', 'a', budget())).rejects.toThrow(/Paused/);
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
    mockRequestJira.mockResolvedValueOnce(response);
    expect((await fetchLatestJiraComment('REL-1'))?.excerpt).toBe('update');
    expect(mockRequestJira).toHaveBeenLastCalledWith('/rest/api/3/issue/REL-1/comment?orderBy=-created&maxResults=1');
  });

  it('builds ADF documents skipping blank lines', () => {
    const doc = buildAdfDoc(['Line 1', '   ', 'Line 2']) as {
      content: Array<{ content: Array<{ text: string }> }>;
    };
    expect(doc.content).toHaveLength(2);
    expect(doc.content[1].content[0].text).toBe('Line 2');
  });

  it('resolves a stable Jira project ID and rejects missing IDs', async () => {
    mockRequestJira.mockResolvedValueOnce({ ok: true, json: async () => ({ id: '1234' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    expect(await getProjectId('REL')).toBe('1234');
    expect(String(mockRequestJira.mock.calls[0][0])).toContain('/rest/api/3/project/REL');
    await expect(getProjectId('OTHER')).rejects.toThrow(/project ID/);
  });

  it('distinguishes hidden issues from a failed dashboard permission check', async () => {
    mockRequestJira.mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await fetchIssuesByKeys(['REL-1'], { strict: true })).toEqual([]);
    await expect(fetchIssuesByKeys(['REL-2'], { strict: true })).rejects.toThrow(/verify issue access/);
  });

  it('paginates countOpenWipByAssignee across nextPageToken pages', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            { fields: { assignee: { accountId: 'acc-maya' } } },
            { fields: { assignee: { accountId: 'acc-maya' } } },
          ],
          nextPageToken: 'page-2',
          isLast: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            { fields: { assignee: { accountId: 'acc-maya' } } },
            { fields: { assignee: { accountId: 'acc-sam' } } },
          ],
          isLast: true,
        }),
      });

    const wip = await countOpenWipByAssignee('REL');
    expect(wip).toEqual({ counts: { 'acc-maya': 3, 'acc-sam': 1 }, partial: false });
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
  });

  it('marks workload counts partial when Jira rate limits a later page', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [{ fields: { assignee: { accountId: 'acc-maya' } } }],
          nextPageToken: 'page-2',
        }),
      })
      .mockResolvedValueOnce({ ok: false, status: 429 });

    await expect(countOpenWipByAssignee('REL')).resolves.toEqual({
      counts: { 'acc-maya': 1 },
      partial: true,
    });
  });

  it('fetchOpenIssuesForUser reports truncated flag and retries HTTP 429 on remote links', async () => {
    mockRequestJira
      // 1. search/jql
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            {
              id: '1',
              key: 'REL-1',
              fields: {
                summary: 'Urgent',
                status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                priority: { name: 'High' },
                project: { key: 'REL' },
                updated: '2026-12-10T00:00:00Z',
                comment: { comments: [] },
                issuelinks: [],
                watches: { watchCount: 1 },
              },
            },
          ],
          nextPageToken: 'more-pages',
          isLast: false,
        }),
      })
      // 2. remotelink returns 429 first
      .mockResolvedValueOnce({ ok: false, status: 429 })
      // 3. remotelink succeeds on retry
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          {
            globalId: 'appId=other&pageId=888',
            object: { url: 'https://example.com/pages/888', title: 'External page' },
          },
          {
            globalId: 'appId=abc&pageId=777',
            object: { url: 'https://demo.atlassian.net/wiki/pages/777', title: 'Runbook' },
          },
        ],
      });

    const { issues, truncated } = await fetchOpenIssuesForUser('acc-alex', 'REL', undefined, [1]);
    const [, search] = mockRequestJira.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(search.body).reconcileIssues).toEqual([1]);
    expect(truncated).toBe(true);
    expect(issues).toHaveLength(1);
    expect(issues[0].remoteConfluencePageIds).toEqual(['777']);
    expect(issues[0].docsChecked).toBe(true);
  });

  it('listAssignableUsers queries up to 1000 users in one single-project request with query= and filters out bots/inactive accounts', async () => {
    const rawUsers = [
      ...Array.from({ length: 51 }, (_, idx) => ({
        accountId: `u-${idx}`,
        displayName: `User ${idx}`,
        accountType: 'atlassian',
        active: true,
      })),
      { accountId: 'u-bot', displayName: 'Automation for Jira', accountType: 'atlassian', active: true },
      { accountId: 'u-old', displayName: 'Former User', accountType: 'atlassian', active: false },
      { accountId: 'u-app', displayName: 'App Bot', accountType: 'app', active: true },
    ];
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => rawUsers,
    });

    const users = await listAssignableUsers('REL');
    expect(users).toHaveLength(51);
    expect(users[50].accountId).toBe('u-50');
    expect(mockRequestJira).toHaveBeenCalledTimes(1);
    expect(String(mockRequestJira.mock.calls[0][0])).toContain(
      '/rest/api/3/user/assignable/search?project=REL&query=&maxResults=1000&startAt=0'
    );
  });

  it('fetchIssuesByKeys batches multiple keys in 1 JQL call and skips remotelinks when disabled', async () => {
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        issues: [
          { id: '1', key: 'REL-1', fields: { summary: 'One', status: { name: 'Done', statusCategory: { key: 'done' } } } },
          { id: '2', key: 'REL-2', fields: { summary: 'Two', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
        ],
      }),
    });

    const issues = await fetchIssuesByKeys(['REL-1', 'REL-2'], { includeRemoteLinks: false });
    expect(issues.map((i) => i.key)).toEqual(['REL-1', 'REL-2']);
    expect(mockRequestJira).toHaveBeenCalledTimes(1);
  });

  it('follows Jira continuation tokens on short pages of selected issues', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issues: [{ key: 'REL-1', fields: {} }], nextPageToken: 'next' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issues: [{ key: 'REL-2', fields: {} }], isLast: true }),
      });

    const issues = await fetchIssuesByKeys(['REL-1', 'REL-2']);
    expect(issues.map((issue) => issue.key)).toEqual(['REL-1', 'REL-2']);
    const [, options] = mockRequestJira.mock.calls[1] as [string, { body: string }];
    expect(JSON.parse(options.body)).toMatchObject({ nextPageToken: 'next' });
  });

  it('fetchIssuesByKeys falls back per key when Jira returns HTTP 400 due to a deleted or hidden key', async () => {
    mockRequestJira
      // Batch JQL fails with 400 because REL-2 was deleted
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => "The value 'REL-2' does not exist for the field 'key'",
      })
      // Individual fetch for REL-1 succeeds
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: '1',
          key: 'REL-1',
          fields: { summary: 'Surviving issue', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
        }),
      })
      // Individual fetch for REL-2 returns 404
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
      });

    const issues = await fetchIssuesByKeys(['REL-1', 'REL-2'], {
      includeRemoteLinks: false,
      fields: ['summary', 'status'],
    });
    expect(issues.map((i) => i.key)).toEqual(['REL-1']);
    expect(issues[0].summary).toBe('Surviving issue');
    expect(mockRequestJira).toHaveBeenCalledTimes(3);
  });

  it('listAssignableUsers paginates /rest/api/3/users/search org-wide without multiProjectSearch intersection', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      accountId: `u-${i}`,
      displayName: `User ${i}`,
      accountType: 'atlassian',
      active: true,
    }));
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => page1,
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { accountId: 'u-100', displayName: 'Maya Chen', accountType: 'atlassian', active: true },
          { accountId: 'u-inactive', displayName: 'Old User', accountType: 'atlassian', active: false },
        ],
      });

    const orgUsers = await listAssignableUsers();
    expect(orgUsers).toHaveLength(101);
    expect(orgUsers[100].accountId).toBe('u-100');
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
    expect(String(mockRequestJira.mock.calls[0][0])).toBe(
      '/rest/api/3/users/search?maxResults=100&startAt=0'
    );
    expect(String(mockRequestJira.mock.calls[1][0])).toBe(
      '/rest/api/3/users/search?maxResults=100&startAt=100'
    );
  });

  it('reassignJiraIssue and postJiraComment send expected Jira REST payloads and surface HTTP errors', async () => {
    mockRequestJira
      .mockResolvedValueOnce({ ok: true, status: 204 })
      .mockResolvedValueOnce({ ok: false, status: 403, text: async () => 'Assign denied' })
      .mockResolvedValueOnce({ ok: true, status: 201 })
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'Invalid body' });

    await reassignJiraIssue('REL-12', 'acc-maya');
    expect(mockRequestJira).toHaveBeenNthCalledWith(
      1,
      '/rest/api/3/issue/REL-12/assignee',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ accountId: 'acc-maya' }),
      })
    );

    await expect(reassignJiraIssue('REL-12', 'acc-bad')).rejects.toThrow(
      /Failed to reassign REL-12 \(403\)/
    );

    await postJiraComment('REL-12', 'Line A\n\nLine B');
    const [commentPath, commentInit] = mockRequestJira.mock.calls[2] as [
      string,
      { method: string; body: string },
    ];
    expect(commentPath).toBe('/rest/api/3/issue/REL-12/comment');
    expect(commentInit.method).toBe('POST');
    const commentBody = JSON.parse(commentInit.body) as {
      body: { type: string; content: Array<{ content: Array<{ text: string }> }> };
    };
    expect(commentBody.body.type).toBe('doc');
    expect(commentBody.body.content.map((p) => p.content[0].text)).toEqual(['Line A', 'Line B']);

    await expect(postJiraComment('REL-12', 'Retry')).rejects.toThrow(
      /Failed to comment on REL-12 \(400\)/
    );
  });

  it('recovers only a matching handoff brief from the executor within the plan window', async () => {
    const brief = ['[Baton Work Handoff Brief]', 'Continuity context', '[Baton plan plan-1]'];
    const created = '2026-12-12T12:30:00Z';
    const original = { author: { accountId: 'acc-maya' }, created, body: buildAdfDoc(brief) };
    const quoted = { ...original, body: buildAdfDoc(['Referring to [Baton plan plan-1]']) };
    const otherAuthor = { ...original, author: { accountId: 'acc-alex' } };
    const earlier = { ...original, created: '2026-12-10T00:00:00Z' };
    const since = '2026-12-12T12:00:00Z';
    const mockPage = (comments: Array<typeof original>, total = comments.length) => ({
      ok: true,
      json: async () => ({ comments, total }),
    });

    mockRequestJira.mockResolvedValueOnce(mockPage([quoted, otherAuthor, earlier]));
    await expect(hasHandoffComment('REL-12', 'plan-1', since, 'acc-maya', () => true)).resolves.toBe(false);

    mockRequestJira
      .mockResolvedValueOnce(mockPage([quoted, otherAuthor], 3))
      .mockResolvedValueOnce(mockPage([original], 3));
    await expect(hasHandoffComment('REL-12', 'plan-1', since, 'acc-maya', () => true)).resolves.toBe(true);
    expect(mockRequestJira).toHaveBeenLastCalledWith(
      '/rest/api/3/issue/REL-12/comment?orderBy=-created&startAt=2&maxResults=50'
    );
  });

  it('skips the assignment write when a direct Jira edit changed the expected owner', async () => {
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ fields: { assignee: { accountId: 'acc-sam' } } }),
    });
    await expect(reassignJiraIssue('REL-12', 'acc-maya', {
      expectedAssigneeAccountId: 'acc-alex', requireOpen: true,
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('before the write') });
    expect(mockRequestJira).toHaveBeenCalledExactlyOnceWith('/rest/api/3/issue/REL-12?fields=assignee,status');
  });

  it('reports an assignment superseded during the write without issuing another PUT', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ fields: { assignee: { accountId: 'acc-alex' } } }),
      })
      .mockResolvedValueOnce({ ok: true, status: 204 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ fields: { assignee: { accountId: 'acc-sam' } } }),
      });
    await expect(reassignJiraIssue('REL-12', 'acc-maya', {
      expectedAssigneeAccountId: 'acc-alex', requireOpen: true,
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('during the assignment') });
    expect(mockRequestJira.mock.calls.map(([url]) => url)).toEqual([
      '/rest/api/3/issue/REL-12?fields=assignee,status',
      '/rest/api/3/issue/REL-12/assignee',
      '/rest/api/3/issue/REL-12?fields=assignee,status',
    ]);
  });

  it('createBackupDocReviewJiraTask links the Confluence page even when pageUrl is empty', async () => {
    mockRequestJira
      // 1. resolveProjectIssueTypeName
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issueTypes: [{ name: 'Task', subtask: false }] }),
      })
      // 2. POST /rest/api/3/issue
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ key: 'REL-500' }),
      })
      // 3. getSiteBaseUrl inside linkConfluencePageToJiraIssue
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
      })
      // 4. POST /rest/api/3/issue/REL-500/remotelink
      .mockResolvedValueOnce({ ok: true, text: async () => '' });

    const created = await createBackupDocReviewJiraTask({
      projectKey: 'REL',
      pageId: '12345',
      pageTitle: 'Solo Runbook',
      pageUrl: '',
      assigneeAccountId: 'acc-maya',
      outgoingDisplayName: 'Alex Rivera',
    });

    expect(created.key).toBe('REL-500');
    expect(mockRequestJira).toHaveBeenCalledTimes(4);
    expect(String(mockRequestJira.mock.calls[3][0])).toContain('/rest/api/3/issue/REL-500/remotelink');
    const linkBody = JSON.parse(String((mockRequestJira.mock.calls[3][1] as { body: string }).body));
    expect(linkBody.object.url).toBe('https://demo.atlassian.net/wiki/pages/12345');
  });
});

describe('confluenceClient — XHTML escaping, status reporting, and contributor extraction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reuses a dossier already published before the plan was saved', async () => {
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [{ id: '900', title: 'Baton Handoff Dossier — plan-1', _links: { webui: '/spaces/ENG/pages/900' } }],
        _links: { base: 'https://example.atlassian.net/wiki' },
      }),
    });
    await expect(publishConfluenceHandoffDossier({
      spaceId: '12', titleSuffix: 'plan-1', recoverExisting: true,
    })).resolves.toMatchObject({ id: '900', url: 'https://example.atlassian.net/wiki/spaces/ENG/pages/900' });
    expect(mockRequestConfluence).toHaveBeenCalledOnce();
    expect(mockRequestConfluence.mock.calls[0][0]).toContain('/wiki/api/v2/spaces/12/pages?title=');
  });

  it('publishes only a link to permission-checked context in the Confluence dossier', async () => {
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '900', _links: { webui: '/spaces/ENG/pages/900' } }),
    });
    const res = await publishConfluenceHandoffDossier({
      spaceId: 'space-1',
      titleSuffix: 'plan-1',
      studioUrl: 'https://demo.atlassian.net/jira/apps/app/env?x=1&y=2',
    });

    expect(res?.url).toBe('/wiki/spaces/ENG/pages/900');
    const [, init] = mockRequestConfluence.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toMatchObject({
      title: 'Baton Handoff Dossier — plan-1',
      body: { value: '<p>Review assignments, risk scores, and handoff notes in Baton using your Jira access.</p><p><a href="https://demo.atlassian.net/jira/apps/app/env?x=1&amp;y=2">Open Baton Handoff Studio</a></p>' },
    });
  });

  it('distinguishes truncated Confluence search, denied access and temporary failures', async () => {
    mockRequestConfluence.mockResolvedValueOnce({ ok: true, json: async () => ({ _links: { next: '/next' } }) })
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValueOnce({ ok: false, status: 503 });
    expect((await fetchConfluencePagesForUser('alex')).truncated).toBe(true);
    expect((await fetchConfluencePagesForUser('alex')).accessDenied).toBe(true);
    expect((await fetchConfluencePagesForUser('alex')).accessDenied).toBe(false);
  });

  it('deduplicates contributors and includes the latest editor across both page queries', async () => {
    const rawPage = {
      id: '555',
      title: 'Ops Runbook',
      space: { id: 'sp-1', key: 'OPS' },
      _links: { webui: '/spaces/OPS/pages/555' },
      version: { when: '2026-12-01T00:00:00Z', by: { accountId: 'acc-sam', displayName: 'Sam' } },
      history: {
        createdBy: { accountId: 'acc-alex', displayName: 'Alex' },
        contributors: {
          publishers: {
            users: [
              { accountId: 'acc-alex', displayName: 'Alex' },
              { accountId: 'acc-maya', displayName: 'Maya' },
            ],
          },
        },
      },
    };

    mockRequestConfluence
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _links: { base: 'https://demo.atlassian.net/wiki' }, results: [rawPage] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _links: { base: 'https://demo.atlassian.net/wiki' }, results: [rawPage] }),
      });

    const userPages = await fetchConfluencePagesForUser('acc-alex');
    expect(userPages.pages[0].contributorAccountIds).toEqual(['acc-alex', 'acc-maya', 'acc-sam']);

    const details = await fetchConfluencePageDetailsById('555');
    expect(details?.contributors).toHaveLength(3);
    expect(details?.contributors[0]).toEqual({
      accountId: 'acc-alex',
      displayName: 'Alex',
      isCreator: true,
    });
  });

  it('listJiraProjects paginates past the first 50 projects', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: String(i + 1),
      key: `P${i + 1}`,
      name: `Project ${i + 1}`,
    }));
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ values: page1, isLast: false, total: 52 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          values: [
            { id: '51', key: 'P51', name: 'Project 51' },
            { id: '52', key: 'P52', name: 'Project 52' },
          ],
          isLast: true,
          total: 52,
        }),
      });

    const projects = await listJiraProjects();
    expect(projects).toHaveLength(52);
    expect(projects[51].key).toBe('P52');
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
  });

  it('linkConfluencePageToJiraIssue rejects non-numeric pageId and normalizes off-site URLs', async () => {
    await expect(
      linkConfluencePageToJiraIssue({
        issueKey: 'REL-1',
        pageId: 'bad-id&evil=1',
        pageTitle: 'Runbook',
        pageUrl: 'https://evil.example/phish',
        siteBaseUrl: 'https://demo.atlassian.net',
      })
    ).rejects.toThrow(/Invalid Confluence page ID/i);

    mockRequestJira.mockResolvedValueOnce({ ok: true, text: async () => '' });
    await linkConfluencePageToJiraIssue({
      issueKey: 'REL-1',
      pageId: '98765',
      pageTitle: 'Runbook',
      pageUrl: 'https://evil.example/phish',
      siteBaseUrl: 'https://demo.atlassian.net',
    });

    const [, init] = mockRequestJira.mock.calls[0];
    const body = JSON.parse(String((init as { body?: string }).body));
    expect(body.globalId).toBe('appId=baton&pageId=98765');
    expect(body.object.url).toBe('https://demo.atlassian.net/wiki/pages/98765');
  });

  it('listConfluenceSpaces prioritizes global team spaces and falls back to all spaces when none exist', async () => {
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [{ id: '10', key: 'ENG', name: 'Engineering' }],
      }),
    });
    const globalResult = await listConfluenceSpaces();
    expect(globalResult).toEqual({
      available: true,
      spaces: [{ id: '10', key: 'ENG', name: 'Engineering' }],
    });
    expect(String(mockRequestConfluence.mock.calls[0][0])).toBe(
      '/wiki/api/v2/spaces?limit=100&status=current&type=global'
    );

    vi.clearAllMocks();
    mockRequestConfluence
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: [{ id: '20', key: '~alex', name: 'Alex Personal' }],
        }),
      });
    const fallbackResult = await listConfluenceSpaces();
    expect(fallbackResult).toEqual({
      available: true,
      spaces: [{ id: '20', key: '~alex', name: 'Alex Personal' }],
    });
    expect(mockRequestConfluence).toHaveBeenCalledTimes(2);
  });

  it('creates a generic runbook checklist and surfaces space permission errors', async () => {
    mockRequestConfluence
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: '701', _links: { webui: '/spaces/ENG/pages/701' } }),
      })
      .mockResolvedValueOnce({ ok: false, status: 403 });

    const created = await createConfluenceRunbookStub({ spaceId: '10' });
    expect(created.url).toBe('/wiki/spaces/ENG/pages/701');
    const [, init] = mockRequestConfluence.mock.calls[0] as [string, { body: string }];
    const page = JSON.parse(init.body);
    expect(page.title).toMatch(/^Baton Continuity Runbook —/);
    expect(page.body.value).toContain('Operational checklist');
    expect(page.body.value).not.toContain('Captured Discussion');

    await expect(createConfluenceRunbookStub({ spaceId: '10' })).rejects.toThrow(/Confluence page creation failed \(403\)/);
  });

  it('recovers an existing runbook when creation succeeds before a retry', async () => {
    const title = 'Baton Continuity Runbook — 6b6de6da';
    mockRequestConfluence
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ results: [{ id: '701', title }] }),
      });

    await expect(createConfluenceRunbookStub({ spaceId: '10', titleSuffix: '6b6de6da' }))
      .resolves.toEqual({ id: '701', title, url: '/wiki/pages/701' });
    expect(mockRequestConfluence).toHaveBeenCalledTimes(2);
  });

  it('listConfluencePagesBySpaceKey supports personal space keys starting with ~ and rejects CQL injection', async () => {
    const personalKey = '~712020a1b2c3d4e5f678901234567890abcdef';
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        _links: { base: 'https://demo.atlassian.net/wiki' },
        results: [
          {
            id: '901',
            title: 'Personal Runbook',
            space: { key: personalKey },
            _links: { webui: `/spaces/${personalKey}/pages/901` },
          },
        ],
      }),
    });

    const pages = await listConfluencePagesBySpaceKey(personalKey);
    expect(pages).toEqual([
      {
        id: '901',
        title: 'Personal Runbook',
        url: `https://demo.atlassian.net/wiki/spaces/${personalKey}/pages/901`,
        spaceKey: personalKey,
      },
    ]);
    await expect(listConfluencePagesBySpaceKey('ENG" OR 1=1')).rejects.toThrow(
      /Invalid Confluence space key/
    );
  });

  it('findActivePlansForUsers batch-loads active plans and ignores closed plans', async () => {
    const active = makePlan('plan-active-maya', '2026-12-14T10:00:00.000Z', 'REL-10');
    active.outgoingAccountId = '712020:maya';
    const closed = makePlan('plan-closed-sam', '2026-12-14T11:00:00.000Z', 'REL-11');
    closed.outgoingAccountId = '712020:sam';
    closed.reclaimedAt = '2026-12-15T10:00:00.000Z';

    await saveHandoffPlan(active);
    await saveHandoffPlan(closed);

    const found = await findActivePlansForUsers(['712020:maya', '712020:sam', '712020:none']);
    expect(found.map((p) => p.id)).toEqual(['plan-active-maya']);
  });

  it('listAssignableUsers throws on Jira HTTP errors instead of silently returning an empty list', async () => {
    mockRequestJira.mockResolvedValueOnce({ ok: false, status: 429 });
    await expect(listAssignableUsers('REL')).rejects.toThrow(/429/);

    mockRequestJira.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(listAssignableUsers()).rejects.toThrow(/500/);
  });

  it('canAdministerProject checks ADMINISTER_PROJECTS permission and throws on HTTP failure', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ permissions: { ADMINISTER_PROJECTS: { havePermission: true } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ permissions: { ADMINISTER_PROJECTS: { havePermission: false } } }),
      })
      .mockResolvedValueOnce({ ok: false, status: 500 });

    expect(await canAdministerProject('REL')).toBe(true);
    expect(await canAdministerProject('REL')).toBe(false);
    await expect(canAdministerProject('REL')).rejects.toThrow(/verify Jira project permissions/);
  });

  it('findOpenContinuityGapTask falls back to label search when a saved issue ID was deleted (HTTP 400)', async () => {
    mockRequestJira
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issues: [] }),
      });

    expect(await findOpenContinuityGapTask('REL', 'acc-alex', 99999)).toBeNull();
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse((mockRequestJira.mock.calls[1][1] as { body: string }).body);
    expect(secondBody.jql).not.toContain('id = 99999');
  });

  it('findReviewByRequest checks confirmed issue IDs directly and validates unconfirmed request labels', async () => {
    // Confirmed ID that was deleted -> treated as done so a new review can be created
    mockRequestJira.mockResolvedValueOnce({ ok: false, status: 404 });
    expect(await findReviewByRequest('REL', undefined, 777)).toEqual({ key: '', done: true });

    // Confirmed ID still open in same project -> reused directly
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        key: 'REL-77',
        fields: { project: { key: 'REL' }, status: { statusCategory: { key: 'indeterminate' } } },
      }),
    });
    expect(await findReviewByRequest('REL', undefined, 777)).toEqual({ id: 777, key: 'REL-77', done: false });

    // Unconfirmed request label with 0 matches -> throws recovery guidance
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ issues: [] }),
    });
    await expect(findReviewByRequest('REL', 'baton-request-abc')).rejects.toThrow(/baton-request-abc/);
  });
});
