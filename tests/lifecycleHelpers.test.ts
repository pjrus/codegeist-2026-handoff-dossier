import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/bridge', () => ({ invoke: vi.fn() }));

import { AnalyzedTicket, ExecutedHandoffPlan, JiraUser } from '../src/engine/types';
import {
  executionSummary,
  handoffStatus,
  aggregateBackupCandidates,
  rankReplacementCandidates,
  rankTeamMemberBackup,
} from '../src/engine/scoring';
import {
  buildBatchHandoffAssignments,
  shouldClearHandoffMetadata,
  matchesAnalysisScope,
} from '../src/frontend/useHandoffPreview';
import {
  buildActiveHandoffBannerEntries,
  getDaysUntilIsoDate,
} from '../src/frontend/useHistoryLifecycle';

function makePlan(overrides: Partial<ExecutedHandoffPlan> = {}): ExecutedHandoffPlan {
  return {
    id: 'plan-1',
    executedAt: '2026-12-01T10:00:00.000Z',
    executedByAccountId: 'acc-mgr',
    outgoingAccountId: 'acc-alex',
    outgoingDisplayName: 'Alex Rivera',
    projectKey: 'REL',
    totalTickets: 2,
    reassignedCount: 2,
    criticalOrHighRiskCount: 1,
    tribalKnowledgeGapCount: 0,
    twgIngested: false,
    tickets: [],
    ...overrides,
  };
}

