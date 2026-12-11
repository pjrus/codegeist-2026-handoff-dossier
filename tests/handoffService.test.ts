import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeKey,
  buildConfluenceUrl,
  escapeQueryLiteral,
} from '../src/engine/queryUtils';
import { computeRiskScore, isHighOrActiveIssue } from '../src/engine/scoring';
import { ExecutedHandoffPlan, JiraIssueSnapshot, JiraUser } from '../src/engine/types';

const mockJira = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  getSiteBaseUrl: vi.fn(async () => 'https://demo.atlassian.net'),
  listJiraProjects: vi.fn(),
  listAssignableUsers: vi.fn(),
  fetchOpenIssuesForUser: vi.fn(),
  fetchIssuesByKeys: vi.fn(),
  fetchOpenIssuesForProject: vi.fn(),
  fetchSingleIssue: vi.fn(),
  countOpenWipByAssignee: vi.fn(),
  reassignJiraIssue: vi.fn(),
  postJiraComment: vi.fn(),
  findOpenContinuityGapTask: vi.fn(),
  createContinuityGapJiraTask: vi.fn(),
  linkConfluencePageToJiraIssue: vi.fn(),
  createBackupDocReviewJiraTask: vi.fn(),
  resolveAbsoluteSiteUrl: vi.fn(async (url: string, knownBase?: string) =>
    /^https?:\/\//i.test(url)
      ? url
      : `${knownBase ?? 'https://demo.atlassian.net'}${url.startsWith('/') ? '' : '/'}${url}`
  ),
}));

const mockConfluence = vi.hoisted(() => ({
  listConfluenceSpaces: vi.fn(),
  fetchConfluencePagesForUser: vi.fn(),
  fetchConfluencePageDetailsById: vi.fn(),
  publishConfluenceHandoffDossier: vi.fn(),
  listConfluencePagesBySpaceKey: vi.fn(),
  createConfluenceRunbookStub: vi.fn(),
}));

const mockTwg = vi.hoisted(() => ({
  fetchTeamworkGraphContext: vi.fn(),
  ingestHandoffPlansToTeamworkGraph: vi.fn(),
  getPlanParticipantAccountIds: vi.fn((plan: ExecutedHandoffPlan) => {
    const ids = new Set<string>();
    for (const id of [
      plan.outgoingAccountId,
      plan.executedByAccountId,
      ...plan.tickets.map((t) => t.newAssigneeAccountId),
    ]) {
      const trimmed = id?.trim();
      if (trimmed) ids.add(trimmed);
    }
    return Array.from(ids);
  }),
}));

const mockHistory = vi.hoisted(() => ({
  listHandoffHistory: vi.fn(),
  saveHandoffPlan: vi.fn(),
  markPlanTwgIngested: vi.fn(async () => undefined),
  saveTicketAcknowledgment: vi.fn(),
  listAcknowledgmentsForPlan: vi.fn(
    async (_planId: string, inline?: Record<string, unknown>) => ({ ...(inline ?? {}) })
  ),
  getHandoffPlanById: vi.fn(),
  findLatestActivePlanForIssue: vi.fn(),
}));

vi.mock('../src/engine/jiraClient', () => mockJira);
vi.mock('../src/engine/confluenceClient', () => mockConfluence);
vi.mock('../src/engine/twgClient', () => mockTwg);
vi.mock('../src/engine/historyStore', () => mockHistory);

import {
  acknowledgeTicketHandoff,
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  bulkDraftAndLinkRunbooks,
  createContinuityGapMitigationTask,
  draftAndLinkRunbookForTicket,
  executeBatchHandoff,
  executeSingleTicketHandoff,
  getConfluencePageContinuity,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
  reclaimHandoffTickets,
  rollbackHandoffPlan,
} from '../src/engine/handoffService';
import {
  executeTicketHandoffAction,
  getWelcomeBackBriefAction,
  publishHandoffDossierAction,
} from '../src/rovo/actions';

const alex: JiraUser = { accountId: 'acc-alex', displayName: 'Alex Rivera' };
const maya: JiraUser = { accountId: 'acc-maya', displayName: 'Maya Chen' };
const sam: JiraUser = { accountId: 'acc-sam', displayName: 'Sam Patel' };

function makeIssue(overrides: Partial<JiraIssueSnapshot> = {}): JiraIssueSnapshot {
  return {
    id: '101',
    key: 'REL-1',
    summary: 'Enterprise Renewal',
    projectKey: 'REL',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    priority: 'High',
    updated: '2026-12-09T10:00:00Z',
    assignee: alex,
    comments: [],
    links: [],
    remoteConfluencePageIds: [],
    remoteConfluenceLinks: [],
    docsChecked: true,
    watcherCount: 1,
    ...overrides,
  };
}

