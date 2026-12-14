import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan } from '../src/engine/types';

const mockKvs = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn<(key: string, value: unknown, options?: { keyPolicy?: string }) => Promise<void>>(),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    query: vi.fn(() => {
      let prefix = '';
      let limitVal = 50;
      const builder = {
        where: (_field: string, cond: { value?: string }) => {
          prefix = cond?.value ?? '';
          return builder;
        },
        limit: (n: number) => {
          limitVal = n;
          return builder;
        },
        cursor: () => builder,
        getMany: async () => {
          const results = Array.from(store.entries())
            .filter(([k]) => k.startsWith(prefix))
            .sort(([a], [b]) => a.localeCompare(b))
            .slice(0, limitVal)
            .map(([key, value]) => ({ key, value }));
          return { results, nextCursor: undefined };
        },
      };
      return builder;
    }),
  };
});

const mockWhereConditions = vi.hoisted(() => ({
  beginsWith: (value: string) => ({ op: 'BEGINS_WITH', value }),
}));

const mockGraph = vi.hoisted(() => ({
  setObjects: vi.fn(),
  scheduleOrUpdateTask: vi.fn(),
  scheduleChildTask: vi.fn(),
  updateTaskStatus: vi.fn(),
  mapUsers: vi.fn(),
}));

const lockTailByKey = vi.hoisted(() => new Map<string, Promise<unknown>>());

const mockHistory = vi.hoisted(() => ({
  TWG_CONNECTIONS_KEY: 'baton:twg:connections:v2',
  TWG_CHANGE_PREFIX: 'baton:twg-change:',
  queryHandoffPlans: vi.fn(),
  getHandoffPlanById: vi.fn(),
  hydratePlans: vi.fn(async (plans: ExecutedHandoffPlan[]) => plans),
  markPlanTwgIngested: vi.fn(),
  withHandoffLock: vi.fn(async (key: string, operation: () => Promise<unknown>) => {
    const result = (lockTailByKey.get(key) ?? Promise.resolve()).then(operation);
    lockTailByKey.set(key, result.catch(() => undefined));
    return result;
  }),
}));

const mockApi = vi.hoisted(() => ({
  asUser: vi.fn(),
  getAppContext: vi.fn(),
}));

vi.mock('@forge/kvs', () => ({ kvs: mockKvs, WhereConditions: mockWhereConditions }));
vi.mock('@forge/teamwork-graph', () => ({ graph: mockGraph, types: {} }));
vi.mock('../src/engine/historyStore', () => ({
  ...mockHistory,
  readQueuedPlans: async (ids: string[]) =>
    (await Promise.all(ids.map(id => mockHistory.getHandoffPlanById(id)))).filter(Boolean),
}));
vi.mock('@forge/api', () => ({ default: mockApi, getAppContext: mockApi.getAppContext }));

import {
  buildHandoffPlanGraphObject,
  fetchTeamworkGraphContext,
  getPlanParticipantAccountIds,
  ingestHandoffPlansToTeamworkGraph,
  listTwgConnectionIds,
  onTwgConnectionChangeHandler,
  registerTwgConnection,
  runTwgSyncTask,
  unregisterTwgConnection,
} from '../src/engine/twgClient';

function makePlan(overrides: Partial<ExecutedHandoffPlan> = {}): ExecutedHandoffPlan {
  return {
    id: 'plan-100',
    executedAt: '2026-12-10T12:00:00.000Z',
    executedByAccountId: 'acc-mgr',
    outgoingAccountId: 'acc-alex',
    outgoingDisplayName: 'Alex Rivera',
    projectKey: 'REL',
    totalTickets: 2,
    reassignedCount: 2,
    criticalOrHighRiskCount: 1,
    tribalKnowledgeGapCount: 1,
    confluenceDossierUrl: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/55',
    confluenceDossierTitle: 'Baton Handoff Dossier — Alex Rivera',
    twgIngested: false,
    leaveStartDate: '2026-12-15',
    returnDate: '2026-12-22',
    notes: 'Confidential HR layoff details',
    tickets: [
      {
        issueKey: 'REL-1',
        summary: 'Confidential Enterprise Renewal Terms',
        riskScore: 78,
        riskLevel: 'Critical',
        newAssigneeAccountId: 'acc-maya',
        newAssigneeDisplayName: 'Maya Chen',
        reassigned: true,
        commentPosted: true,
      },
    ],
    ...overrides,
  };
}

