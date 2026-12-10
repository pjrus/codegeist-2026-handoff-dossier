import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan } from '../src/engine/types';

const mockKvs = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
}));

const mockGraph = vi.hoisted(() => ({
  setObjects: vi.fn(),
}));

const mockHistory = vi.hoisted(() => ({
  listHandoffHistory: vi.fn(),
  saveHandoffPlan: vi.fn(),
}));

vi.mock('@forge/kvs', () => ({ kvs: mockKvs }));
vi.mock('@forge/teamwork-graph', () => ({ graph: mockGraph, types: {} }));
vi.mock('../src/engine/historyStore', () => mockHistory);
vi.mock('@forge/api', () => ({ default: { asUser: vi.fn() } }));

import {
  buildHandoffPlanGraphObject,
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
    tickets: [
      {
        issueKey: 'REL-1',
        summary: 'Enterprise Renewal',
        riskScore: 78,
        riskLevel: 'Critical',
        previousAssigneeDisplayName: 'Alex Rivera',
        newAssigneeAccountId: 'acc-maya',
        newAssigneeDisplayName: 'Maya Chen',
        reassigned: true,
        commented: true,
      },
    ],
    ...overrides,
  };
}

describe('twgClient — Teamwork Graph Ingestion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKvs.get.mockResolvedValue([]);
    mockKvs.set.mockResolvedValue(undefined);
    mockHistory.listHandoffHistory.mockResolvedValue([]);
    mockHistory.saveHandoffPlan.mockResolvedValue(undefined);
  });

  it('maps an ExecutedHandoffPlan to a searchable atlassian:document object', () => {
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
    expect(doc['atlassian:document'].content.text).toContain('REL-1: Enterprise Renewal -> Maya Chen');
    expect(doc['atlassian:document'].content.text).toContain('Leave Window: 2026-12-15 to 2026-12-22');
    expect(doc['atlassian:document'].content.text).toContain('Acknowledged by Maya Chen');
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

    const res = await ingestHandoffPlansToTeamworkGraph([makePlan()]);
    expect(res.ingested).toBe(true);
    expect(res.acceptedCount).toBe(1);
    expect(res.rejectedCount).toBe(0);
    expect(res.entityIds).toEqual(['twg:conn-abc:plan-100']);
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

  it('registers connection and backfills historical plans on CREATED, and unregisters on DELETED', async () => {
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
    expect(mockGraph.setObjects).toHaveBeenCalledTimes(1);
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-hist-1',
        twgIngested: true,
        twgEntityId: 'twg:conn-xyz:plan-hist-1',
      })
    );

    mockKvs.get.mockResolvedValue(['conn-xyz']);
    const deleteRes = await onTwgConnectionChangeHandler({
      action: 'DELETED',
      connectionId: 'conn-xyz',
    });
    expect(deleteRes.success).toBe(true);
    expect(mockKvs.set).toHaveBeenCalledWith('baton:twg:connections:v1', []);
  });
});