describe('Query safety & URL helpers', () => {
  it('escapes quotes and backslashes for JQL/CQL literals', () => {
    expect(escapeQueryLiteral('DEMO" OR project is not EMPTY')).toBe(
      'DEMO\\" OR project is not EMPTY'
    );
    expect(escapeQueryLiteral('a\\b\nc')).toBe('a\\\\b c');
  });

  it('rejects unsafe Jira project / Confluence space keys', () => {
    expect(assertSafeKey('REL_2026', 'project key')).toBe('REL_2026');
    expect(() => assertSafeKey('REL" OR 1=1', 'project key')).toThrow(/Invalid project key/);
  });

  it('preserves /wiki prefix when Confluence v2 omits _links.base', () => {
    expect(buildConfluenceUrl('', '/spaces/ENG/pages/123')).toBe('/wiki/spaces/ENG/pages/123');
    expect(buildConfluenceUrl('https://demo.atlassian.net/wiki', '/spaces/ENG/pages/123')).toBe(
      'https://demo.atlassian.net/wiki/spaces/ENG/pages/123'
    );
  });
});

describe('Priority consistency between Risk Score and Tribal Gap detection', () => {
  it('treats Blocker and Critical To-Do issues consistently in both computeRiskScore and isHighOrActiveIssue', () => {
    const blockerTodo = makeIssue({
      status: 'To Do',
      statusCategory: 'new',
      priority: 'Blocker',
    });
    expect(isHighOrActiveIssue(blockerTodo)).toBe(true);
    const { riskFactors } = computeRiskScore(blockerTodo, 0);
    expect(riskFactors.some((f) => f.label.includes('No linked Confluence spec'))).toBe(true);
  });

  it('distinguishes Due today from Overdue commitment using UTC calendar dates', () => {
    const afternoonUtc = new Date('2026-12-10T18:00:00Z');
    const dueToday = computeRiskScore(makeIssue({ dueDate: '2026-12-10' }), 1, afternoonUtc);
    const overdue = computeRiskScore(makeIssue({ dueDate: '2026-12-09' }), 1, afternoonUtc);
    expect(dueToday.riskFactors.some((f) => f.label === 'Due today')).toBe(true);
    expect(dueToday.riskFactors.some((f) => f.label === 'Overdue commitment')).toBe(false);
    expect(overdue.riskFactors.some((f) => f.label === 'Overdue commitment')).toBe(true);
  });
});

