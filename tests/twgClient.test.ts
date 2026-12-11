import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan } from '../src/engine/types';

const mockKvs = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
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
  mapUsers: vi.fn(),
}));

const mockHistory = vi.hoisted(() => ({
  queryHandoffPlans: vi.fn(),
  hydratePlans: vi.fn(async (plans: ExecutedHandoffPlan[]) => plans),
  markPlanTwgIngested: vi.fn(),
}));

const mockApi = vi.hoisted(() => ({
  asUser: vi.fn(),
}));

vi.mock('@forge/kvs', () => ({ kvs: mockKvs, WhereConditions: mockWhereConditions }));
vi.mock('@forge/teamwork-graph', () => ({ graph: mockGraph, types: {} }));
vi.mock('../src/engine/historyStore', () => mockHistory);
vi.mock('@forge/api', () => ({ default: mockApi }));

import {
  buildHandoffPlanGraphObject,
  fetchTeamworkGraphContext,
  getPlanParticipantAccountIds,
  ingestHandoffPlansToTeamworkGraph,
  listTwgConnectionIds,
  onTwgConnectionChangeHandler,
  registerTwgConnection,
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
    mockKvs.store.clear();
    mockKvs.get.mockImplementation(async (key: string) => mockKvs.store.get(key));
    mockKvs.set.mockImplementation(async (key: string, value: unknown) => {
      mockKvs.store.set(key, value);
    });
    mockKvs.delete.mockImplementation(async (key: string) => {
      mockKvs.store.delete(key);
    });
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [], nextCursor: undefined });
    mockHistory.hydratePlans.mockImplementation(async (plans: ExecutedHandoffPlan[]) => plans);
    mockHistory.markPlanTwgIngested.mockResolvedValue(undefined);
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
    expect(doc.displayName).toBe('Baton Handoff Plan: Alex Rivera (REL)');
    expect(doc.url).toBe('https://demo.atlassian.net/wiki/spaces/ENG/pages/55');
    expect(doc['atlassian:document'].type.category).toBe('DOCUMENT');
    expect(doc['atlassian:document'].labels).toEqual(['baton-handoff', 'active', 'REL']);
    expect(doc['atlassian:document'].content.text).toContain('REL-1 -> Maya Chen');
    expect(doc['atlassian:document'].content.text).toContain('Leave Window: 2026-12-15 to 2026-12-22');
    expect(doc['atlassian:document'].content.text).toContain('Acknowledged by Maya Chen');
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
    mockKvs.get.mockResolvedValue([]);

    const res = await ingestHandoffPlansToTeamworkGraph([makePlan()]);
    expect(res.ingested).toBe(false);
    expect(res.reason).toBe('no_active_connection');
    expect(res.connectionCount).toBe(0);
    expect(mockGraph.setObjects).not.toHaveBeenCalled();
  });

  it('ingests plans via graph.setObjects when an active connection exists', async () => {
    mockKvs.get.mockResolvedValue(['conn-abc']);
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
    mockKvs.get.mockResolvedValue(['conn-abc']);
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

  it('onTwgConnectionChangeHandler marks accepted plans even when backfill has partial rejections', async () => {
    const planOk = makePlan({ id: 'plan-ok', twgIngested: false });
    const planBad = makePlan({ id: 'plan-bad', twgIngested: false });
    mockKvs.get.mockResolvedValue([]);
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [planOk, planBad] });
    mockGraph.setObjects.mockResolvedValue({
      success: true,
      results: {
        accepted: [{ entityType: 'atlassian:document', entityId: { id: 'plan-ok' } }],
        rejected: [{ key: { entityType: 'atlassian:document', entityId: { id: 'plan-bad' } }, errors: [{ key: 'url', message: 'Invalid URL' }] }],
      },
    });

    const res = await onTwgConnectionChangeHandler({
      action: 'CREATED',
      connectionId: 'conn-part',
    });
    expect(res.success).toBe(true);
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledTimes(1);
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledWith(
      'plan-ok',
      'twg:conn-part:plan-ok'
    );
  });

  it('registers connection, backfills only unsynced plans on CREATED/UPDATED, and unregisters on DELETED or UNINSTALLED', async () => {
    const unsyncedPlan = makePlan({ id: 'plan-hist-1', twgIngested: false });
    const alreadySyncedPlan = makePlan({
      id: 'plan-already-synced',
      twgIngested: true,
      twgEntityId: 'twg:conn-xyz:plan-already-synced',
    });
    mockKvs.get.mockResolvedValue([]);
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: [unsyncedPlan, alreadySyncedPlan],
    });
    mockGraph.setObjects.mockResolvedValue({
      success: true,
      results: { accepted: [{ id: 'plan-hist-1' }], rejected: [] },
    });

    const createRes = await onTwgConnectionChangeHandler({
      action: 'CREATED',
      connectionId: 'conn-xyz',
    });
    expect(createRes.success).toBe(true);
    expect(mockKvs.set).toHaveBeenCalledWith('baton:twg:conn:conn-xyz', 'conn-xyz');
    expect(mockGraph.mapUsers).not.toHaveBeenCalled();
    expect(mockGraph.setObjects).toHaveBeenCalledTimes(1);
    expect(mockGraph.setObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-xyz',
        objects: [expect.objectContaining({ id: 'plan-hist-1' })],
      })
    );
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledTimes(1);
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledWith(
      'plan-hist-1',
      'twg:conn-xyz:plan-hist-1'
    );

    // UPDATED when all plans are already synced to conn-xyz skips setObjects and markPlanTwgIngested
    vi.clearAllMocks();
    mockKvs.store.set('baton:twg:conn:conn-xyz', 'conn-xyz');
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [alreadySyncedPlan] });
    const updateRes = await onTwgConnectionChangeHandler({
      action: 'UPDATED',
      connectionId: 'conn-xyz',
    });
    expect(updateRes.success).toBe(true);
    expect(mockGraph.setObjects).not.toHaveBeenCalled();
    expect(mockHistory.markPlanTwgIngested).not.toHaveBeenCalled();

    // DELETED unregisters connection
    const deleteRes = await onTwgConnectionChangeHandler({
      action: 'DELETED',
      connectionId: 'conn-xyz',
    });
    expect(deleteRes.success).toBe(true);
    expect(mockKvs.delete).toHaveBeenCalledWith('baton:twg:conn:conn-xyz');

    // UNINSTALLED also unregisters connection without backfilling
    vi.clearAllMocks();
    mockKvs.store.set('baton:twg:conn:conn-xyz', 'conn-xyz');
    const uninstallRes = await onTwgConnectionChangeHandler({
      action: 'UNINSTALLED',
      connectionId: 'conn-xyz',
    });
    expect(uninstallRes.success).toBe(true);
    expect(mockKvs.delete).toHaveBeenCalledWith('baton:twg:conn:conn-xyz');
    expect(mockGraph.setObjects).not.toHaveBeenCalled();
  });

  it('stores per-connection KVS keys so concurrent registrations never clobber each other', async () => {
    mockKvs.store.set('baton:twg:connections:v1', ['conn-legacy']);
    await Promise.all([registerTwgConnection('conn-a'), registerTwgConnection('conn-b')]);

    const ids = await listTwgConnectionIds();
    expect(ids.sort()).toEqual(['conn-a', 'conn-b', 'conn-legacy']);

    await unregisterTwgConnection('conn-legacy');
    const remaining = await listTwgConnectionIds();
    expect(remaining.sort()).toEqual(['conn-a', 'conn-b']);
  });

  it('fetchTeamworkGraphContext aggregates multi-team collaborator weights and excludes self', async () => {
    const requestTeamworkGraph = vi
      .fn()
      // 1. atlassianUserAssignedJiraWorkItems
      .mockResolvedValueOnce({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [{ node: { id: 'w1' } }, { node: { id: 'w2' } }],
          },
        },
      })
      // 2. atlassianUserInTeams
      .mockResolvedValueOnce({
        data: {
          atlassianUserInTeams: {
            edges: [{ node: { id: 'ari:team/1' } }, { node: { id: 'ari:team/2' } }],
          },
        },
      })
      // 3. Team 1 members
      .mockResolvedValueOnce({
        data: {
          atlassianTeamMembers: {
            edges: [
              { node: { id: 'ari:cloud:identity::user/acc-alex', name: 'Alex' } },
              { node: { id: 'ari:cloud:identity::user/acc-maya', name: 'Maya' } },
            ],
          },
        },
      })
      // 4. Team 2 members (Maya appears in both teams -> weight sums to 4)
      .mockResolvedValueOnce({
        data: {
          atlassianTeamMembers: {
            edges: [
              { node: { id: 'ari:cloud:identity::user/acc-maya', name: 'Maya' } },
              { node: { id: 'ari:cloud:identity::user/acc-sam', name: 'Sam' } },
            ],
          },
        },
      });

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
