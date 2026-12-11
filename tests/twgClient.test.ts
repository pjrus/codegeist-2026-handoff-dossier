import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan } from '../src/engine/types';

const mockKvs = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
}));

const mockGraph = vi.hoisted(() => ({
  setObjects: vi.fn(),
  mapUsers: vi.fn(),
}));

const mockHistory = vi.hoisted(() => ({
  listHandoffHistory: vi.fn(),
  markPlanTwgIngested: vi.fn(),
}));

const mockApi = vi.hoisted(() => ({
  asUser: vi.fn(),
}));

vi.mock('@forge/kvs', () => ({ kvs: mockKvs }));
vi.mock('@forge/teamwork-graph', () => ({ graph: mockGraph, types: {} }));
vi.mock('../src/engine/historyStore', () => mockHistory);
vi.mock('@forge/api', () => ({ default: mockApi }));

import {
  buildHandoffPlanGraphObject,
  fetchTeamworkGraphContext,
  getPlanParticipantAccountIds,
  ingestHandoffPlansToTeamworkGraph,
  onTwgConnectionChangeHandler,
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
    mockKvs.get.mockResolvedValue([]);
    mockKvs.set.mockResolvedValue(undefined);
    mockHistory.listHandoffHistory.mockResolvedValue([]);
    mockHistory.markPlanTwgIngested.mockResolvedValue(undefined);
    mockGraph.mapUsers.mockResolvedValue({
      success: true,
      results: { success: { directMappings: [] }, failures: { directMappings: [] } },
    });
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
    // Must restrict visibility to plan participants only (never EVERYONE)
    expect(doc.permissions).toEqual([
      {
        accessControls: [
          {
            principals: [
              { type: 'USER', id: 'baton-user-acc-alex' },
              { type: 'USER', id: 'baton-user-acc-mgr' },
              { type: 'USER', id: 'baton-user-acc-maya' },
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
    expect(principals.map((p) => p.id)).not.toContain('baton-user-acc-failed-target');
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
    expect(mockGraph.mapUsers).toHaveBeenCalledTimes(1);
    expect(mockGraph.mapUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-abc',
        directMappings: expect.arrayContaining([
          expect.objectContaining({ externalId: 'baton-user-acc-alex', accountId: 'acc-alex' }),
          expect.objectContaining({ externalId: 'baton-user-acc-mgr', accountId: 'acc-mgr' }),
          expect.objectContaining({ externalId: 'baton-user-acc-maya', accountId: 'acc-maya' }),
        ]),
      })
    );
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
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it('registers connection and backfills historical plans via markPlanTwgIngested on CREATED, and unregisters on DELETED', async () => {
    const existingPlan = makePlan({ id: 'plan-hist-1', twgIngested: false });
    mockKvs.get.mockResolvedValue([]);
    mockHistory.listHandoffHistory.mockResolvedValue([existingPlan]);
    mockGraph.setObjects.mockResolvedValue({
      success: true,
      results: { accepted: [{ id: 'plan-hist-1' }], rejected: [] },
    });

    const createRes = await onTwgConnectionChangeHandler({
      action: 'CREATED',
      connectionId: 'conn-xyz',
    });
    expect(createRes.success).toBe(true);
    expect(mockKvs.set).toHaveBeenCalledWith('baton:twg:connections:v1', ['conn-xyz']);
    expect(mockGraph.mapUsers).toHaveBeenCalledTimes(1);
    expect(mockGraph.mapUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-xyz',
        directMappings: expect.arrayContaining([
          expect.objectContaining({ externalId: 'baton-user-acc-alex', accountId: 'acc-alex' }),
          expect.objectContaining({ externalId: 'baton-user-acc-mgr', accountId: 'acc-mgr' }),
          expect.objectContaining({ externalId: 'baton-user-acc-maya', accountId: 'acc-maya' }),
        ]),
      })
    );
    expect(mockGraph.setObjects).toHaveBeenCalledTimes(1);
    expect(mockHistory.markPlanTwgIngested).toHaveBeenCalledWith(
      'plan-hist-1',
      'twg:conn-xyz:plan-hist-1'
    );

    mockKvs.get.mockResolvedValue(['conn-xyz']);
    const deleteRes = await onTwgConnectionChangeHandler({
      action: 'DELETED',
      connectionId: 'conn-xyz',
    });
    expect(deleteRes.success).toBe(true);
    expect(mockKvs.set).toHaveBeenCalledWith('baton:twg:connections:v1', []);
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