describe('Handoff service orchestration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.getSiteBaseUrl.mockResolvedValue('https://demo.atlassian.net');
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya, sam]);
    mockJira.countOpenWipByAssignee.mockResolvedValue({ 'acc-maya': 1, 'acc-sam': 4 });
    mockJira.fetchIssuesByKeys.mockResolvedValue([]);
    mockConfluence.fetchConfluencePagesForUser.mockResolvedValue({ available: true, pages: [] });
    mockTwg.fetchTeamworkGraphContext.mockResolvedValue({
      edges: [],
      connectedWorkItemCount: 0,
      connected: false,
    });
    mockHistory.saveHandoffPlan.mockResolvedValue(undefined);
    mockHistory.saveTicketAcknowledgment.mockResolvedValue(undefined);
    mockHistory.listAcknowledgmentsForPlan.mockImplementation(
      async (_planId: string, inline?: Record<string, unknown>) => ({ ...(inline ?? {}) })
    );
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(undefined);
  });

  it('counts a teammate-authored linked Confluence page as documented (even when absent from user top-50 pages)', async () => {
    const documentedByTeammate = makeIssue({
      key: 'REL-10',
      remoteConfluencePageIds: ['9999'],
      remoteConfluenceLinks: [
        {
          pageId: '9999',
          title: 'Maya Architecture Runbook',
          url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/9999',
        },
      ],
    });
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [documentedByTeammate],
      truncated: false,
    });

    const preview = await analyzeUserHandoff('acc-alex', 'REL');
    expect(preview.tickets[0].linkedPages).toHaveLength(1);
    expect(preview.tickets[0].linkedPages[0].title).toBe('Maya Architecture Runbook');
    expect(preview.tickets[0].hasTribalKnowledgeGap).toBe(false);
    expect(preview.tribalKnowledgeGapCount).toBe(0);
  });

  it('executes batch handoff without redundant WIP/TWG queries, resolves absolute dossier URL, and saves plan', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-1', summary: 'Ticket One' }),
      makeIssue({ key: 'REL-2', summary: 'Ticket Two' }),
    ]);
    mockTwg.ingestHandoffPlansToTeamworkGraph.mockResolvedValue({
      ingested: true,
      acceptedCount: 1,
      rejectedCount: 0,
      connectionCount: 1,
      entityIds: ['twg:conn-1:plan-1'],
      errors: [],
    });
    mockJira.reassignJiraIssue
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Permission denied'));
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockConfluence.publishConfluenceHandoffDossier.mockResolvedValue({
      id: 'page-55',
      title: 'Baton Handoff Dossier — Alex Rivera (2026-12-10 1600)',
      url: '/wiki/spaces/ENG/pages/55',
    });

    const plan = await executeBatchHandoff({
      outgoingAccountId: 'acc-alex',
      projectKey: 'REL',
      spaceId: 'space-1',
      assignments: [
        { issueKey: 'REL-1', newAssigneeAccountId: 'acc-maya' },
        { issueKey: 'REL-2', newAssigneeAccountId: 'acc-sam' },
      ],
    });

    expect(plan.reassignedCount).toBe(1);
    expect(plan.tickets).toHaveLength(2);
    expect(plan.tickets[1].error).toContain('Permission denied');
    expect(plan.confluenceDossierUrl).toBe('https://demo.atlassian.net/wiki/spaces/ENG/pages/55');
    expect(plan.twgIngested).toBe(true);
    // Lightweight execution must skip team WIP counts and TWG graph reads
    expect(mockJira.countOpenWipByAssignee).not.toHaveBeenCalled();
    expect(mockTwg.fetchTeamworkGraphContext).not.toHaveBeenCalled();
    expect(mockTwg.ingestHandoffPlansToTeamworkGraph).toHaveBeenCalledWith(
      [expect.objectContaining({ confluenceDossierUrl: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/55' })],
      { siteBaseUrl: 'https://demo.atlassian.net' }
    );
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledTimes(1);
  });

  it('prevents duplicate Continuity Gap Mitigation tasks when an open task already exists', async () => {
    mockJira.findOpenContinuityGapTask.mockResolvedValue({
      key: 'REL-88',
      summary: '[Baton Continuity] Existing Gap Task',
    });

    const res = await createContinuityGapMitigationTask({
      projectKey: 'REL',
      targetAccountId: 'acc-alex',
      targetDisplayName: 'Alex Rivera',
      assigneeAccountId: 'acc-maya',
      summary: '[Baton Continuity] New Task',
      undocumentedTicketKeys: ['REL-1'],
      soloDocTitles: [],
    });

    expect(res.created).toBe(false);
    expect(res.duplicateFound).toBe(true);
    expect(res.issueKey).toBe('REL-88');
    expect(mockJira.createContinuityGapJiraTask).not.toHaveBeenCalled();
  });

  it('computes Welcome Back diff and reclaims only still-open tickets', async () => {
    const savedPlan: ExecutedHandoffPlan = {
      id: 'plan-1',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: 'acc-maya',
      outgoingAccountId: 'acc-alex',
      outgoingDisplayName: 'Alex Rivera',
      totalTickets: 2,
      reassignedCount: 2,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Done while away',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Still in progress',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(savedPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-1', status: 'Done', statusCategory: 'done', assignee: maya }),
      makeIssue({
        key: 'REL-2',
        status: 'In Progress',
        statusCategory: 'indeterminate',
        assignee: maya,
        comments: [
          {
            authorAccountId: 'acc-maya',
            authorDisplayName: 'Maya Chen',
            created: '2026-12-05T12:00:00Z',
            excerpt: 'Waiting on legal review',
          },
        ],
      }),
    ]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const diff = await getWelcomeBackDiff('plan-1');
    expect(diff.resolvedCount).toBe(1);
    expect(diff.stillOpenCount).toBe(1);
    expect(diff.totalNewComments).toBe(1);
    expect(mockJira.fetchIssuesByKeys).toHaveBeenCalledTimes(1);
    expect(mockJira.fetchSingleIssue).not.toHaveBeenCalled();

    const reclaim = await reclaimHandoffTickets({ planId: 'plan-1' });
    expect(reclaim.reclaimedKeys).toEqual(['REL-2']);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', 'acc-alex');
  });

  it('scans full teammate workload for Bus Factor backup ranking and skips unchecked docs', async () => {
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      truncated: false,
      issues: [
        makeIssue({ key: 'REL-1', assignee: alex, comments: [], docsChecked: true }),
        makeIssue({
          key: 'REL-2',
          assignee: alex,
          docsChecked: false, // Past scan budget -> should NOT be falsely marked undocumented
          comments: [
            {
              authorAccountId: 'acc-maya',
              authorDisplayName: 'Maya Chen',
              created: '2026-12-08T10:00:00Z',
              excerpt: 'Covered the runbook step',
            },
            {
              authorAccountId: 'acc-maya',
              authorDisplayName: 'Maya Chen',
              created: '2026-12-09T10:00:00Z',
              excerpt: 'Ready to back up',
            },
          ],
        }),
      ],
    });

    const report = await analyzeTeamBusFactor('REL');
    const alexRow = report.members.find((m) => m.accountId === 'acc-alex');
    expect(alexRow).toBeDefined();
    expect(alexRow?.undocumentedTicketKeys).toEqual(['REL-1']);
    expect(alexRow?.topBackup?.accountId).toBe('acc-maya');
    expect(alexRow?.topBackup?.score).toBeGreaterThanOrEqual(8);
  });

  it('reports selective handoff totalTickets as executedTickets.length instead of totalOpenTickets', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const plan = await executeBatchHandoff({
      outgoingAccountId: 'acc-alex',
      projectKey: 'REL',
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: 'acc-maya' }],
    });

    expect(plan.totalTickets).toBe(1);
    expect(plan.reassignedCount).toBe(1);
  });

  it('does not mark plan Reclaimed when reclaim fails for any ticket', async () => {
    const savedPlan: ExecutedHandoffPlan = {
      id: 'plan-fail',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: 'acc-maya',
      outgoingAccountId: 'acc-alex',
      outgoingDisplayName: 'Alex Rivera',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-9',
          summary: 'Protected ticket',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(savedPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-9', status: 'In Progress', statusCategory: 'indeterminate', assignee: maya }),
    ]);
    mockJira.reassignJiraIssue.mockRejectedValue(new Error('403 Forbidden'));

    const res = await reclaimHandoffTickets({ planId: 'plan-fail' });
    expect(res.reclaimedKeys).toEqual([]);
    expect(res.failedKeys).toEqual(['REL-9']);
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('Rovo publishHandoffDossierAction publishes a non-destructive draft by default and validates inputs', async () => {
    const missingSpace = await publishHandoffDossierAction({ accountId: 'acc-alex' });
    expect('error' in missingSpace).toBe(true);

    const missingAssignee = await executeTicketHandoffAction({ issueKey: 'REL-1' });
    expect('error' in missingAssignee).toBe(true);

    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-1' })],
      truncated: false,
    });
    mockConfluence.publishConfluenceHandoffDossier.mockResolvedValue({
      id: 'page-77',
      title: 'Baton Handoff Dossier — Alex Rivera (draft)',
      url: '/wiki/spaces/ENG/pages/77',
    });

    const draft = await publishHandoffDossierAction({
      accountId: 'acc-alex',
      spaceId: 'space-1',
    });

    expect('mode' in draft && draft.mode).toBe('draft');
    expect('confluenceDossierUrl' in draft && draft.confluenceDossierUrl).toBe(
      'https://demo.atlassian.net/wiki/spaces/ENG/pages/77'
    );
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
    expect(mockConfluence.publishConfluenceHandoffDossier).toHaveBeenCalledTimes(1);
  });

  it('computes Confluence Page Byline Bus Factor and staleness accurately', async () => {
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockConfluence.fetchConfluencePageDetailsById.mockResolvedValue({
      pageId: '5001',
      title: 'Payment Failover Runbook',
      spaceKey: 'OPS',
      url: 'https://demo.atlassian.net/wiki/spaces/OPS/pages/5001',
      lastUpdated: '2026-08-01T00:00:00Z',
      contributors: [{ accountId: 'acc-alex', displayName: 'Alex Rivera', isCreator: true }],
    });

    const continuity = await getConfluencePageContinuity('5001');
    expect(continuity.busFactor).toBe(1);
    expect(continuity.isSoloMaintained).toBe(true);
    expect(continuity.isStale).toBe(true);
    expect(continuity.projects).toHaveLength(1);
  });

  it('executeSingleTicketHandoff resolves display name on single-user sites instead of posting raw accountId', async () => {
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockJira.listAssignableUsers.mockResolvedValue([alex]);
    mockJira.fetchSingleIssue.mockResolvedValue(makeIssue({ key: 'REL-42', assignee: alex }));

    const res = await executeSingleTicketHandoff({
      issueKey: 'REL-42',
      newAssigneeAccountId: alex.accountId,
    });

    expect(res.reassigned).toBe(true);
    expect(res.newAssigneeDisplayName).toBe('Alex Rivera');
    expect(mockJira.postJiraComment).toHaveBeenCalledWith(
      'REL-42',
      expect.stringContaining('Alex Rivera')
    );
  });

  it('executeBatchHandoff logs critical/gap totals only for the selected ticket subset', async () => {
    const lowRiskDoc = makeIssue({
      key: 'REL-2',
      priority: 'Low',
      status: 'To Do',
      statusCategory: 'new',
      remoteConfluencePageIds: ['p-1'],
      remoteConfluenceLinks: [{ pageId: 'p-1', title: 'Spec', url: '/wiki/pages/p-1' }],
    });
    mockJira.fetchIssuesByKeys.mockResolvedValue([lowRiskDoc]);

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-2', newAssigneeAccountId: maya.accountId }],
    });

    expect(plan.totalTickets).toBe(1);
    expect(plan.criticalOrHighRiskCount).toBe(0);
    expect(plan.tribalKnowledgeGapCount).toBe(0);
  });

  it('draftAndLinkRunbookForTicket and bulkDraftAndLinkRunbooks report partial failures cleanly', async () => {
    mockJira.fetchSingleIssue
      .mockResolvedValueOnce(makeIssue({ key: 'REL-10' }))
      .mockRejectedValueOnce(new Error('404 Not Found'));
    mockConfluence.createConfluenceRunbookStub.mockResolvedValue({
      id: 'rb-1',
      title: 'Runbook: REL-10',
      url: '/wiki/pages/rb-1',
    });

    const bulk = await bulkDraftAndLinkRunbooks({
      issueKeys: ['REL-10', 'REL-404'],
      spaceId: 'space-1',
    });

    expect(bulk.succeeded).toHaveLength(1);
    expect(bulk.succeeded[0].issueKey).toBe('REL-10');
    expect(bulk.failed).toHaveLength(1);
    expect(bulk.failed[0].issueKey).toBe('REL-404');
    expect(mockJira.linkConfluencePageToJiraIssue).toHaveBeenCalledWith(
      expect.objectContaining({ issueKey: 'REL-10', pageId: 'rb-1' })
    );

    mockJira.fetchSingleIssue.mockResolvedValueOnce(makeIssue({ key: 'REL-11' }));
    const single = await draftAndLinkRunbookForTicket({ issueKey: 'REL-11', spaceId: 'space-1' });
    expect(single.success).toBe(true);
    expect(single.pageId).toBe('rb-1');
  });

  it('Rovo read actions return structured { error } instead of throwing unhandled exceptions', async () => {
    mockHistory.listHandoffHistory.mockResolvedValue([]);
    const res = await getWelcomeBackBriefAction({});
    expect('error' in res).toBe(true);
  });

  it('executeBatchHandoff rejects when no valid open selections remain instead of saving a 0/0 plan', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([]);
    await expect(
      executeBatchHandoff({
        outgoingAccountId: alex.accountId,
        spaceId: 'space-1',
        assignments: [{ issueKey: 'REL-999', newAssigneeAccountId: maya.accountId }],
      })
    ).rejects.toThrow(/No selected open tickets remain/i);
    expect(mockConfluence.publishConfluenceHandoffDossier).not.toHaveBeenCalled();
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('analyzeUserHandoff skips the +15 tribal knowledge risk factor when docsChecked is false', async () => {
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-55', docsChecked: false, remoteConfluencePageIds: [] })],
      truncated: true,
    });

    const preview = await analyzeUserHandoff(alex.accountId);
    expect(preview.truncated).toBe(true);
    expect(preview.tickets[0].hasTribalKnowledgeGap).toBe(false);
    expect(
      preview.tickets[0].riskFactors.some((f) => f.label.includes('No linked Confluence spec'))
    ).toBe(false);
  });

  it('bulkDraftAndLinkRunbooks reports remaining count and fetches site base URL only once per batch', async () => {
    mockJira.fetchSingleIssue.mockImplementation(async (key: string) => makeIssue({ key }));
    mockConfluence.createConfluenceRunbookStub.mockResolvedValue({
      id: 'rb-batch',
      title: 'Runbook',
      url: '/wiki/pages/rb-batch',
    });

    const twelveKeys = Array.from({ length: 12 }, (_, i) => `REL-${i + 1}`);
    const res = await bulkDraftAndLinkRunbooks({ issueKeys: twelveKeys, spaceId: 'space-1' });
    expect(res.succeeded).toHaveLength(10);
    expect(res.message).toContain('2 remaining');
    expect(mockJira.getSiteBaseUrl).toHaveBeenCalledTimes(1);
  });

  it('persists leaveStartDate and returnDate on executed plan, Jira brief comment, and Confluence dossier', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockConfluence.publishConfluenceHandoffDossier.mockResolvedValue({
      id: 'page-88',
      title: 'Baton Handoff Dossier — Alex Rivera',
      url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/88',
    });

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      projectKey: 'REL',
      spaceId: 'space-1',
      leaveStartDate: '2026-12-15',
      returnDate: '2026-12-23',
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    });

    expect(plan.leaveStartDate).toBe('2026-12-15');
    expect(plan.returnDate).toBe('2026-12-23');
    expect(mockJira.postJiraComment).toHaveBeenCalledWith(
      'REL-1',
      expect.stringContaining('Leave Window: 2026-12-15 to 2026-12-23')
    );
    expect(mockConfluence.publishConfluenceHandoffDossier).toHaveBeenCalledWith(
      expect.objectContaining({
        leaveStartDate: '2026-12-15',
        returnDate: '2026-12-23',
      })
    );
  });

  it('returns activeHandoff in getTicketContinuityBrief and records sign-off via acknowledgeTicketHandoff', async () => {
    const activePlan: ExecutedHandoffPlan = {
      id: 'plan-ack-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 2,
      reassignedCount: 2,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      leaveStartDate: '2026-12-12',
      returnDate: '2026-12-20',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Enterprise Renewal',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Billing Audit',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockJira.fetchSingleIssue.mockResolvedValue(makeIssue({ key: 'REL-1', assignee: maya }));
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(activePlan);

    const brief = await getTicketContinuityBrief('REL-1');
    expect(brief.activeHandoff).toBeDefined();
    expect(brief.activeHandoff?.planId).toBe('plan-ack-1');
    expect(brief.activeHandoff?.outgoingDisplayName).toBe('Alex Rivera');
    expect(brief.activeHandoff?.leaveStartDate).toBe('2026-12-12');
    expect(brief.activeHandoff?.returnDate).toBe('2026-12-20');
    expect(brief.activeHandoff?.acknowledged).toBe(false);

    mockJira.getCurrentUser.mockResolvedValue(maya);
    const ackRes = await acknowledgeTicketHandoff({ issueKey: 'REL-1' });
    expect(ackRes.planId).toBe('plan-ack-1');
    expect(ackRes.issueKey).toBe('REL-1');
    expect(ackRes.acknowledgment.acknowledgedByAccountId).toBe(maya.accountId);
    expect(ackRes.acknowledgment.acknowledgedByDisplayName).toBe('Maya Chen');
    expect(ackRes.acknowledgedCount).toBe(1);
    expect(ackRes.totalHandedOffCount).toBe(2);
    expect(mockHistory.saveTicketAcknowledgment).toHaveBeenCalledWith(
      'plan-ack-1',
      expect.objectContaining({ issueKey: 'REL-1', acknowledgedByAccountId: maya.accountId })
    );
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();

    // Unauthorized user (Sam is not the incoming assignee of REL-1, nor executor/outgoing) is rejected
    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(activePlan);
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: 'plan-ack-1' })
    ).rejects.toThrow(/Only the assigned backup owner/i);
  });

  it('rejects acknowledgeTicketHandoff when the plan was rolled back', async () => {
    mockHistory.getHandoffPlanById.mockResolvedValue({
      id: 'plan-rb',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      rolledBackAt: '2026-12-10T09:00:00Z',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Enterprise Renewal',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    });

    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: 'plan-rb' })
    ).rejects.toThrow(/rolled back/i);
  });

  it('rollbackHandoffPlan reverts reassigned issues, posts comments, and handles partial failures gracefully', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-undo-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: maya.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 2,
      reassignedCount: 2,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket One',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Ticket Two',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const fullRollback = await rollbackHandoffPlan('plan-undo-1');
    expect(fullRollback.partial).toBe(false);
    expect(fullRollback.revertedKeys).toEqual(['REL-1', 'REL-2']);
    expect(fullRollback.failedKeys).toEqual([]);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-1', alex.accountId);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', alex.accountId);
    expect(mockJira.postJiraComment).toHaveBeenCalledWith(
      'REL-1',
      expect.stringContaining('[Baton Handoff Rolled Back]')
    );
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-undo-1',
        rolledBackByAccountId: maya.accountId,
        rolledBackByDisplayName: maya.displayName,
      })
    );

    // Partial failure should NOT mark plan as rolled back so the user can retry
    vi.clearAllMocks();
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Issue locked'));
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const partialRollback = await rollbackHandoffPlan('plan-undo-1');
    expect(partialRollback.partial).toBe(true);
    expect(partialRollback.revertedKeys).toEqual(['REL-1']);
    expect(partialRollback.failedKeys).toEqual([{ issueKey: 'REL-2', error: 'Issue locked' }]);
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('filters private-project handoff plans out of listHandoffHistory and blocks unauthorized getWelcomeBackDiff', async () => {
    const privateHrPlan: ExecutedHandoffPlan = {
      id: 'plan-hr-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: 'acc-hr-mgr',
      outgoingAccountId: 'acc-hr-lead',
      outgoingDisplayName: 'HR Lead',
      projectKey: 'HR',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'HR-1',
          summary: 'Private HR Case',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-hr-backup',
          newAssigneeDisplayName: 'HR Backup',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    const publicRelPlan: ExecutedHandoffPlan = {
      ...privateHrPlan,
      id: 'plan-rel-1',
      projectKey: 'REL',
      tickets: [{ ...privateHrPlan.tickets[0], issueKey: 'REL-1' }],
    };

    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.listHandoffHistory.mockResolvedValue([privateHrPlan, publicRelPlan]);
    mockHistory.getHandoffPlanById.mockResolvedValue(privateHrPlan);

    const visible = await listHandoffHistory(10);
    expect(visible.map((p) => p.id)).toEqual(['plan-rel-1']);

    await expect(getWelcomeBackDiff('plan-hr-1')).rejects.toThrow(/do not have permission/i);
  });

  it('reclaimHandoffTickets rejects rolled-back plans, ignores failed handoffs, and preserves partial reclaim status', async () => {
    const rolledBackPlan: ExecutedHandoffPlan = {
      id: 'plan-rb-1',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      rolledBackAt: '2026-12-02T00:00:00Z',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Reverted',
          riskLevel: 'Low',
          riskScore: 10,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(rolledBackPlan);
    await expect(reclaimHandoffTickets({ planId: 'plan-rb-1' })).rejects.toThrow(/rolled back/i);

    const multiPlan: ExecutedHandoffPlan = {
      ...rolledBackPlan,
      id: 'plan-partial-reclaim',
      rolledBackAt: undefined,
      totalTickets: 3,
      reassignedCount: 2,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Open 1',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Open 2',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-3',
          summary: 'Never handed off',
          riskLevel: 'Low',
          riskScore: 10,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: false,
          commentPosted: false,
          error: '403',
        },
      ],
    };

    mockHistory.getHandoffPlanById.mockResolvedValue(multiPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-1', statusCategory: 'indeterminate', assignee: maya }),
      makeIssue({ key: 'REL-2', statusCategory: 'indeterminate', assignee: sam }),
    ]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    // Simulate comment failure after reassignment succeeds -> must still count as reclaimed
    mockJira.postJiraComment.mockRejectedValueOnce(new Error('Comment failed'));

    const partialRes = await reclaimHandoffTickets({
      planId: 'plan-partial-reclaim',
      issueKeys: ['REL-1'],
    });
    expect(partialRes.reclaimedKeys).toEqual(['REL-1']);
    expect(partialRes.failedKeys).toEqual([]);
    // Must NOT stamp reclaimedAt yet since REL-2 is still open
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-partial-reclaim',
        reclaimedIssueKeys: ['REL-1'],
        reclaimedAt: undefined,
      })
    );
  });

  it('records confluenceDossierError when a spaceId was selected but dossier publishing failed', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockConfluence.publishConfluenceHandoffDossier.mockResolvedValue(undefined);

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      spaceId: 'space-denied',
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    });

    expect(plan.confluenceDossierUrl).toBeUndefined();
    expect(plan.confluenceDossierError).toContain('could not be published');
  });

  it('blocks non-participants from rolling back or reclaiming another user handoff plan', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-authz-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: maya.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Sensitive ticket',
          riskLevel: 'High',
          riskScore: 70,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.getCurrentUser.mockResolvedValue({
      accountId: 'acc-outsider',
      displayName: 'Outsider',
    });

    await expect(rollbackHandoffPlan('plan-authz-1')).rejects.toThrow(
      /Only the handoff coordinator or outgoing owner/i
    );
    await expect(reclaimHandoffTickets({ planId: 'plan-authz-1' })).rejects.toThrow(
      /Only the outgoing owner .* or handoff coordinator/i
    );
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('redacts notes, leave dates, and ticket summaries for non-participant project viewers and hidden Welcome Back issues', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-redact-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: maya.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      leaveStartDate: '2026-12-15',
      returnDate: '2026-12-22',
      notes: 'Confidential medical leave note',
      tickets: [
        {
          issueKey: 'REL-9',
          summary: 'Secret Security-Level Summary',
          riskLevel: 'High',
          riskScore: 72,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockJira.getCurrentUser.mockResolvedValue({
      accountId: 'acc-viewer',
      displayName: 'Project Viewer',
    });
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.listHandoffHistory.mockResolvedValue([plan]);
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([]); // Hidden by Issue Security Level

    const history = await listHandoffHistory(10);
    expect(history).toHaveLength(1);
    expect(history[0].notes).toBeUndefined();
    expect(history[0].leaveStartDate).toBeUndefined();
    expect(history[0].returnDate).toBeUndefined();
    expect(history[0].tickets[0].summary).toContain('Restricted');

    const diff = await getWelcomeBackDiff('plan-redact-1');
    expect(diff.tickets[0].summary).toBe('(Restricted or unavailable issue)');
    expect(diff.tickets[0].currentAssigneeName).toBe('Restricted');
  });

  it('getTicketContinuityBrief skips heavy WIP/TWG queries when includeRecommendations is false', async () => {
    mockJira.fetchSingleIssue.mockResolvedValue(
      makeIssue({ key: 'REL-77', remoteConfluencePageIds: [] })
    );
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(undefined);

    const res = await getTicketContinuityBrief('REL-77', { includeRecommendations: false });
    expect(res.analyzed.issue.key).toBe('REL-77');
    expect(res.analyzed.recommendedReplacements).toEqual([]);
    expect(mockJira.listAssignableUsers).not.toHaveBeenCalled();
    expect(mockJira.countOpenWipByAssignee).not.toHaveBeenCalled();
    expect(mockTwg.fetchTeamworkGraphContext).not.toHaveBeenCalled();
  });

  it('executeBatchHandoff skips Confluence, TWG, and KVS history when 0 tickets are reassigned', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    mockJira.reassignJiraIssue.mockRejectedValue(new Error('403 Forbidden'));

    const plan = await executeBatchHandoff({
      outgoingAccountId: 'acc-alex',
      projectKey: 'REL',
      spaceId: 'space-1',
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: 'acc-maya' }],
    });

    expect(plan.reassignedCount).toBe(0);
    expect(mockConfluence.publishConfluenceHandoffDossier).not.toHaveBeenCalled();
    expect(mockTwg.ingestHandoffPlansToTeamworkGraph).not.toHaveBeenCalled();
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('reclaimHandoffTickets skips deleted/unavailable tickets, avoids listJiraProjects, and persists partial reclaimedIssueKeys', async () => {
    mockHistory.getHandoffPlanById.mockResolvedValue({
      id: 'plan-deleted-ticket',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: 'acc-alex',
      outgoingAccountId: 'acc-alex',
      outgoingDisplayName: 'Alex Rivera',
      totalTickets: 2,
      reassignedCount: 2,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Still live',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-DELETED',
          summary: 'Deleted in Jira',
          riskLevel: 'Low',
          riskScore: 10,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
      ],
    });
    // Only REL-1 comes back from Jira; REL-DELETED is missing
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-1', status: 'In Progress', statusCategory: 'indeterminate' }),
    ]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const res = await reclaimHandoffTickets({ planId: 'plan-deleted-ticket' });
    expect(res.reclaimedKeys).toEqual(['REL-1']);
    expect(res.failedKeys).toEqual([]);
    expect(mockJira.listJiraProjects).not.toHaveBeenCalled();
    const saved = mockHistory.saveHandoffPlan.mock.calls[0][0];
    expect(saved.reclaimedAt).toBeDefined();
    expect(saved.reclaimedIssueKeys).toEqual(['REL-1']);
  });

  it('executeSingleTicketHandoff skips heavy WIP and Teamwork Graph queries', async () => {
    mockJira.fetchSingleIssue.mockResolvedValue(
      makeIssue({ key: 'REL-88', remoteConfluencePageIds: [] })
    );
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(undefined);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const res = await executeSingleTicketHandoff({
      issueKey: 'REL-88',
      newAssigneeAccountId: 'acc-maya',
      newAssigneeDisplayName: 'Maya Chen',
    });

    expect(res.reassigned).toBe(true);
    expect(mockJira.countOpenWipByAssignee).not.toHaveBeenCalled();
    expect(mockTwg.fetchTeamworkGraphContext).not.toHaveBeenCalled();
  });

  it('analyzeTeamBusFactor reports truncated and membersTruncated flags when caps are reached', async () => {
    const manyUsers = Array.from({ length: 15 }, (_, idx) => ({
      accountId: `acc-${idx}`,
      displayName: `Teammate ${idx}`,
    }));
    mockJira.listAssignableUsers.mockResolvedValue(manyUsers);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      truncated: true,
      issues: [makeIssue({ key: 'REL-1', assignee: manyUsers[0], docsChecked: true })],
    });

    const report = await analyzeTeamBusFactor('REL');
    expect(report.truncated).toBe(true);
    expect(report.membersTruncated).toBe(true);
    expect(report.scannedMemberCount).toBe(12);
  });

  it('redacts leave dates and hides acknowledge permission for non-participants on Jira issue view', async () => {
    mockJira.getCurrentUser.mockResolvedValue({ accountId: 'acc-bystander', displayName: 'Jordan Lee' });
    mockJira.fetchSingleIssue.mockResolvedValue(makeIssue({ key: 'REL-1', assignee: maya }));
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue({
      id: 'plan-private-leave',
      executedAt: '2026-12-10T10:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      leaveStartDate: '2026-12-20',
      returnDate: '2027-01-05',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Enterprise Renewal',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    });

    const brief = await getTicketContinuityBrief('REL-1', { includeRecommendations: false });
    expect(brief.activeHandoff).toBeDefined();
    expect(brief.activeHandoff?.leaveStartDate).toBeUndefined();
    expect(brief.activeHandoff?.returnDate).toBeUndefined();
    expect(brief.activeHandoff?.canAcknowledge).toBe(false);
  });

  it('persists handoff plan to KVS before Teamwork Graph ingestion so slow/failing TWG never loses history', async () => {
    const callOrder: string[] = [];
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockHistory.saveHandoffPlan.mockImplementation(async () => {
      callOrder.push('saveHandoffPlan');
    });
    mockTwg.ingestHandoffPlansToTeamworkGraph.mockImplementation(async () => {
      callOrder.push('ingestTwg');
      throw new Error('TWG timeout');
    });

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      projectKey: 'REL',
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    });

    expect(callOrder).toEqual(['saveHandoffPlan', 'ingestTwg']);
    expect(plan.reassignedCount).toBe(1);
    expect(plan.twgIngested).toBe(false);
  });

  it('blocks rollback of already-reclaimed plans and rejects acknowledging non-reassigned tickets', async () => {
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockHistory.getHandoffPlanById.mockResolvedValue({
      id: 'plan-reclaimed',
      executedAt: '2026-12-01T10:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 2,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      reclaimedAt: '2026-12-08T10:00:00.000Z',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Moved',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Failed to move',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: false,
          commentPosted: false,
          error: 'Permission denied',
        },
      ],
    });

    await expect(rollbackHandoffPlan('plan-reclaimed')).rejects.toThrow(/already reclaimed/i);
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-2', planId: 'plan-reclaimed' })
    ).rejects.toThrow(/was not reassigned/i);
  });

  it('getWelcomeBackDiff skips rolled-back and reclaimed plans when no planId is provided', async () => {
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.listHandoffHistory.mockResolvedValue([
      {
        id: 'plan-rolled-back',
        executedAt: '2026-12-11T10:00:00.000Z',
        executedByAccountId: alex.accountId,
        outgoingAccountId: alex.accountId,
        outgoingDisplayName: alex.displayName,
        projectKey: 'REL',
        totalTickets: 1,
        reassignedCount: 1,
        criticalOrHighRiskCount: 1,
        tribalKnowledgeGapCount: 0,
        twgIngested: false,
        rolledBackAt: '2026-12-11T10:05:00.000Z',
        tickets: [],
      },
      {
        id: 'plan-active',
        executedAt: '2026-12-09T10:00:00.000Z',
        executedByAccountId: alex.accountId,
        outgoingAccountId: alex.accountId,
        outgoingDisplayName: alex.displayName,
        projectKey: 'REL',
        totalTickets: 1,
        reassignedCount: 1,
        criticalOrHighRiskCount: 1,
        tribalKnowledgeGapCount: 0,
        twgIngested: false,
        tickets: [
          {
            issueKey: 'REL-1',
            summary: 'Active ticket',
            riskLevel: 'High',
            riskScore: 60,
            newAssigneeAccountId: maya.accountId,
            newAssigneeDisplayName: maya.displayName,
            reassigned: true,
            commentPosted: true,
          },
        ],
      },
    ]);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: maya })]);

    const diff = await getWelcomeBackDiff();
    expect(diff.planId).toBe('plan-active');
  });

  it('getConfluencePageContinuity skips eager site-wide user pagination', async () => {
    mockConfluence.fetchConfluencePageDetailsById.mockResolvedValue({
      pageId: '777',
      title: 'Runbook',
      spaceKey: 'ENG',
      url: '/wiki/pages/777',
      lastUpdated: new Date().toISOString(),
      contributors: [{ accountId: alex.accountId, displayName: alex.displayName, isCreator: true }],
    });
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);

    const res = await getConfluencePageContinuity('777');
    expect(res.busFactor).toBe(1);
    expect(res.users).toEqual([]);
    expect(mockJira.listAssignableUsers).not.toHaveBeenCalled();
  });
});