describe('twgClient — Teamwork Graph Read & Ingestion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getAppContext.mockReset();
    mockKvs.store.clear();
    lockTailByKey.clear();
    mockKvs.get.mockImplementation(async (key: string) => mockKvs.store.get(key));
    mockKvs.set.mockImplementation(async (key, value, options) => {
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && mockKvs.store.has(key)) {
        throw new Error('Key already exists');
      }
      mockKvs.store.set(key, value);
    });
    mockKvs.delete.mockImplementation(async (key: string) => {
      mockKvs.store.delete(key);
    });
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [], nextCursor: undefined });
    mockHistory.hydratePlans.mockImplementation(async (plans: ExecutedHandoffPlan[]) => plans);
    mockHistory.markPlanTwgIngested.mockResolvedValue(undefined);
    mockGraph.scheduleOrUpdateTask.mockResolvedValue({ status: 'ACCEPTED' });
    mockGraph.scheduleChildTask.mockResolvedValue({ status: 'ACCEPTED' });
    mockGraph.updateTaskStatus.mockResolvedValue({ status: 'ACCEPTED' });
  });

  it('indexes partial restoration and unverified assignments with the shared lifecycle status', () => {
    const partial = buildHandoffPlanGraphObject(makePlan({ rolledBackIssueKeys: ['REL-1'] }));
    expect(partial['atlassian:document'].labels).toContain('partially-restored');
    expect(partial['atlassian:document'].content.text).toContain('Status: partially-restored');
    const plan = makePlan();
    plan.tickets[0].reassigned = false;
    plan.tickets[0].assignmentUnverified = true;
    plan.reassignedCount = 1;
    expect(buildHandoffPlanGraphObject(plan)['atlassian:document'].labels).toContain('verification-required');
  });

  it('links Jira-only plans to the Studio and advances the indexed revision', () => {
    mockApi.getAppContext.mockReturnValue({
      appAri: { appId: 'baton-app' },
      environmentAri: { environmentId: 'dev-env' },
    });
    const document = buildHandoffPlanGraphObject(makePlan({
      confluenceDossierUrl: undefined,
      siteBaseUrl: 'https://demo.atlassian.net/',
      twgRevision: 1_800_000_000_000_200,
    }));
    expect(document.url).toBe('https://demo.atlassian.net/jira/apps/baton-app/dev-env?dossierPlan=plan-100');
    expect(document.updateSequenceNumber).toBeGreaterThan(1_800_000_000_000_200);
  });

  it('maps an ExecutedHandoffPlan to a searchable atlassian:document without leaking private summaries or notes', () => {
    const plan = makePlan({
      acknowledgments: {
        'REL-1': {
          issueKey: 'REL-1',
          acknowledgedByAccountId: 'acc-maya',
          acknowledgedByDisplayName: 'Maya Chen',
          acknowledgedAt: '2026-12-10T13:00:00.000Z',
        },
      },
    });

    const doc = buildHandoffPlanGraphObject(plan);
    expect(doc.id).toBe('plan-100');
    expect(doc.schemaVersion).toBe('1.0');
    expect(doc.displayName).toBe('Baton Handoff Plan: Alex Rivera');
    expect(doc.url).toBe('https://demo.atlassian.net/wiki/spaces/ENG/pages/55');
    expect(doc['atlassian:document'].type.category).toBe('DOCUMENT');
    expect(doc['atlassian:document'].labels).toEqual(['baton-handoff', 'active']);
    expect(doc['atlassian:document'].content.text).toContain('Acknowledged: 1/2');
    expect(doc['atlassian:document'].content.text).not.toMatch(/REL-1|Leave Window|Maya Chen/);
    expect(doc.updateSequenceNumber).toBeGreaterThan(Date.parse('2026-12-10T13:00:00Z') * 1000 + 1);
    // Must restrict visibility to plan participants via native Atlassian accountIds (never EVERYONE)
    expect(doc.permissions).toEqual([
      {
        accessControls: [
          {
            principals: [
              { type: 'USER', atlassianAccountId: 'acc-alex' },
              { type: 'USER', atlassianAccountId: 'acc-mgr' },
              { type: 'USER', atlassianAccountId: 'acc-maya' },
            ],
          },
        ],
      },
    ]);
    // Must NOT leak restricted ticket summaries or manager notes
    expect(doc['atlassian:document'].content.text).not.toContain('Confidential Enterprise Renewal Terms');
    expect(doc['atlassian:document'].content.text).not.toContain('Confidential HR layoff details');
  });

  it('excludes assignees from failed reassignments (reassigned: false) from participant ACLs', () => {
    const plan = makePlan({
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Succeeded',
          riskScore: 78,
          riskLevel: 'Critical',
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Failed reassignment',
          riskScore: 40,
          riskLevel: 'Medium',
          newAssigneeAccountId: 'acc-failed-target',
          newAssigneeDisplayName: 'Blocked Target',
          reassigned: false,
          commentPosted: false,
          error: '403 Forbidden',
        },
      ],
    });

    const participants = getPlanParticipantAccountIds(plan);
    expect(participants).toEqual(['acc-alex', 'acc-mgr', 'acc-maya']);
    expect(participants).not.toContain('acc-failed-target');

    const doc = buildHandoffPlanGraphObject(plan);
    const firstPerm = Array.isArray(doc.permissions) ? doc.permissions[0] : doc.permissions;
    const principals = firstPerm?.accessControls?.[0]?.principals ?? [];
    expect(principals.map((p) => p.atlassianAccountId)).not.toContain('acc-failed-target');
  });

  it('resolves relative Confluence dossier URLs against siteBaseUrl or stored plan.siteBaseUrl', () => {
    const plan = makePlan({
      confluenceDossierUrl: '/wiki/spaces/ENG/pages/55',
    });

    const doc = buildHandoffPlanGraphObject(plan, 'https://demo.atlassian.net');
    expect(doc.url).toBe('https://demo.atlassian.net/wiki/spaces/ENG/pages/55');

    const backfillDoc = buildHandoffPlanGraphObject(
      makePlan({
        confluenceDossierUrl: undefined,
        siteBaseUrl: 'https://stored.atlassian.net',
      })
    );
    expect(backfillDoc.url).toBe('https://stored.atlassian.net/jira');
  });

  it('degrades gracefully when no active TWG connector connection is configured', async () => {
    mockKvs.store.clear();

    const res = await ingestHandoffPlansToTeamworkGraph([makePlan()]);
    expect(res.ingested).toBe(false);
    expect(res.reason).toBe('no_active_connection');
    expect(res.connectionCount).toBe(0);
    expect(mockGraph.setObjects).not.toHaveBeenCalled();
  });

  it('ingests plans via graph.setObjects when an active connection exists', async () => {
    mockKvs.store.set('baton:twg:connections:v1', ['conn-abc']);
    mockGraph.setObjects.mockResolvedValue({
      success: true,
      results: { accepted: [{ id: 'plan-100' }], rejected: [] },
    });

    const res = await ingestHandoffPlansToTeamworkGraph([makePlan()], {
      siteBaseUrl: 'https://demo.atlassian.net',
    });
    expect(res.ingested).toBe(true);
    expect(res.acceptedCount).toBe(1);
    expect(res.rejectedCount).toBe(0);
    expect(res.entityIds).toEqual(['twg:conn-abc:plan-100']);
    // Native atlassianAccountId ACLs require zero mapUsers calls
    expect(mockGraph.mapUsers).not.toHaveBeenCalled();
    expect(mockGraph.setObjects).toHaveBeenCalledTimes(1);
    expect(mockGraph.setObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-abc',
        objects: [expect.objectContaining({ id: 'plan-100' })],
      })
    );
  });

  it('detects partial rejections even when setObjects returns success: true', async () => {
    mockKvs.store.set('baton:twg:connections:v1', ['conn-abc']);
    mockGraph.setObjects.mockResolvedValue({
      success: true,
      results: {
        accepted: [{ id: 'plan-100' }],
        rejected: [{ id: 'plan-101', error: 'Invalid URL' }],
      },
    });

    const res = await ingestHandoffPlansToTeamworkGraph([
      makePlan({ id: 'plan-100' }),
      makePlan({ id: 'plan-101' }),
    ]);
    expect(res.ingested).toBe(false);
    expect(res.acceptedCount).toBe(1);
    expect(res.rejectedCount).toBe(1);
    expect(res.reason).toBe('partial_failure');
    expect(res.entityIds).toEqual(['twg:conn-abc:plan-100']);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it('does not report success when one connection is waiting for a retry', async () => {
    const plan = makePlan({ twgRevision: 123 });
    mockGraph.setObjects.mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, results: { accepted: [{ id: plan.id }] } });
    await ingestHandoffPlansToTeamworkGraph([plan], { connectionIds: ['A'] });
    const result = await ingestHandoffPlansToTeamworkGraph([plan], { connectionIds: ['A', 'B'] });
    expect(result).toMatchObject({ ingested: false, reason: 'partial_failure', acceptedCount: 1 });
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledWith(plan.id, `twg:B:${plan.id}`, 123, 'B');
  });

  it('keeps an accepted revision when a competing upload reports it rejected', async () => {
    const plan = makePlan();
    let releaseRejection!: () => void;
    const pendingRejection = new Promise<void>((resolve) => { releaseRejection = resolve; });
    mockGraph.setObjects.mockImplementationOnce(async () => {
      await pendingRejection;
      return { success: false };
    }).mockResolvedValueOnce({
      success: true,
      results: { accepted: [{ entityType: 'atlassian:document', entityId: { id: plan.id } }] },
    });
    const options = { connectionIds: ['conn-a'] };

    const rejected = ingestHandoffPlansToTeamworkGraph([plan], options);
    await vi.waitFor(() => expect(mockGraph.setObjects).toHaveBeenCalledTimes(1));
    await expect(ingestHandoffPlansToTeamworkGraph([plan], options)).resolves.toMatchObject({ ingested: true });
    releaseRejection();
    await rejected;

    expect(mockHistory.withHandoffLock).toHaveBeenCalledTimes(2);
    expect(mockHistory.withHandoffLock.mock.calls[0][0]).toBe(mockHistory.withHandoffLock.mock.calls[1][0]);
    expect([...mockKvs.store.keys()].some((key) => key.includes(':queue:'))).toBe(false);
    await ingestHandoffPlansToTeamworkGraph([plan], options);
    expect(mockGraph.setObjects).toHaveBeenCalledTimes(2);
  });

  it('continues backfill from its cursor, retries rejected plans, and reuses the connection task', async () => {
    const good = makePlan({ id: 'plan-ok' });
    const bad = makePlan({ id: 'plan-bad' });
    const next = makePlan({ id: 'plan-next' });
    const now = vi.spyOn(Date, 'now');
    const start = Date.parse('2026-12-11T00:00:00Z');
    now.mockReturnValue(start);
    try {
      mockHistory.queryHandoffPlans
        .mockResolvedValueOnce({ plans: [good, bad], nextCursor: 'page-two' })
        .mockResolvedValueOnce({ plans: [next] });
      mockHistory.getHandoffPlanById.mockResolvedValue(bad);
      mockGraph.setObjects
        .mockResolvedValueOnce({
          success: true,
          results: {
            accepted: [{ entityId: { id: 'plan-ok' } }],
            rejected: [{ key: { entityId: { id: 'plan-bad' } }, errors: [{ message: 'Temporarily unavailable' }] }],
          },
        })
        .mockResolvedValueOnce({ success: true, results: { accepted: [{ id: next.id }], rejected: [] } })
        .mockResolvedValueOnce({ success: true, results: { accepted: [{ id: bad.id }], rejected: [] } });

      const connectionId = 'conn-part';
      await expect(onTwgConnectionChangeHandler({ action: 'CREATED', connectionId })).resolves.toEqual({ success: true });
      await onTwgConnectionChangeHandler({ action: 'UPDATED', connectionId });
      expect(mockGraph.scheduleOrUpdateTask).toHaveBeenCalledOnce();
      const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
      const request = { connectionId, taskId: task.taskId, scanId: 'scan-1', taskExecutionId: 'exec-1' };
      expect(await runTwgSyncTask(request)).toEqual({ success: false });
      expect(mockGraph.updateTaskStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failure' }));
      expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledWith(good.id, `twg:${connectionId}:${good.id}`, 0, connectionId);
      const childTaskId = mockGraph.scheduleChildTask.mock.calls[0][0].task.taskId;
      expect(await runTwgSyncTask({ ...request, taskId: childTaskId, taskExecutionId: 'child' })).toEqual({ success: true });
      await runTwgSyncTask({ ...request, taskId: childTaskId, taskExecutionId: 'duplicate' });
      expect(mockGraph.setObjects).toHaveBeenCalledTimes(2);
      expect(mockHistory.queryHandoffPlans).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'page-two' }));
      now.mockReturnValue(start + 5 * 60_000);
      await runTwgSyncTask({ ...request, scanId: 'scan-3' });
      expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(2);
      expect(mockGraph.setObjects).toHaveBeenLastCalledWith(expect.objectContaining({
        connectionId, objects: [expect.objectContaining({ id: bad.id })],
      }));
      const changed = { ...good, updatedAt: new Date(start + 60_000).toISOString() };
      mockKvs.store.set('baton:twg-change:one', changed.id);
      mockHistory.getHandoffPlanById.mockResolvedValue(changed);
      mockGraph.setObjects.mockResolvedValueOnce({ success: true, results: { accepted: [{ id: changed.id }] } });
      await expect(runTwgSyncTask({ ...request, scanId: 'scan-4' })).resolves.toEqual({ success: true });
      expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(2);
      expect(mockKvs.store.has('baton:twg-change:one')).toBe(false);

      await onTwgConnectionChangeHandler({ action: 'DELETED', connectionId });
      expect(await listTwgConnectionIds()).toEqual([]);
      expect(await runTwgSyncTask({ ...request, scanId: 'deleted' })).toEqual({ success: false });
      expect(mockGraph.updateTaskStatus).toHaveBeenLastCalledWith(expect.objectContaining({ failureReason: 'ENTITY_NOT_FOUND' }));
    } finally {
      now.mockRestore();
    }
  });

  it('processes a due retry alongside a full page of newer changes', async () => {
    const start = Date.parse('2026-12-11T00:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const connectionId = 'conn-fair-queue';
    const retry = makePlan({ id: 'plan-retry' });
    try {
      await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
      const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
      mockGraph.setObjects.mockResolvedValueOnce({ success: false });
      const initial = await ingestHandoffPlansToTeamworkGraph([retry], { connectionIds: [connectionId] });
      expect(initial.rejectedCount).toBe(1);

      const nextTick = start + 5 * 60_000;
      clock.mockReturnValue(nextTick);
      for (let i = 0; i < 50; i++) {
        mockKvs.store.set(`baton:twg-change:${nextTick}:${i}`, `plan-new-${i}`);
      }
      mockHistory.getHandoffPlanById.mockImplementation(async (id: string) => makePlan({ id }));
      mockGraph.setObjects.mockImplementationOnce(async ({ objects }) => ({
        success: true,
        results: { accepted: objects.map(({ id }: { id: string }) => ({ id })) },
      }));

      await expect(runTwgSyncTask({
        connectionId, taskId: task.taskId, scanId: 'first-tick', taskExecutionId: 'first-execution',
      })).resolves.toEqual({ success: true });
      const [, [upload]] = mockGraph.setObjects.mock.calls;
      expect(upload.objects).toHaveLength(50);
      expect(upload.objects[0].id).toBe(retry.id);
    } finally {
      clock.mockRestore();
    }
  });

  it('backs off missing plan reads and stops after three retries', async () => {
    const connectionId = 'conn-missing';
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
      const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
      mockKvs.store.set(`baton:twg-change:${start}:1`, 'gone');
      mockHistory.getHandoffPlanById.mockResolvedValue(undefined);
      for (const [minutes, reads] of [[0, 1], [5, 2], [10, 2], [15, 3], [30, 3], [35, 4], [60, 4]]) {
        clock.mockReturnValue(start + minutes * 60_000);
        expect(await runTwgSyncTask({
          connectionId, taskId: task.taskId, scanId: String(minutes), taskExecutionId: String(minutes),
        })).toEqual({ success: ![0, 5, 15, 35].includes(minutes) });
        expect(mockHistory.getHandoffPlanById).toHaveBeenCalledTimes(reads);
      }
      const keys = [...mockKvs.store.keys()];
      expect(keys.some(key => key.includes(':queue:'))).toBe(false);
      expect(keys.some(key => key.endsWith(':missing:gone'))).toBe(true);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  it('preserves the queue on storage failure and uploads once after two missing reads', async () => {
    const connectionId = 'conn-recovery';
    const plan = makePlan({ id: 'recover' });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
      const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
      mockKvs.store.set(`baton:twg-change:${start}:1`, plan.id);
      mockHistory.getHandoffPlanById.mockRejectedValueOnce(new Error('Storage unavailable'))
        .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(plan);
      mockGraph.setObjects.mockResolvedValueOnce({ success: true, results: { accepted: [{ id: plan.id }] } });
      for (const minutes of [0, 1, 6, 16, 30]) {
        clock.mockReturnValue(start + minutes * 60_000);
        expect(await runTwgSyncTask({
          connectionId, taskId: task.taskId, scanId: String(minutes), taskExecutionId: String(minutes),
        })).toEqual({ success: minutes >= 16 });
        if (!minutes) expect([...mockKvs.store.values()]).toContainEqual({
          planId: plan.id, dueAt: start, readRetries: 0,
        });
      }
      expect(mockGraph.setObjects).toHaveBeenCalledOnce();
      expect([...mockKvs.store.keys()].some(key => /:queue:|:missing:/.test(key))).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('retries a rejected status update without repeating the completed scan', async () => {
    const connectionId = 'conn-status';
    await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
    const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [] });
    mockGraph.updateTaskStatus.mockResolvedValueOnce({ error: 'Temporarily unavailable' });
    const request = { connectionId, taskId: task.taskId, scanId: 'scan', taskExecutionId: 'exec' };

    await expect(runTwgSyncTask(request)).resolves.toEqual({ success: false });
    await expect(runTwgSyncTask(request)).resolves.toEqual({ success: true });
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledOnce();
    expect(mockGraph.updateTaskStatus.mock.calls.map(([update]) => update.status)).toEqual(['success', 'success']);
  });

  it('does not repeat completed root work when an older scan arrives after a newer scan', async () => {
    const connectionId = 'conn-late';
    await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
    const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [] });
    const request = { connectionId, taskId: task.taskId, scanId: 'first', taskExecutionId: 'exec-1' };

    await expect(runTwgSyncTask(request)).resolves.toEqual({ success: true });
    await expect(runTwgSyncTask({ ...request, scanId: 'second', taskExecutionId: 'exec-2' }))
      .resolves.toEqual({ success: true });
    const queueReads = mockKvs.query.mock.calls.length;
    await expect(runTwgSyncTask(request)).resolves.toEqual({ success: true });
    expect(mockKvs.query).toHaveBeenCalledTimes(queueReads);
  });

  it('reuses one root task ID across concurrent connection events', async () => {
    const connectionId = 'conn-concurrent';
    await Promise.all([
      onTwgConnectionChangeHandler({ action: 'CREATED', connectionId }),
      onTwgConnectionChangeHandler({ action: 'UPDATED', connectionId }),
    ]);

    const calls = [...mockGraph.scheduleOrUpdateTask.mock.calls];
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls.map(([request]) => request.task.taskId)).size).toBe(1);
    await onTwgConnectionChangeHandler({ action: 'UPDATED', connectionId });
    expect(mockGraph.scheduleOrUpdateTask.mock.calls).toHaveLength(calls.length);
  });

  it('backfills legacy connections and queues unreadable plans without blocking the readable ones', async () => {
    const plan = makePlan();
    const connectionId = 'conn-migrated';
    await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId });
    const [{ task }] = mockGraph.scheduleOrUpdateTask.mock.calls[0];
    const taskKey = [...mockKvs.store.keys()].find((key) => key.startsWith('baton:twg:sync:'))!;
    mockKvs.store.set(taskKey, { taskId: task.taskId, scheduled: true, backfilled: true });
    mockKvs.store.set('baton:twg-change:one', 'missing-plan');
    mockKvs.store.set('baton:twg-change:two', plan.id);
    mockHistory.getHandoffPlanById.mockImplementation(async (id: string) => id === plan.id ? plan : undefined);
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [] });
    mockGraph.setObjects.mockResolvedValue({ success: true, results: { accepted: [{ id: plan.id }] } });

    await expect(runTwgSyncTask({
      connectionId, taskId: task.taskId, scanId: 'new-scan', taskExecutionId: 'exec',
    })).resolves.toEqual({ success: false });
    expect(mockGraph.setObjects).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      connectionId, objects: [expect.objectContaining({ id: plan.id })],
    }));
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledOnce();
    expect([...mockKvs.store.values()]).toContainEqual({
      planId: 'missing-plan', dueAt: expect.any(Number), readRetries: 1,
    });
  });

  it('migrates legacy connections and retains concurrent registry changes', async () => {
    mockKvs.store.set('baton:twg:connections:v1', ['conn-legacy']);
    mockKvs.store.set('baton:twg:conn:conn-old', 'conn-old');
    await Promise.all([registerTwgConnection('conn-a'), registerTwgConnection('conn-b')]);

    mockKvs.query.mockClear();
    const ids = await listTwgConnectionIds();
    expect(ids.sort()).toEqual(['conn-a', 'conn-b', 'conn-legacy', 'conn-old']);
    expect(mockKvs.query).not.toHaveBeenCalled();

    await unregisterTwgConnection('conn-legacy');
    await unregisterTwgConnection('conn-old');
    const remaining = await listTwgConnectionIds();
    expect(remaining.sort()).toEqual(['conn-a', 'conn-b']);
  });

  it('delivers changes to a newly registered connector without waiting for a KVS prefix query', async () => {
    const plan = makePlan();
    await onTwgConnectionChangeHandler({ action: 'CREATED', connectionId: 'conn-a' });
    await expect(onTwgConnectionChangeHandler({
      body: { action: 'CREATED', connectionId: 'conn-b' },
    })).resolves.toEqual({ success: true });
    const [first, second] = mockGraph.scheduleOrUpdateTask.mock.calls.map(([request]) => request);
    mockKvs.store.set('baton:twg-change:one', plan.id);
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockGraph.setObjects.mockResolvedValue({ success: true, results: { accepted: [{ id: plan.id }] } });

    for (const { connectionId, task } of [first, second]) {
      await expect(runTwgSyncTask({
        connectionId, taskId: task.taskId, scanId: 'first-scan', taskExecutionId: 'first-execution',
      })).resolves.toEqual({ success: true });
    }
    expect(mockKvs.store.has('baton:twg-change:one')).toBe(false);
    expect(mockGraph.setObjects.mock.calls.map(([request]) => request.connectionId)).toEqual(['conn-a', 'conn-b']);

    await expect(onTwgConnectionChangeHandler({
      body: { action: 'DELETED', connectionId: 'conn-b' },
    })).resolves.toEqual({ success: true });
    expect(await listTwgConnectionIds()).toEqual(['conn-a']);
  });

  it('fetchTeamworkGraphContext aggregates multi-team collaborator weights and excludes self', async () => {
    const httpGraphResponse = (data: unknown) => ({ ok: true, json: async () => data });
    const requestTeamworkGraph = vi
      .fn()
      // 1. atlassianUserAssignedJiraWorkItems
      .mockResolvedValueOnce(httpGraphResponse({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [{ node: { id: 'w1' } }, { node: { id: 'w2' } }],
          },
        },
      }))
      // 2. atlassianUserInTeams
      .mockResolvedValueOnce(httpGraphResponse({
        data: {
          atlassianUserInTeams: {
            edges: [{ node: { id: 'ari:team/1' } }, { node: { id: 'ari:team/2' } }],
          },
        },
      }))
      // 3. Team 1 members
      .mockResolvedValueOnce(httpGraphResponse({
        data: {
          atlassianTeamMembers: {
            edges: [
              { node: { id: 'ari:cloud:identity::user/acc-alex', name: 'Alex' } },
              { node: { id: 'ari:cloud:identity::user/acc-maya', name: 'Maya' } },
            ],
          },
        },
      }))
      // 4. Team 2 members (Maya appears in both teams -> weight sums to 4)
      .mockResolvedValueOnce(httpGraphResponse({
        data: {
          atlassianTeamMembers: {
            edges: [
              { node: { id: 'ari:cloud:identity::user/acc-maya', name: 'Maya' } },
              { node: { id: 'ari:cloud:identity::user/acc-sam', name: 'Sam' } },
            ],
          },
        },
      }));

    mockApi.asUser.mockReturnValue({ requestTeamworkGraph });

    const ctx = await fetchTeamworkGraphContext('acc-alex');
    expect(ctx.connected).toBe(true);
    expect(ctx.connectedWorkItemCount).toBe(2);
    expect(ctx.edges).toHaveLength(2);
    const mayaEdge = ctx.edges.find((e) => e.targetAccountId === 'acc-maya');
    expect(mayaEdge?.weight).toBe(4);
    expect(ctx.edges.some((e) => e.targetAccountId === 'acc-alex')).toBe(false);
  });
});