describe('useHistoryLifecycle pure date and active-banner helpers', () => {
  const today = new Date(2026, 11, 10, 14, 30, 0); // 2026-12-10 local

  it('computes calendar day offsets accurately for overdue, today, future, and invalid ISO dates', () => {
    expect(getDaysUntilIsoDate('2026-12-08', today)).toBe(-2);
    expect(getDaysUntilIsoDate('2026-12-10', today)).toBe(0);
    expect(getDaysUntilIsoDate('2026-12-15', today)).toBe(5);
    expect(getDaysUntilIsoDate(undefined, today)).toBeNull();
    expect(getDaysUntilIsoDate('not-a-date', today)).toBeNull();
  });

  it('filters out rolled-back, reclaimed, and zero-reassigned plans and sorts returning-soon first', () => {
    const history: ExecutedHandoffPlan[] = [
      makePlan({ id: 'plan-rolled-back', rolledBackAt: '2026-12-02T00:00:00Z', returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-reclaimed', reclaimedAt: '2026-12-02T00:00:00Z', returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-zero', reassignedCount: 0, returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-no-date-old', executedAt: '2026-12-02T00:00:00Z', returnDate: undefined }),
      makePlan({ id: 'plan-no-date-new', executedAt: '2026-12-09T00:00:00Z', returnDate: undefined }),
      makePlan({ id: 'plan-far', returnDate: '2026-12-25' }),
      makePlan({ id: 'plan-soon', returnDate: '2026-12-14' }),
      makePlan({ id: 'plan-overdue', returnDate: '2026-12-09' }),
    ];

    const entries = buildActiveHandoffBannerEntries(history, today);
    expect(entries.map((e) => e.plan.id)).toEqual([
      'plan-overdue',
      'plan-soon',
      'plan-far',
      'plan-no-date-new',
      'plan-no-date-old',
    ]);
    expect(entries[0].isReturningSoon).toBe(true);
    expect(entries[0].daysUntilReturn).toBe(-1);
    expect(entries[1].isReturningSoon).toBe(true);
    expect(entries[2].isReturningSoon).toBe(false);
    expect(entries[3].daysUntilReturn).toBeNull();
  });
});

describe('useHandoffPreview pure state & payload helpers', () => {
  it('requires the current analysis scope for execution and gap remediation', () => {
    const preview = { outgoingUser: { accountId: 'alex', displayName: 'Alex' }, projectKey: 'REL' };
    expect(matchesAnalysisScope(preview, 'alex', 'rel')).toBe(true);
    expect(matchesAnalysisScope(preview, 'alex', 'OPS')).toBe(false);
    expect(matchesAnalysisScope(preview, 'alex', '')).toBe(false);
    expect(matchesAnalysisScope(preview, 'maya', 'REL')).toBe(false);
    expect(matchesAnalysisScope(null, 'alex', 'REL')).toBe(false);
  });

  it('clears leave dates and notes only when switching to a different outgoing user', () => {
    expect(shouldClearHandoffMetadata(null, 'acc-alex')).toBe(false);
    expect(shouldClearHandoffMetadata('acc-alex', 'acc-alex')).toBe(false);
    expect(shouldClearHandoffMetadata('acc-alex', 'acc-bob')).toBe(true);
    expect(shouldClearHandoffMetadata('alex', 'alex', 'FIN', 'ENG')).toBe(true);
    expect(shouldClearHandoffMetadata('alex', 'alex', 'FIN', '')).toBe(true);
    expect(shouldClearHandoffMetadata('alex', 'alex', 'FIN', 'fin')).toBe(false);
  });

  it('builds batch handoff assignments using Jira account IDs', () => {
    const tickets = [
      { issue: { key: 'REL-1' } },
      { issue: { key: 'REL-2' } },
    ] as unknown as AnalyzedTicket[];

    const payload = buildBatchHandoffAssignments(
      tickets,
      { 'REL-1': 'acc-maya', 'REL-2': 'acc-unknown' }
    );

    expect(payload).toEqual([
      {
        issueKey: 'REL-1',
        newAssigneeAccountId: 'acc-maya',
        expectedAssigneeAccountId: null,
      },
      {
        issueKey: 'REL-2',
        newAssigneeAccountId: 'acc-unknown',
        expectedAssigneeAccountId: null,
      },
    ]);
  });

  it('keeps Bus Factor backup ranking consistent with per-ticket aggregateBackupCandidates', () => {
    const alex: JiraUser = { accountId: 'acc-alex', displayName: 'Alex Rivera' };
    const maya: JiraUser = { accountId: 'acc-maya', displayName: 'Maya Chen' };
    const issues = [
      {
        id: '1',
        key: 'REL-1',
        summary: 'Task 1',
        projectKey: 'REL',
        status: 'In Progress',
        statusCategory: 'indeterminate',
        priority: 'High',
        updated: '2026-12-10T00:00:00Z',
        assignee: alex,
        comments: [
          {
            authorAccountId: 'acc-maya',
            authorDisplayName: 'Maya Chen',
            created: '2026-12-09T00:00:00Z',
            excerpt: 'Helping out',
          },
        ],
        links: [],
        remoteConfluencePageIds: [],
        watcherCount: 1,
      },
    ];

    const radarTop = rankTeamMemberBackup(issues, [alex, maya], { 'acc-maya': 2 }, 'acc-alex');
    const profileTop = aggregateBackupCandidates(
      issues.map((issue) =>
        rankReplacementCandidates(issue, [], issues, [alex, maya], [], { 'acc-maya': 2 }, 'acc-alex')
      ),
      1
    )[0];

    expect(radarTop?.accountId).toBe(profileTop.accountId);
    expect(radarTop?.score).toBe(profileTop.avgScore);
  });
});

describe('handoff outcomes across Studio and Rovo', () => {
  const plan = makePlan({ tickets: ['REL-1', 'REL-2'].map(issueKey => ({
    issueKey, summary: 'Renewal', riskLevel: 'High', riskScore: 60,
    newAssigneeAccountId: 'maya', newAssigneeDisplayName: 'Maya', reassigned: true, commentPosted: true,
  })) });

  it('separates publication from assignment and counts remaining work after partial recovery', () => {
    expect(handoffStatus({ ...plan, dossierPending: true })).toMatchObject({ status: 'active', outstandingCount: 2 });
    expect(handoffStatus({ ...plan, reclaimedIssueKeys: ['rel-1'] })).toMatchObject({
      status: 'partially-restored', outstandingCount: 1,
    });
    expect(handoffStatus({ ...plan, executionPending: true }).outstandingCount).toBeNull();
    expect(handoffStatus({ ...plan, reclaimedAt: 'today' })).toMatchObject({ status: 'reclaimed', outstandingCount: 0 });
    expect(handoffStatus({ ...plan, rolledBackAt: 'today' })).toMatchObject({ status: 'rolled-back', outstandingCount: 0 });
  });

  it('keeps uncertain assignments out of confirmed failures', () => {
    const uncertain = { ...plan, reassignedCount: 0, tickets: plan.tickets.map(ticket => ({
      ...ticket, reassigned: false, assignmentUnverified: true,
    })) };
    expect(executionSummary(uncertain)).toMatchObject({ failedAssignments: 0, unverified: 2 });
    expect(handoffStatus(uncertain).status).toBe('verification-required');
  });
});
