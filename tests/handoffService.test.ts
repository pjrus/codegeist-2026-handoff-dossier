import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeKey,
  buildConfluenceUrl,
  escapeQueryLiteral,
} from '../src/engine/queryUtils';
import {
  computeRiskScore,
  computeProjectedWorkloads,
  isHighOrActiveIssue,
  STRONG_BACKUP_SCORE_THRESHOLD,
} from '../src/engine/scoring';
import { ExecutedHandoffPlan, JiraIssueSnapshot, JiraUser, PendingHandoffTicket } from '../src/engine/types';
import type { HandoffPlanPage } from '../src/engine/historyStore';

const remainingTime = vi.hoisted(() => vi.fn(() => 25_000));
vi.mock('@forge/api', () => ({
  getAppContext: () => ({ invocationRemainingTimeInMillis: remainingTime }),
}));

const mockJira = vi.hoisted(() => ({
  canAdministerProject: vi.fn(),
  getProjectId: vi.fn(async (key: string) => key === 'REL' ? '10001' : '10002'),
  getCurrentUser: vi.fn(),
  getSiteBaseUrl: vi.fn(async () => 'https://demo.atlassian.net'),
  getStudioUrl: vi.fn(() => 'https://demo.atlassian.net/jira/apps/app-id/env-id'),
  fetchIssueAssignment: vi.fn(),
  fetchLatestJiraComment: vi.fn(),
  assignableUsersByProject: vi.fn(),
  hasHandoffComment: vi.fn(),
  listJiraProjects: vi.fn(),
  listAssignableUsers: vi.fn(),
  fetchOpenIssuesForUser: vi.fn(),
  fetchIssuesByKeys: vi.fn(),
  fetchJiraCommentsSince: vi.fn(),
  fetchOpenIssuesForProject: vi.fn(),
  fetchSingleIssue: vi.fn(),
  countOpenWipByAssignee: vi.fn(),
  reassignJiraIssue: vi.fn(),
  postJiraComment: vi.fn(),
  findContinuityGapTaskByRequest: vi.fn(),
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
      ...plan.tickets.filter((t) => t.reassigned).map((t) => t.newAssigneeAccountId),
    ]) {
      const trimmed = id?.trim();
      if (trimmed) ids.add(trimmed);
    }
    return Array.from(ids);
  }),
}));

const mockHistory = vi.hoisted(() => ({
  listHandoffHistory: vi.fn(),
  queryHandoffPlans: vi.fn(),
  hydratePlans: vi.fn(async (plans: ExecutedHandoffPlan[]) => plans),
  saveHandoffPlan: vi.fn(),
  savePendingHandoff: vi.fn(),
  discardPendingHandoff: vi.fn(),
  clearExecutionTickets: vi.fn(async () => undefined),
  getExecutionTicket: vi.fn(),
  saveExecutionTicket: vi.fn(),
  saveRovoHandoffDraft: vi.fn(),
  saveDossierDraft: vi.fn(),
  readDossierDraft: vi.fn(),
  withHandoffLock: vi.fn((_key: string, operation: () => Promise<unknown>) => operation()),
  markPlanTwgIngested: vi.fn(async () => undefined),
  saveTicketAcknowledgment: vi.fn(),
  listAcknowledgmentsForPlan: vi.fn(
    async (_planId: string, inline?: Record<string, unknown>) => ({ ...(inline ?? {}) })
  ),
  getHandoffPlanById: vi.fn(),
  getRawHandoffPlanById: vi.fn(),
  findLatestActivePlanForIssue: vi.fn(),
  findLatestActivePlanForUser: vi.fn(),
  findActivePlansForUsers: vi.fn(),
  getActiveIssuePlanId: vi.fn(),
  restorePreviousIssuePlan: vi.fn(),
  wasNestedHandoffRestored: vi.fn(),
}));

const { mitigationTasks, setMitigationTask } = vi.hoisted(() => ({
  mitigationTasks: new Map<string, unknown>(),
  setMitigationTask: vi.fn(),
}));
vi.mock('@forge/kvs', () => ({
  kvs: {
    get: async (key: string) => mitigationTasks.get(key),
    set: setMitigationTask,
    delete: async (key: string) => { mitigationTasks.delete(key); },
  },
}));

vi.mock('../src/engine/jiraClient', () => mockJira);
vi.mock('../src/engine/confluenceClient', () => mockConfluence);
vi.mock('../src/engine/twgClient', () => mockTwg);
vi.mock('../src/engine/historyStore', () => mockHistory);

import {
  projectThresholds,
  getContinuityDashboard,
  acknowledgeTicketHandoff,
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  bulkDraftAndLinkRunbooks,
  createContinuityGapMitigationTask,
  draftAndLinkRunbookForTicket,
  executeBatchHandoff,
  executeSingleTicketHandoff,
  getConfluencePageContinuity,
  getStudioBootstrapData,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
  reclaimHandoffTickets,
  rollbackHandoffPlan,
  resumeBatchHandoff,
  resumeHandoffSummary,
  listPendingHandoffs,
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
  const storedPlans = new Map<string, ExecutedHandoffPlan>();
  const executionTickets = new Map<string, PendingHandoffTicket>();

  beforeEach(() => {
    vi.clearAllMocks();
    remainingTime.mockReset().mockReturnValue(25_000);
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.getSiteBaseUrl.mockResolvedValue('https://demo.atlassian.net');
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya, sam]);
    mockJira.assignableUsersByProject.mockImplementation(async (keys: Set<string>, scope: string, users: JiraUser[]) =>
      new Map(await Promise.all([...keys].map(async key => [key, key === scope ? users : await mockJira.listAssignableUsers(key)] as const))));
    mockHistory.wasNestedHandoffRestored.mockResolvedValue(false);
    mockJira.countOpenWipByAssignee.mockResolvedValue({ counts: { 'acc-maya': 1, 'acc-sam': 4 }, partial: false });
    mockJira.fetchIssuesByKeys.mockResolvedValue([]);
    mockConfluence.fetchConfluencePagesForUser.mockResolvedValue({ available: true, pages: [] });
    mockTwg.fetchTeamworkGraphContext.mockResolvedValue({
      edges: [],
      connectedWorkItemCount: 0,
      connected: false,
    });
    mockTwg.ingestHandoffPlansToTeamworkGraph.mockResolvedValue({
      ingested: false,
      acceptedCount: 0,
      rejectedCount: 0,
      connectionCount: 0,
      entityIds: [],
      errors: [],
    });
    mitigationTasks.clear();
    setMitigationTask.mockReset().mockImplementation(async (key: string, value: unknown) => {
      mitigationTasks.set(key, value);
    });
    mockJira.findContinuityGapTaskByRequest.mockReset().mockResolvedValue(null);
    mockJira.findOpenContinuityGapTask.mockReset().mockResolvedValue(null);
    mockJira.createContinuityGapJiraTask.mockReset();
    storedPlans.clear();
    executionTickets.clear();
    mockHistory.savePendingHandoff.mockImplementation(async (plan: ExecutedHandoffPlan) => {
      storedPlans.set(plan.id, structuredClone(plan));
    });
    mockHistory.saveHandoffPlan.mockImplementation(async (plan: ExecutedHandoffPlan) => {
      storedPlans.set(plan.id, structuredClone(plan));
    });
    mockHistory.discardPendingHandoff.mockImplementation(async (plan: ExecutedHandoffPlan) => {
      storedPlans.delete(plan.id);
    });
    mockHistory.getExecutionTicket.mockImplementation(async (planId: string, issueKey: string) =>
      structuredClone(executionTickets.get(`${planId}:${issueKey}`))
    );
    mockHistory.saveExecutionTicket.mockImplementation(async (planId: string, ticket: PendingHandoffTicket) => {
      executionTickets.set(`${planId}:${ticket.issueKey}`, structuredClone(ticket));
    });
    mockJira.fetchIssueAssignment.mockImplementation(async (issueKey: string) => {
      const pending = [...storedPlans.values()].flatMap((plan) => plan.pendingExecution?.tickets ?? [])
        .find((ticket) => ticket.issueKey === issueKey);
      if (pending) return { accountId: pending.previousAssigneeAccountId, done: false };
      const active = await mockHistory.getHandoffPlanById.mock.results.at(-1)?.value as ExecutedHandoffPlan | undefined;
      const current = active?.tickets.find((ticket) => ticket.issueKey.toUpperCase() === issueKey);
      return { accountId: current?.newAssigneeAccountId ?? alex.accountId, done: false };
    });
    mockJira.hasHandoffComment.mockResolvedValue(false);
    mockJira.reassignJiraIssue.mockReset().mockResolvedValue(undefined);
    mockJira.postJiraComment.mockReset().mockResolvedValue(undefined);
    mockHistory.saveTicketAcknowledgment.mockResolvedValue(undefined);
    mockHistory.listAcknowledgmentsForPlan.mockImplementation(
      async (_planId: string, inline?: Record<string, unknown>) => ({ ...(inline ?? {}) })
    );
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [], nextCursor: undefined });
    mockHistory.hydratePlans.mockImplementation(async (plans: ExecutedHandoffPlan[]) => plans);
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(undefined);
    mockHistory.findLatestActivePlanForUser.mockResolvedValue(undefined);
    mockHistory.findActivePlansForUsers.mockResolvedValue([]);
    mockHistory.getActiveIssuePlanId.mockReset().mockImplementation(async (issueKey: string) => {
      const receipt = [...executionTickets.entries()].reverse().find(([, ticket]) =>
        ticket.issueKey === issueKey && ticket.reassigned
      );
      if (receipt) return receipt[0].split(':')[0];
      const active = await mockHistory.getHandoffPlanById.mock.results.at(-1)?.value as ExecutedHandoffPlan | undefined;
      return active?.tickets.some((ticket) => ticket.issueKey.toUpperCase() === issueKey) ? active.id : undefined;
    });
    mockHistory.getRawHandoffPlanById.mockImplementation(async (planId: string) => structuredClone(storedPlans.get(planId)));
  });

  it.each([
    ['2026-02-29', '2026-03-02'], ['2026-11-31', undefined], ['bad', '2026-03-01'],
    ['2026-12-25', '2026-12-24'], [undefined, '2026-13-01'],
  ])('rejects invalid leave dates before any writes (%s, %s)', async (leaveStartDate, returnDate) => {
    const selection = { issueKey: 'REL-1', newAssigneeAccountId: maya.accountId };
    await expect(executeSingleTicketHandoff({ ...selection, leaveStartDate, returnDate })).rejects.toThrow(/date/i);
    await expect(executeBatchHandoff({
      outgoingAccountId: alex.accountId, assignments: [selection], leaveStartDate, returnDate,
    })).rejects.toThrow(/date/i);
    expect(mockHistory.savePendingHandoff).not.toHaveBeenCalled();
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
  });

  it('keeps Studio available and marks failed history verification as unavailable', async () => {
    mockConfluence.listConfluenceSpaces.mockResolvedValue({ available: true, spaces: [] });
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: [{ id: 'one', executedByAccountId: alex.accountId, tickets: [{ issueKey: 'REL-1' }] }],
    });
    mockJira.fetchIssuesByKeys.mockRejectedValue(new Error('Jira unavailable'));
    await expect(listHandoffHistory()).rejects.toThrow('Jira unavailable');
    expect(await getStudioBootstrapData()).toMatchObject({ historyUnavailable: true, history: [] });
    mockHistory.queryHandoffPlans.mockRejectedValueOnce(new Error('KVS failed'));
    expect((await getStudioBootstrapData()).historyUnavailable).toBe(true);
  });

  it('bounds missing-index recovery on a large site', async () => {
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [], nextCursor: 'more' });
    await expect(getWelcomeBackDiff()).rejects.toThrow(/plan ID/);
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(2);
  });

  it('restricts project settings to administrators and rejects out-of-range values', async () => {
    mockJira.canAdministerProject.mockResolvedValueOnce(false).mockResolvedValue(true);
    await expect(projectThresholds('REL', { urgencyDays: 2, wipThreshold: 4 })).rejects.toThrow(/permission/);
    await expect(projectThresholds('REL', { urgencyDays: 0, wipThreshold: 4 })).rejects.toThrow(/whole numbers/);
    await expect(projectThresholds('REL', { urgencyDays: 2, wipThreshold: 1.5 })).rejects.toThrow(/whole numbers/);
    expect(mitigationTasks.size).toBe(0);
  });

  it('uses project-specific urgency and projected WIP settings without changing other projects', async () => {
    mockJira.canAdministerProject.mockResolvedValue(true);
    await projectThresholds('REL', { urgencyDays: 2, wipThreshold: 4 });
    expect(await projectThresholds('OTHER')).toEqual({ urgencyDays: 7, wipThreshold: 6 });
    const dueDate = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({ issues: [makeIssue({ dueDate })], truncated: false });
    const preview = await analyzeUserHandoff('acc-alex', 'REL');
    expect(preview.wipThreshold).toBe(4);
    const workloads = computeProjectedWorkloads(preview.tickets, { 'REL-1': sam.accountId }, ['REL-1'],
      preview.availableTeammates, { wipByAccountId: preview.wipByAccountId, wipThreshold: preview.wipThreshold });
    expect(workloads[sam.accountId]).toMatchObject({ projectedWip: 5, isOverloaded: true });
    expect(preview.tickets[0].riskScore).toBe(35);
  });

  it('migrates key-based settings and follows a project rename without mixing projects', async () => {
    mockJira.canAdministerProject.mockResolvedValue(true);
    const settings = { urgencyDays: 9, wipThreshold: 8 };
    mitigationTasks.set('risk-thresholds:REL', settings);
    expect(await projectThresholds('REL')).toEqual(settings);
    mockJira.getProjectId.mockResolvedValueOnce('10001');
    expect(await projectThresholds('RENAMED')).toEqual(settings);
    expect(await projectThresholds('OTHER')).toEqual({ urgencyDays: 7, wipThreshold: 6 });
    expect(await projectThresholds('REL')).toEqual(settings);
  });

  it('keeps dashboard history unavailable on a storage failure, even on later pages', async () => {
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({ issues: [], truncated: false });
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({ plans: [], nextCursor: 'next' })
      .mockRejectedValueOnce(new Error('Storage unavailable'));
    expect(await getContinuityDashboard()).toMatchObject({ empty: true, active: null });
    expect(mockHistory.queryHandoffPlans).toHaveBeenNthCalledWith(1, expect.objectContaining({ requireStorage: true }));
    expect(mockHistory.queryHandoffPlans).toHaveBeenNthCalledWith(2, expect.objectContaining({ requireStorage: true }));
  });

  it('counts only undocumented high-risk issues and active visible handoffs in the gadget', async () => {
    const urgent = makeIssue({ dueDate: '2020-01-01' });
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      issues: [urgent, makeIssue({ key: 'REL-2' })], truncated: true,
    });
    mockJira.fetchIssuesByKeys.mockResolvedValue([urgent]);
    const plan = { id: 'active', outgoingAccountId: alex.accountId, tickets: [{ issueKey: urgent.key, reassigned: true }] };
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: [plan, { ...plan, id: 'returned', reclaimedAt: '2026-01-01' }],
    });
    expect(await getContinuityDashboard()).toMatchObject({
      undocumented: 1, active: 1, historyCount: 2, partial: true, empty: false,
      studioUrl: 'https://demo.atlassian.net/jira/apps/app-id/env-id',
    });
    expect(mockHistory.hydratePlans).not.toHaveBeenCalled();
    expect(mockJira.fetchIssuesByKeys).toHaveBeenCalledTimes(1);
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
      .mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { status: 403 }));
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
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledTimes(2);
  });

  it('runs a 40-ticket handoff with four concurrent writers and no duplicate comments on resume', async () => {
    const issues = Array.from({ length: 40 }, (_, i) => makeIssue({ key: 'REL-' + (i + 1), id: String(1000 + i) }));
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce(issues);
    let concurrent = 0;
    let peak = 0;
    mockJira.reassignJiraIssue.mockImplementation(async (_key, _user, guard) => {
      peak = Math.max(peak, ++concurrent);
      await guard.onAccepted();
      await new Promise(resolve => setTimeout(resolve, 1));
      concurrent--;
    });
    const result = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: issues.map(issue => ({ issueKey: issue.key, newAssigneeAccountId: maya.accountId })),
    });
    expect(result.reassignedCount).toBe(40);
    expect(peak).toBe(4);
    await resumeBatchHandoff(result.id);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledTimes(40);
    expect(mockJira.postJiraComment).toHaveBeenCalledTimes(40);
    expect(new Set(mockJira.postJiraComment.mock.calls.map(([id]) => id)).size).toBe(40);
  });

  it('follows a moved ticket across History, acknowledgment and reclaim without trusting a reused key', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce([makeIssue()]);
    const plan = await executeBatchHandoff({ outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }] });
    expect(plan.tickets[0].issueId).toBe('101');
    const moved = makeIssue({ key: 'OPS-7', projectKey: 'OPS', assignee: maya });
    const reused = makeIssue({ id: '999', key: 'REL-1', assignee: maya });
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockHistory.getActiveIssuePlanId.mockResolvedValue(plan.id);
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({ plans: [plan] });
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce([reused]);
    expect((await listHandoffHistory())[0].tickets).toHaveLength(0);
    mockJira.fetchIssuesByKeys.mockResolvedValue([moved, reused]);
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({ plans: [plan] });
    expect((await listHandoffHistory())[0].tickets[0].currentIssueKey).toBe('OPS-7');
    const diff = await getWelcomeBackDiff(plan.id);
    expect(diff.tickets).toMatchObject([{ issueKey: 'OPS-7', canReclaim: true }]);
    mockJira.fetchSingleIssue.mockResolvedValue(moved);
    await acknowledgeTicketHandoff({ issueKey: 'OPS-7', planId: plan.id });
    expect(mockHistory.saveTicketAcknowledgment).toHaveBeenCalledWith(plan.id, expect.objectContaining({ issueKey: 'REL-1' }));
    mockJira.fetchIssueAssignment.mockResolvedValueOnce({ accountId: maya.accountId, done: false });
    const result = await reclaimHandoffTickets({ planId: plan.id, issueKeys: ['OPS-7'] });
    expect(result.reclaimedKeys).toEqual(['REL-1']);
    expect(mockJira.reassignJiraIssue).toHaveBeenLastCalledWith('101', alex.accountId, expect.objectContaining({ requireOpen: true }));
  });

  it('records legacy nested restoration only after Jira confirms a manual return to the original owner', async () => {
    const plan = {
      id: 'old', executedAt: '2026-12-01', executedByAccountId: alex.accountId, outgoingAccountId: alex.accountId,
      tickets: [{ issueKey: 'REL-1', reassigned: true, previousAssigneeAccountId: alex.accountId,
        newAssigneeAccountId: maya.accountId }],
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockHistory.getActiveIssuePlanId.mockResolvedValue('next');
    mockHistory.getRawHandoffPlanById.mockImplementation(async id => id === 'next' ? {
      id, executedAt: '2026-12-02', rolledBackIssueKeys: ['REL-1'], rolledBackAt: '2026-12-03',
      tickets: [{ issueKey: 'REL-1', reassigned: true, previousAssigneeAccountId: maya.accountId, newAssigneeAccountId: sam.accountId }],
    } : plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ assignee: maya })]);
    expect((await getWelcomeBackDiff(plan.id)).tickets[0]).toMatchObject({ manualRestore: true, canReclaim: false });
    const request = { planId: plan.id, issueKeys: ['REL-1'] };
    expect((await reclaimHandoffTickets(request)).failedKeys).toEqual(['REL-1']);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ assignee: alex })]);
    expect((await getWelcomeBackDiff(plan.id)).tickets[0]).toMatchObject({ manualRestore: true, canReclaim: true });
    mockJira.fetchIssueAssignment.mockResolvedValueOnce({ accountId: alex.accountId, done: false });
    expect((await reclaimHandoffTickets(request)).reclaimedKeys).toEqual(['REL-1']);
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
    expect(mockJira.postJiraComment).not.toHaveBeenCalled();
  });

  it('leaves manual changes unclaimed when the target matches an interrupted assignment', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue()]);
    mockJira.reassignJiraIssue.mockRejectedValueOnce(new Error('Lost connection'));
    await expect(executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    })).rejects.toThrow(/interrupted/);
    const [id] = storedPlans.keys();
    mockJira.fetchIssueAssignment.mockResolvedValueOnce({ accountId: maya.accountId, done: false });
    const resumed = await resumeBatchHandoff(id);
    expect(resumed.tickets[0]).toMatchObject({ reassigned: false, assignmentUnverified: true });
    expect(mockJira.postJiraComment).not.toHaveBeenCalled();
    expect(mockHistory.saveExecutionTicket.mock.calls.some(call => call[2])).toBe(false);
  });

  it('preserves the predecessor through execution and restores it on rollback', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue()]);
    mockHistory.getActiveIssuePlanId.mockResolvedValueOnce('prior');
    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    });
    expect(plan.tickets[0].previousPlanId).toBeUndefined();
    expect(storedPlans.get(plan.id)?.tickets[0].previousPlanId).toBe('prior');
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(storedPlans.get(plan.id));
    mockJira.fetchIssueAssignment.mockResolvedValueOnce({ accountId: maya.accountId, done: false });
    await rollbackHandoffPlan(plan.id, ['REL-1']);
    expect(mockHistory.restorePreviousIssuePlan).toHaveBeenCalledWith(plan.id, 'REL-1', 'prior', alex.accountId, '101');
  });

  it('reports unchecked links separately from confirmed gaps', async () => {
    mockJira.fetchOpenIssuesForUser.mockResolvedValueOnce({ issues: [
      makeIssue({ docsChecked: false }), makeIssue({ key: 'REL-2' }),
    ] });
    expect(await analyzeUserHandoff(alex.accountId, 'REL')).toMatchObject({
      uncheckedTicketCount: 1, tribalKnowledgeGapCount: 1,
    });
  });

  it('uses the newest Jira comment when a detail response includes only the first comments', async () => {
    const comment = { created: '2026-12-01', authorAccountId: maya.accountId, authorDisplayName: 'Maya', excerpt: 'old' };
    mockJira.fetchSingleIssue.mockResolvedValueOnce(makeIssue({ commentsTruncated: true, comments: [comment] }));
    mockJira.fetchLatestJiraComment.mockResolvedValueOnce({ ...comment, created: '2026-12-03', excerpt: 'update' });
    const { briefText } = await getTicketContinuityBrief('REL-1');
    expect(briefText).toContain('Latest Activity (Maya): "update"');
    expect(briefText).not.toContain('"old"');
  });

  it('ranks eligible profile backups before truncating each project dropdown', async () => {
    const others = Array.from({ length: 25 }, (_, i) => ({ accountId: 'other-' + i, displayName: 'Other ' + i }));
    mockJira.listAssignableUsers.mockImplementation(async project => project === 'OPS' ? [alex, maya] : [alex, ...others, maya]);
    mockJira.fetchOpenIssuesForUser.mockResolvedValueOnce({ issues: [makeIssue(), makeIssue({ key: 'OPS-1', projectKey: 'OPS' })] });
    const preview = await analyzeUserHandoff(alex.accountId);
    expect(preview.tickets.find(t => t.issue.projectKey === 'REL')?.recommendedReplacements).toHaveLength(20);
    expect(preview.rankedBackups?.map(user => user.accountId)).toEqual([maya.accountId]);
  });

  it('checks backup eligibility across every owned project and detects one active owner', async () => {
    const comments = [{ authorAccountId: maya.accountId, authorDisplayName: 'Maya', created: '2026-12-01', excerpt: 'Hi' }];
    mockJira.listAssignableUsers.mockImplementation(async project => project === 'OPS' ? [alex, sam] : [alex, maya, sam]);
    mockJira.fetchOpenIssuesForProject.mockResolvedValueOnce({ issues: [
      makeIssue({ comments }), makeIssue({ key: 'OPS-1', projectKey: 'OPS', comments }),
    ] });
    const report = await analyzeTeamBusFactor();
    expect(report.singleUserConcentration).toBe(true);
    expect(report.members.find(m => m.accountId === alex.accountId)?.topBackup).toBeUndefined();
    mockJira.listAssignableUsers.mockResolvedValue([alex]);
    mockJira.fetchOpenIssuesForProject.mockResolvedValueOnce({ issues: [makeIssue({ assignee: undefined })] });
    expect((await analyzeTeamBusFactor('REL')).singleUserConcentration).toBe(false);
  });

  it('counts confirmed documentation gaps beyond the member detail cap', async () => {
    const issues = Array.from({ length: 13 }, (_, i) => makeIssue({
      key: 'REL-' + (i + 1), assignee: { accountId: 'owner-' + i, displayName: 'Owner ' + i },
    }));
    mockJira.fetchOpenIssuesForProject.mockResolvedValueOnce({ issues });
    expect(await analyzeTeamBusFactor('REL')).toMatchObject({
      totalUndocumentedTickets: 13, scannedMemberCount: 12, membersTruncated: true,
    });
  });

  it('resumes a confirmed Jira write after the follow-up read fails and posts the brief once', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue()]);
    let currentAssignee = alex.accountId;
    mockJira.fetchIssueAssignment.mockImplementation(async () => ({ accountId: currentAssignee, done: false }));
    mockJira.reassignJiraIssue.mockImplementationOnce(async (_key, _user, guard) => {
      expect(mockHistory.savePendingHandoff).toHaveBeenCalledOnce();
      await guard.onAccepted();
      currentAssignee = maya.accountId;
      throw new Error('Lost the Jira confirmation read');
    });

    await expect(executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    })).rejects.toThrow(/Handoff interrupted/);
    const [planId] = storedPlans.keys();
    expect(storedPlans.get(planId)?.pendingExecution).toBeDefined();

    const receipt = executionTickets.get(`${planId}:REL-1`)!;
    receipt.brief = 'Leave Window: 2026-12-15 to 2026-12-23\n' + receipt.brief;
    expect(receipt.assignmentAccepted).toBe(true);
    mockJira.postJiraComment.mockRejectedValueOnce(new Error('Lost the Jira comment response'));
    await expect(resumeBatchHandoff(planId)).rejects.toThrow(/Handoff interrupted/);
    mockJira.hasHandoffComment.mockResolvedValueOnce(true);
    const resumed = await resumeBatchHandoff(planId);
    expect(resumed.tickets[0]).toMatchObject({ reassigned: true, commentPosted: true, previousAssigneeAccountId: alex.accountId });
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledOnce();
    expect(mockJira.postJiraComment).toHaveBeenCalledOnce();
    expect(mockJira.postJiraComment.mock.calls[0][1]).not.toContain('2026-12-15');
    expect(storedPlans.get(planId)?.pendingExecution).toBeUndefined();
  });

  it('pauses a batch before starting the next Jira write and resumes the stored plan', async () => {
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue()]);
    remainingTime.mockReturnValue(5_000);
    const paused = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId }],
    });
    expect(paused).toMatchObject({ executionPending: true, reassignedCount: 0 });
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
    remainingTime.mockReturnValue(25_000);
    await expect(resumeBatchHandoff(paused.id)).resolves.toMatchObject({ reassignedCount: 1 });
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledOnce();
  });

  it('finds unfinished work beyond recent history and only returns the executor’s summary', async () => {
    const pending = {
      id: 'older', executedByAccountId: alex.accountId, outgoingDisplayName: alex.displayName,
      executedAt: '2026-12-01T00:00:00Z', totalTickets: 2, pendingExecution: { tickets: [] }, notes: 'private',
    };
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({
      plans: Array.from({ length: 50 }, (_, i) => ({ id: String(i), executedByAccountId: alex.accountId })),
      nextCursor: 'older-page',
    }).mockResolvedValueOnce({ plans: [
      { ...pending, id: 'closed', rolledBackAt: '2026-12-02T00:00:00Z' },
      pending, { ...pending, id: 'other', executedByAccountId: maya.accountId },
      { ...pending, id: 'dossier', pendingExecution: undefined, pendingDossierSpaceId: '42' },
    ] });
    const page = await listPendingHandoffs();
    expect(page.plans).toEqual([]);
    const next = await listPendingHandoffs(page.nextCursor);
    expect(mockHistory.queryHandoffPlans).toHaveBeenLastCalledWith({
      cursor: 'older-page', limit: 50, requireStorage: true,
    });
    expect(next.plans.map(plan => plan.id)).toEqual(['older', 'dossier']);
    expect(next.plans[0]).not.toHaveProperty('notes');
    expect(next.plans[0]).not.toHaveProperty('pendingExecution');
  });

  it('does not retry dossier publication for an already closed handoff', async () => {
    mockHistory.getRawHandoffPlanById.mockResolvedValueOnce({
      id: 'old', executedByAccountId: alex.accountId, pendingDossierSpaceId: '42', reclaimedAt: '2026-12-01',
    });
    await expect(resumeHandoffSummary('old')).rejects.toThrow(/already closed/);
    expect(mockConfluence.publishConfluenceHandoffDossier).not.toHaveBeenCalled();
  });

  it('reports all rejected assignments after resume without returning ticket details', async () => {
    const ticket = { issueKey: 'REL-1', finished: true, reassigned: false, error: 'Rejected' };
    mockHistory.getRawHandoffPlanById.mockResolvedValueOnce({
      id: 'pending', executedByAccountId: alex.accountId, notes: 'private', pendingExecution: { tickets: [ticket] },
    });
    const result = await resumeHandoffSummary('pending');
    expect(result).toMatchObject({ reassignedCount: 0, failedAssignments: 1, failedComments: 0, unverified: 0 });
    expect(result).not.toHaveProperty('tickets');
    expect(result).not.toHaveProperty('notes');
    expect(mockHistory.discardPendingHandoff).toHaveBeenCalledOnce();
  });

  it('counts unverified writes separately from failed assignments and comments', async () => {
    mockHistory.getRawHandoffPlanById.mockResolvedValueOnce({
      id: 'done', executedByAccountId: alex.accountId, reassignedCount: 1,
      tickets: [{ reassigned: true, commentPosted: false }, { reassigned: false, assignmentUnverified: true }],
    });
    expect(await resumeHandoffSummary('done')).toMatchObject({
      reassignedCount: 1, failedAssignments: 0, failedComments: 1, unverified: 1,
    });
  });

  it('restores only confirmed tickets and keeps a partially visible plan open', async () => {
    const plan = {
      id: 'limited', executedByAccountId: alex.accountId, outgoingAccountId: alex.accountId,
      tickets: ['REL-1', 'REL-2'].map(issueKey => ({
        issueKey, reassigned: true, previousAssigneeAccountId: alex.accountId, newAssigneeAccountId: maya.accountId,
      })),
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssueAssignment.mockResolvedValue({ accountId: maya.accountId, done: false });
    const result = await rollbackHandoffPlan(plan.id, ['rel-1', 'REL-1', 'REL-99']);
    expect(result).toMatchObject({ partial: true, revertedKeys: ['REL-1'], failedKeys: [] });
    expect(mockJira.fetchIssueAssignment).toHaveBeenCalledExactlyOnceWith('REL-1');
    expect(storedPlans.get(plan.id)?.rolledBackAt).toBeUndefined();
    expect(storedPlans.get(plan.id)?.rolledBackIssueKeys).toEqual(['REL-1']);
  });

  it('skips a newer assignee and restores a previously unassigned issue during rollback', async () => {
    const ticket = {
      issueKey: 'REL-1', summary: 'Issue', riskLevel: 'Low', riskScore: 5,
      newAssigneeAccountId: maya.accountId, newAssigneeDisplayName: maya.displayName,
      previousAssigneeAccountId: null, reassigned: true, commentPosted: true,
    } as const;
    const plan: ExecutedHandoffPlan = {
      id: 'plan-conflict', executedAt: new Date().toISOString(), executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId, outgoingDisplayName: alex.displayName, totalTickets: 3,
      reassignedCount: 3, criticalOrHighRiskCount: 0, tribalKnowledgeGapCount: 0, twgIngested: false,
      tickets: [ticket, { ...ticket, issueKey: 'REL-2' }, { ...ticket, issueKey: 'REL-3' }],
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockHistory.getActiveIssuePlanId.mockImplementation(async (key: string) => key === 'REL-3' ? 'newer-plan' : plan.id);
    mockJira.fetchIssueAssignment.mockImplementation(async (issueKey: string) => ({
      accountId: issueKey === 'REL-1' ? sam.accountId : maya.accountId,
      done: false,
    }));

    const result = await rollbackHandoffPlan(plan.id, plan.tickets.map(ticket => ticket.issueKey));
    expect(result.failedKeys).toEqual(expect.arrayContaining([
      { issueKey: 'REL-1', error: expect.stringContaining('assignee changed') },
      { issueKey: 'REL-3', error: expect.stringContaining('no longer owns') },
    ]));
    expect(result.revertedKeys).toEqual(['REL-2']);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledExactlyOnceWith('REL-2', null, { expectedAssigneeAccountId: maya.accountId, requireOpen: false });
  });

  it.each(['rollback', 'reclaim'] as const)('saves partial %s progress before the Forge deadline', async (operation) => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-time-budget',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 2,
      reassignedCount: 2,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: ['REL-1', 'REL-2'].map((issueKey) => ({
        issueKey,
        summary: 'Handed-off issue',
        riskLevel: 'Low',
        riskScore: 5,
        previousAssigneeAccountId: alex.accountId,
        newAssigneeAccountId: maya.accountId,
        newAssigneeDisplayName: maya.displayName,
        reassigned: true,
        commentPosted: true,
      })),
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue(plan.tickets.map((ticket) =>
      makeIssue({ key: ticket.issueKey, assignee: maya })
    ));
    remainingTime.mockReturnValueOnce(10_000).mockReturnValue(5_000);

    if (operation === 'rollback') {
      await expect(rollbackHandoffPlan(plan.id, plan.tickets.map(ticket => ticket.issueKey))).resolves.toMatchObject({
        revertedKeys: ['REL-1'],
        failedKeys: [{ issueKey: 'REL-2', error: expect.stringContaining('paused') }],
        partial: true,
      });
    } else {
      await expect(reclaimHandoffTickets({ planId: plan.id, issueKeys: ['REL-1', 'REL-2'] })).resolves.toMatchObject({
        reclaimedKeys: ['REL-1'],
        failedKeys: ['REL-2'],
      });
    }
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledTimes(1);
    expect(mockTwg.ingestHandoffPlansToTeamworkGraph).not.toHaveBeenCalled();
    const saved = storedPlans.get(plan.id);
    expect(saved?.[operation === 'rollback' ? 'rolledBackIssueKeys' : 'reclaimedIssueKeys']).toEqual(['REL-1']);
    expect(saved?.rolledBackAt).toBeUndefined();
    expect(saved?.reclaimedAt).toBeUndefined();

    mockHistory.getHandoffPlanById.mockResolvedValue(saved);
    remainingTime.mockReturnValue(25_000);
    if (operation === 'rollback') {
      await expect(rollbackHandoffPlan(plan.id, plan.tickets.map(ticket => ticket.issueKey))).resolves.toMatchObject({
        revertedKeys: ['REL-2'],
        partial: false,
      });
    } else {
      await expect(reclaimHandoffTickets({ planId: plan.id, issueKeys: ['REL-2'] })).resolves.toMatchObject({
        reclaimedKeys: ['REL-2'],
        failedKeys: [],
      });
    }
    expect(mockJira.reassignJiraIssue.mock.calls.map(([issueKey]) => issueKey)).toEqual(['REL-1', 'REL-2']);
    expect(storedPlans.get(plan.id)?.[operation === 'rollback' ? 'rolledBackAt' : 'reclaimedAt']).toBeDefined();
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

  it('reconciles a newly created mitigation task on a repeat submission', async () => {
    mockJira.findOpenContinuityGapTask.mockImplementation(async (_project, _account, issueId) =>
      issueId === 12345 ? { key: 'REL-88', summary: 'Close documentation gaps' } : null
    );
    mockJira.createContinuityGapJiraTask.mockResolvedValue({ id: 12345, key: 'REL-88' });
    const input = {
      projectKey: 'REL',
      targetAccountId: alex.accountId,
      targetDisplayName: alex.displayName,
      assigneeAccountId: maya.accountId,
      summary: 'Close documentation gaps',
      undocumentedTicketKeys: ['REL-1'],
      soloDocTitles: [],
    };

    await expect(createContinuityGapMitigationTask(input)).resolves.toMatchObject({ created: true, issueKey: 'REL-88' });
    await expect(createContinuityGapMitigationTask({ ...input, projectKey: 'rel' })).resolves.toMatchObject({
      created: false,
      duplicateFound: true,
      issueKey: 'REL-88',
    });
    expect(mockJira.createContinuityGapJiraTask).toHaveBeenCalledTimes(1);
  });

  it.each(['lost Jira response', 'failed receipt write'])(
    'recovers mitigation task creation after a %s without submitting another POST',
    async (failure) => {
      const input = {
        projectKey: 'REL',
        targetAccountId: alex.accountId,
        targetDisplayName: alex.displayName,
        assigneeAccountId: maya.accountId,
        summary: 'Close documentation gaps',
        undocumentedTicketKeys: [],
        soloDocTitles: [],
      };
      mockJira.createContinuityGapJiraTask.mockImplementationOnce(async ({ requestLabel }) => {
        expect([...mitigationTasks.values()]).toEqual([{ requestLabel }]);
        if (failure === 'lost Jira response') throw new Error('Jira response lost');
        setMitigationTask.mockRejectedValueOnce(new Error('KVS write failed'));
        return { id: 12345, key: 'REL-88' };
      });

      const initial = createContinuityGapMitigationTask(input);
      if (failure === 'lost Jira response') await expect(initial).rejects.toThrow(/could not confirm task creation/);
      else await expect(initial).resolves.toMatchObject({ created: true });

      await expect(createContinuityGapMitigationTask(input)).rejects.toThrow(/could not verify the earlier Jira request/);
      mockJira.findContinuityGapTaskByRequest.mockResolvedValueOnce({
        id: 12345, key: 'REL-88', summary: input.summary,
      });
      await expect(createContinuityGapMitigationTask(input)).resolves.toMatchObject({
        duplicateFound: true, issueKey: 'REL-88',
      });
      const { requestLabel } = mockJira.createContinuityGapJiraTask.mock.calls[0][0];
      expect(mockJira.findContinuityGapTaskByRequest).toHaveBeenCalledWith(requestLabel);
      expect(mockJira.createContinuityGapJiraTask).toHaveBeenCalledTimes(1);
      expect([...mitigationTasks.values()]).toEqual([12345]);
    }
  );

  it.each([400, 429])('allows another mitigation submission after Jira rejects the first request (%i)', async status => {
    const input = {
      projectKey: 'REL',
      targetAccountId: alex.accountId,
      targetDisplayName: alex.displayName,
      assigneeAccountId: maya.accountId,
      summary: 'Close documentation gaps',
      undocumentedTicketKeys: [],
      soloDocTitles: [],
    };
    mockJira.createContinuityGapJiraTask
      .mockRejectedValueOnce(Object.assign(new Error('Jira rejected the request'), { status }))
      .mockResolvedValueOnce({ id: 12345, key: 'REL-88' });
    await expect(createContinuityGapMitigationTask(input)).rejects.toThrow('Jira rejected the request');
    expect(mitigationTasks.size).toBe(0);
    await expect(createContinuityGapMitigationTask(input)).resolves.toMatchObject({ created: true });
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
        commentsTruncated: true,
      }),
    ]);
    const latestComment = {
      authorAccountId: 'acc-maya',
      authorDisplayName: 'Maya Chen',
      created: '2026-12-05T12:00:00Z',
      excerpt: 'Waiting on legal review',
    };
    mockJira.fetchJiraCommentsSince.mockResolvedValueOnce({ partial: false, comments: [
      latestComment,
      { ...latestComment, created: '2026-12-02T12:00:00Z', excerpt: 'Read the handoff' },
      { ...latestComment, batonPlanId: savedPlan.id, excerpt: 'Original Baton brief' },
    ] });
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const diff = await getWelcomeBackDiff('plan-1');
    expect(diff.resolvedCount).toBe(1);
    expect(diff.stillOpenCount).toBe(1);
    expect(diff.totalNewComments).toBe(2);
    expect(diff.tickets[1].latestCommentExcerpt).toBe(latestComment.excerpt);
    expect(mockJira.fetchJiraCommentsSince).toHaveBeenCalledExactlyOnceWith('REL-2', Date.parse(savedPlan.executedAt), expect.any(Function));
    expect(mockJira.fetchIssuesByKeys).toHaveBeenCalledTimes(1);
    expect(mockJira.fetchSingleIssue).not.toHaveBeenCalled();

    mockJira.fetchIssuesByKeys.mockRejectedValueOnce(new Error('Jira temporarily unavailable'));
    await expect(getWelcomeBackDiff('plan-1')).rejects.toThrow('Jira temporarily unavailable');

    mockJira.fetchIssueAssignment.mockImplementation(async (key: string) => ({
      accountId: maya.accountId,
      done: key === 'REL-1',
    }));
    const reclaim = await reclaimHandoffTickets({ planId: 'plan-1' });
    expect(reclaim.reclaimedKeys).toEqual(['REL-2']);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', 'acc-alex', expect.objectContaining({ expectedAssigneeAccountId: maya.accountId }));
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
    expect(alexRow?.topBackup?.score).toBeGreaterThanOrEqual(STRONG_BACKUP_SCORE_THRESHOLD);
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
          previousAssigneeAccountId: alex.accountId,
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
    mockJira.reassignJiraIssue.mockRejectedValue(Object.assign(new Error('403 Forbidden'), { status: 403 }));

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
    const [draftId] = mockHistory.saveDossierDraft.mock.calls[0];
    expect(mockConfluence.publishConfluenceHandoffDossier).toHaveBeenCalledWith(expect.objectContaining({
      studioUrl: `https://demo.atlassian.net/jira/apps/app-id/env-id?dossierDraft=${draftId}`,
    }));
  });

  it('tells Rovo to reopen a closed Jira issue before preparing a handoff', async () => {
    mockJira.fetchSingleIssue.mockResolvedValueOnce(makeIssue({ statusCategory: 'done' }));
    const result = await executeTicketHandoffAction({ issueKey: 'REL-1', newAssigneeAccountId: maya.accountId });
    expect(result).toEqual({ error: 'This ticket is closed. Reopen it in Jira before preparing a handoff.' });
    expect(mockHistory.saveRovoHandoffDraft).not.toHaveBeenCalled();
  });

  it.each(['', 'invalid'])('does not invent a contributor or a fresh edit for an unknown date (%s)', async lastUpdated => {
    mockConfluence.fetchConfluencePageDetailsById.mockResolvedValueOnce({
      pageId: '5001', title: 'Partial', lastUpdated, contributors: [],
    });
    expect(await getConfluencePageContinuity('5001')).toMatchObject({
      busFactor: null, isSoloMaintained: null, daysSinceUpdated: null, isStale: null,
    });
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
      '101',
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
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [], nextCursor: undefined });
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
    expect(res.skippedIssueKeys).toEqual(['REL-11', 'REL-12']);
    expect(mockJira.getSiteBaseUrl).toHaveBeenCalledTimes(1);
  });

  it('keeps leave dates in the plan and excludes them from Jira and Confluence', async () => {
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
      '101',
      expect.not.stringMatching(/2026-12-15|2026-12-23|Leave Window/)
    );
    expect(mockConfluence.publishConfluenceHandoffDossier).toHaveBeenCalledWith(
      { spaceId: 'space-1', titleSuffix: plan.id, studioUrl: `https://demo.atlassian.net/jira/apps/app-id/env-id?dossierPlan=${plan.id}` }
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(activePlan);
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

    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce({
      ...activePlan, acknowledgments: { 'REL-1': ackRes.acknowledgment },
    });
    const repeat = await acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: activePlan.id });
    expect(repeat.acknowledgment).toEqual(ackRes.acknowledgment);
    expect(mockHistory.saveTicketAcknowledgment).toHaveBeenCalledOnce();
    expect(mockTwg.ingestHandoffPlansToTeamworkGraph).toHaveBeenCalledOnce();

    // Unauthorized user (Sam is not the incoming assignee of REL-1, nor executor/outgoing) is rejected
    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(activePlan);
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: 'plan-ack-1' })
    ).rejects.toThrow(/Only the assigned backup owner/i);

    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockHistory.getHandoffPlanById.mockResolvedValue(activePlan);
    mockHistory.getActiveIssuePlanId.mockResolvedValueOnce('plan-newer');
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: activePlan.id })
    ).rejects.toThrow(/no longer current/);

    mockJira.fetchSingleIssue.mockResolvedValue(makeIssue({ key: 'REL-1', assignee: sam }));
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: activePlan.id })
    ).rejects.toThrow(/no longer current/);
    expect((await getTicketContinuityBrief('REL-1')).activeHandoff).toBeUndefined();
    expect(mockHistory.saveTicketAcknowledgment).toHaveBeenCalledOnce();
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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

    mockJira.postJiraComment.mockRejectedValueOnce(new Error('Comment denied'));
    const fullRollback = await rollbackHandoffPlan('plan-undo-1', ['REL-1', 'REL-2']);
    expect(fullRollback.unconfirmedCommentKeys).toEqual(['REL-1']);
    expect(fullRollback.partial).toBe(false);
    expect(fullRollback.revertedKeys).toEqual(['REL-1', 'REL-2']);
    expect(fullRollback.failedKeys).toEqual([]);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-1', alex.accountId, expect.objectContaining({ expectedAssigneeAccountId: maya.accountId }));
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', alex.accountId, { expectedAssigneeAccountId: sam.accountId, requireOpen: false });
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

    // Partial failure persists rolledBackIssueKeys without setting rolledBackAt so retry only reverts remaining keys
    vi.clearAllMocks();
    storedPlans.delete(plan.id);
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Issue locked'));
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const partialRollback = await rollbackHandoffPlan('plan-undo-1', ['REL-1', 'REL-2']);
    expect(partialRollback.partial).toBe(true);
    expect(partialRollback.revertedKeys).toEqual(['REL-1']);
    expect(partialRollback.failedKeys).toEqual([{ issueKey: 'REL-2', error: 'Issue locked' }]);
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledTimes(1);
    const savedPartial = mockHistory.saveHandoffPlan.mock.calls[0][0] as ExecutedHandoffPlan;
    expect(savedPartial.id).toBe('plan-undo-1');
    expect(savedPartial.rolledBackIssueKeys).toEqual(['REL-1']);
    expect(savedPartial.rolledBackAt).toBeUndefined();

    // Retry after partial rollback only attempts REL-2, normalizes prior rolledBackIssueKeys, and stamps rolledBackAt once complete
    const partiallySavedPlan: ExecutedHandoffPlan = {
      ...plan,
      rolledBackIssueKeys: [' rel-1 '],
    };
    vi.clearAllMocks();
    mockHistory.getHandoffPlanById.mockResolvedValue(partiallySavedPlan);
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const retryRollback = await rollbackHandoffPlan('plan-undo-1', ['REL-1', 'REL-2']);
    expect(retryRollback.partial).toBe(false);
    expect(retryRollback.revertedKeys).toEqual(['REL-2']);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledTimes(1);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', alex.accountId, { expectedAssigneeAccountId: sam.accountId, requireOpen: false });
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-undo-1',
        rolledBackIssueKeys: ['REL-1', 'REL-2'],
        rolledBackByAccountId: maya.accountId,
      })
    );
    expect(mockHistory.saveHandoffPlan.mock.calls[0][0].rolledBackAt).toBeDefined();

    // Also skips already-reclaimed tickets during rollback
    vi.clearAllMocks();
    mockHistory.getHandoffPlanById.mockResolvedValue({
      ...plan,
      reclaimedIssueKeys: ['REL-1'],
    });
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const skipReclaimedRollback = await rollbackHandoffPlan('plan-undo-1', ['REL-1', 'REL-2']);
    expect(skipReclaimedRollback.revertedKeys).toEqual(['REL-2']);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledTimes(1);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledWith('REL-2', alex.accountId, { expectedAssigneeAccountId: sam.accountId, requireOpen: false });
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
          previousAssigneeAccountId: alex.accountId,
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
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: [privateHrPlan, publicRelPlan],
      nextCursor: undefined,
    });
    mockHistory.getHandoffPlanById.mockResolvedValue(privateHrPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);

    const visible = await listHandoffHistory(10);
    expect(visible.map((p) => p.id)).toEqual(['plan-rel-1']);

    await expect(getWelcomeBackDiff('plan-hr-1')).rejects.toThrow(/do not have permission/i);
  });

  it('uses the Jira project to rank eligible backups in an all-project preview', async () => {
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-1', projectKey: 'REL' }), makeIssue({ key: 'OPS-1', projectKey: 'OPS' })],
      truncated: false,
    });
    mockJira.listAssignableUsers.mockImplementation(async (projectKey?: string) => {
      if (projectKey === 'REL') return [alex, maya];
      if (projectKey === 'OPS') return [alex, sam];
      return [alex, maya, sam];
    });
    const preview = await analyzeUserHandoff(alex.accountId);
    expect(preview.tickets.find((ticket) => ticket.issue.key === 'REL-1')?.defaultReplacementAccountId).toBe(maya.accountId);
    expect(preview.tickets.find((ticket) => ticket.issue.key === 'OPS-1')?.defaultReplacementAccountId).toBe(sam.accountId);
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
    expect(storedPlans.get(plan.id)?.pendingDossierSpaceId).toBe('space-denied');
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({ plans: [storedPlans.get(plan.id)] });
    const [visible] = await listHandoffHistory();
    expect(visible.dossierPending).toBe(true);
    expect(visible.executionPending).toBeFalsy();
    expect(visible.reassignedCount).toBe(1);

    mockConfluence.publishConfluenceHandoffDossier.mockResolvedValueOnce({
      id: '123', url: 'https://demo.atlassian.net/wiki/pages/123', title: 'Dossier',
    });
    const resumed = await resumeBatchHandoff(plan.id);
    expect(resumed.confluenceDossierUrl).toBe('https://demo.atlassian.net/wiki/pages/123');
    expect(resumed.pendingDossierSpaceId).toBeUndefined();
    expect(mockConfluence.publishConfluenceHandoffDossier).toHaveBeenLastCalledWith(
      expect.objectContaining({ recoverExisting: true, titleSuffix: plan.id })
    );
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledOnce();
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
          previousAssigneeAccountId: alex.accountId,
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

    await expect(rollbackHandoffPlan('plan-authz-1', ['REL-1', 'REL-2'])).rejects.toThrow(
      /Only the handoff coordinator or outgoing owner/i
    );
    await expect(reclaimHandoffTickets({ planId: 'plan-authz-1' })).rejects.toThrow(
      /Only the outgoing owner .* or handoff coordinator/i
    );
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();
  });

  it('removes restricted tickets from history and Welcome Back even for project viewers', async () => {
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
          previousAssigneeAccountId: alex.accountId,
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
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [plan], nextCursor: undefined });
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([]); // Hidden by Issue Security Level

    const history = await listHandoffHistory(10);
    expect(history).toEqual([]);

    const diff = await getWelcomeBackDiff('plan-redact-1');
    expect(diff.tickets).toEqual([]);
    expect(diff.stillOpenCount).toBe(0);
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
    mockJira.reassignJiraIssue.mockRejectedValue(Object.assign(new Error('403 Forbidden'), { status: 403 }));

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

  it('keeps reclaim partial when Jira cannot confirm a missing issue', async () => {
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
    mockJira.fetchIssueAssignment.mockImplementation(async (key: string) => {
      if (key === 'REL-DELETED') throw new Error('Jira issue unavailable');
      return { accountId: maya.accountId, done: false };
    });
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const res = await reclaimHandoffTickets({ planId: 'plan-deleted-ticket' });
    expect(res.reclaimedKeys).toEqual(['REL-1']);
    expect(res.failedKeys).toEqual(['REL-DELETED']);
    expect(mockJira.listJiraProjects).not.toHaveBeenCalled();
    const saved = mockHistory.saveHandoffPlan.mock.calls[0][0];
    expect(saved.reclaimedAt).toBeUndefined();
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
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
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: false,
          commentPosted: false,
          error: 'Permission denied',
        },
      ],
    });

    await expect(rollbackHandoffPlan('plan-reclaimed', ['REL-1', 'REL-2'])).rejects.toThrow(/already reclaimed/i);
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-2', planId: 'plan-reclaimed' })
    ).rejects.toThrow(/was not reassigned/i);
  });

  it('getWelcomeBackDiff skips rolled-back and reclaimed plans when no planId is provided', async () => {
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.findLatestActivePlanForUser.mockResolvedValue(undefined);
    const page = {
      nextCursor: undefined,
      plans: [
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
              previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
              reassigned: true,
              commentPosted: true,
            },
          ],
        },
      ],
    } satisfies HandoffPlanPage;
    mockHistory.queryHandoffPlans.mockResolvedValueOnce({
      plans: Array.from({ length: 50 }, (_, i) => ({
        ...page.plans[1], id: 'other-' + i, outgoingAccountId: sam.accountId,
      })),
      nextCursor: 'older',
    }).mockResolvedValueOnce(page);
    mockHistory.getHandoffPlanById.mockImplementation(async (id: string) => page.plans.find((plan) => plan.id === id));
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: maya })]);

    const diff = await getWelcomeBackDiff();
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(2);
    expect(diff.planId).toBe('plan-active');
    expect(diff.reclaimableCount).toBe(1);
    expect(diff.isFullyReclaimed).toBe(false);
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
    expect('users' in res).toBe(false);
    expect(mockJira.listAssignableUsers).not.toHaveBeenCalled();
  });

  it('getWelcomeBackDiff marks alreadyReclaimed tickets and computes reclaimableCount excluding done, reclaimed, and restricted issues', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-wb-reclaim',
      executedAt: '2026-12-01T00:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 4,
      reassignedCount: 4,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      reclaimedIssueKeys: ['REL-2'],
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Done ticket',
          riskLevel: 'Low',
          riskScore: 10,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Already reclaimed',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-3',
          summary: 'Still reclaimable',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-4',
          summary: 'Restricted/deleted',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([
      makeIssue({ key: 'REL-1', status: 'Done', statusCategory: 'done', assignee: maya }),
      makeIssue({ key: 'REL-2', status: 'In Progress', statusCategory: 'indeterminate', assignee: alex }),
      makeIssue({ key: 'REL-3', status: 'In Progress', statusCategory: 'indeterminate', assignee: sam }),
      // REL-4 intentionally omitted (restricted/deleted)
    ]);

    const diff = await getWelcomeBackDiff('plan-wb-reclaim');
    expect(diff.resolvedCount).toBe(1);
    expect(diff.stillOpenCount).toBe(2);
    expect(diff.reclaimableCount).toBe(1);
    expect(diff.isFullyReclaimed).toBe(false);
    expect(diff.tickets.find((t) => t.issueKey === 'REL-2')?.alreadyReclaimed).toBe(true);
    expect(diff.tickets.find((t) => t.issueKey === 'REL-3')?.alreadyReclaimed).toBe(false);
    expect(diff.canComplete).toBe(false);

    mockHistory.getActiveIssuePlanId.mockResolvedValueOnce('plan-newer');
    const superseded = await getWelcomeBackDiff('plan-wb-reclaim');
    expect(superseded.reclaimableCount).toBe(0);
    expect(superseded.canComplete).toBe(false);

    mockHistory.getHandoffPlanById.mockResolvedValueOnce({
      ...plan,
      tickets: plan.tickets.map((ticket) => ({ ...ticket, previousAssigneeAccountId: undefined })),
    });
    expect((await getWelcomeBackDiff('plan-wb-reclaim')).reclaimableCount).toBe(0);

    await expect(reclaimHandoffTickets({ planId: plan.id, issueKeys: [] })).rejects.toThrow(/still need review/);
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();

    mockJira.fetchIssuesByKeys.mockResolvedValueOnce([
      makeIssue({ key: 'REL-3', assignee: alex }),
    ]);
    const interruptedRestore = await getWelcomeBackDiff(plan.id);
    expect(interruptedRestore.reclaimableCount).toBe(1);

    const resolvedIssues = ['REL-1', 'REL-3', 'REL-4'].map((key) =>
      makeIssue({ key, status: 'Done', statusCategory: 'done' })
    );
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce(resolvedIssues);
    expect((await getWelcomeBackDiff(plan.id)).canComplete).toBe(true);
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce(resolvedIssues);
    mockJira.fetchIssueAssignment.mockResolvedValue({ accountId: maya.accountId, done: false });
    await expect(reclaimHandoffTickets({ planId: plan.id, issueKeys: [] })).rejects.toThrow(/still need review/);
    expect(mockHistory.saveHandoffPlan).not.toHaveBeenCalled();

    mockJira.fetchIssuesByKeys.mockResolvedValueOnce(resolvedIssues);
    mockJira.fetchIssueAssignment.mockResolvedValue({ accountId: maya.accountId, done: true });
    await expect(reclaimHandoffTickets({ planId: plan.id, issueKeys: [] })).resolves.toMatchObject({ reclaimedKeys: [] });
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(expect.objectContaining({ reclaimedAt: expect.any(String) }));
    expect(mockJira.reassignJiraIssue).not.toHaveBeenCalled();

    // Partially rolled-back tickets must also be excluded from reclaimableCount
    mockHistory.getHandoffPlanById.mockResolvedValue({
      ...plan,
      rolledBackIssueKeys: ['rel-3'],
    });
    const afterPartialRollback = await getWelcomeBackDiff('plan-wb-reclaim');
    expect(afterPartialRollback.reclaimableCount).toBe(0);
    expect(afterPartialRollback.isFullyReclaimed).toBe(false);

    // When plan.reclaimedAt is stamped, all tickets are marked alreadyReclaimed and reclaimableCount is 0
    mockHistory.getHandoffPlanById.mockResolvedValue({
      ...plan,
      reclaimedAt: '2026-12-09T00:00:00Z',
    });
    const fullDiff = await getWelcomeBackDiff('plan-wb-reclaim');
    expect(fullDiff.isFullyReclaimed).toBe(true);
    expect(fullDiff.reclaimableCount).toBe(0);
    expect(fullDiff.tickets.every((t) => t.alreadyReclaimed)).toBe(true);
  });

  it('getWelcomeBackDiff uses O(1) findLatestActivePlanForUser when no planId is passed', async () => {
    const userPlan: ExecutedHandoffPlan = {
      id: 'plan-direct-user',
      executedAt: '2026-11-01T00:00:00Z',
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
          summary: 'Open ticket',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.findLatestActivePlanForUser.mockResolvedValue(userPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: maya })]);

    const diff = await getWelcomeBackDiff();
    expect(diff.planId).toBe('plan-direct-user');
    expect(mockHistory.findLatestActivePlanForUser).toHaveBeenCalledWith(alex.accountId);
    expect(mockHistory.queryHandoffPlans).not.toHaveBeenCalled();
  });

  it('normalizes lowercase issue keys in brief, single handoff, batch handoff, ack, and reclaim', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-lower',
      executedAt: '2026-12-10T08:00:00Z',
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
          summary: 'Enterprise Renewal',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockJira.fetchSingleIssue.mockResolvedValue(makeIssue({ key: 'REL-1', assignee: maya }));
    mockHistory.findLatestActivePlanForIssue.mockResolvedValue(plan);
    const brief = await getTicketContinuityBrief(' rel-1 ', { includeRecommendations: false });
    expect(mockHistory.findLatestActivePlanForIssue).toHaveBeenCalledWith('REL-1', '101');
    expect(brief.activeHandoff?.planId).toBe('plan-lower');

    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(plan);
    const ack = await acknowledgeTicketHandoff({ issueKey: 'rel-1' });
    expect(ack.issueKey).toBe('REL-1');

    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: maya })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockRejectedValueOnce(new Error('Comment denied'));
    const reclaim = await reclaimHandoffTickets({ planId: 'plan-lower', issueKeys: ['rel-1'] });
    expect(reclaim.unconfirmedCommentKeys).toEqual(['REL-1']);
    expect(reclaim.reclaimedKeys).toEqual(['REL-1']);

    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: alex })]);
    const batch = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      projectKey: 'REL',
      assignments: [{ issueKey: 'rel-1', newAssigneeAccountId: maya.accountId }],
    });
    expect(batch.reassignedCount).toBe(1);
    expect(batch.tickets[0].issueKey).toBe('REL-1');
  });

  it('paginates across hidden-project KVS pages and hydrates acks only on the final visible slice', async () => {
    const makePrivatePlan = (id: string): ExecutedHandoffPlan => ({
      id,
      executedAt: '2026-12-10T10:00:00Z',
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
          summary: 'Private HR',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-hr-backup',
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: 'HR Backup',
          reassigned: true,
          commentPosted: true,
        },
      ],
    });
    const visiblePlan: ExecutedHandoffPlan = {
      ...makePrivatePlan('plan-rel-page2'),
      projectKey: 'REL',
      tickets: [
        {
          ...makePrivatePlan('plan-rel-page2').tickets[0],
          issueKey: 'REL-99',
        },
      ],
    };

    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockConfluence.listConfluenceSpaces.mockResolvedValue({ available: true, spaces: [] });
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-99' })]);
    mockHistory.queryHandoffPlans
      .mockResolvedValueOnce({ plans: [makePrivatePlan('plan-hr-1')], nextCursor: '50' })
      .mockResolvedValueOnce({ plans: [visiblePlan], nextCursor: undefined });

    const visible = await listHandoffHistory(5);
    expect(visible.map((p) => p.id)).toEqual(['plan-rel-page2']);
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(2);
    expect(mockHistory.hydratePlans).toHaveBeenCalledTimes(1);
    expect(mockHistory.hydratePlans).toHaveBeenCalledWith([visiblePlan]);

    // Also verify getStudioBootstrapData scans pages and passes project keys to listAssignableUsers
    vi.clearAllMocks();
    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockJira.listAssignableUsers.mockResolvedValue([sam, maya]);
    mockConfluence.listConfluenceSpaces.mockResolvedValue({ available: true, spaces: [] });
    mockHistory.hydratePlans.mockImplementation(async (plans: ExecutedHandoffPlan[]) => plans);
    mockHistory.queryHandoffPlans
      .mockResolvedValueOnce({ plans: [makePrivatePlan('plan-hr-1')], nextCursor: '50' })
      .mockResolvedValueOnce({ plans: [visiblePlan], nextCursor: undefined });

    const boot = await getStudioBootstrapData();
    expect(boot.history.map((p) => p.id)).toEqual(['plan-rel-page2']);
    expect(mockJira.listAssignableUsers).toHaveBeenCalledWith();
    expect(mockHistory.hydratePlans).toHaveBeenCalledWith([visiblePlan]);
  });

  it('opens the exact dossier outside recent history and checks the viewer’s issue access', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-old-dossier', executedAt: '2026-12-01T10:00:00Z', executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId, outgoingDisplayName: alex.displayName, projectKey: 'REL',
      totalTickets: 2, reassignedCount: 2, criticalOrHighRiskCount: 0, tribalKnowledgeGapCount: 0, twgIngested: false,
      tickets: ['REL-1', 'REL-2'].map((issueKey) => ({
        issueKey, summary: 'Handoff ticket', riskLevel: 'Low', riskScore: 5,
        newAssigneeAccountId: maya.accountId, newAssigneeDisplayName: maya.displayName,
        reassigned: true, commentPosted: true,
      })),
    };
    mockConfluence.listConfluenceSpaces.mockResolvedValue({ available: false, spaces: [] });
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    const visible = await getStudioBootstrapData(undefined, undefined, plan.id);
    expect(visible.openedDossierId).toBe(plan.id);
    expect(visible.history[0].tickets.map((ticket) => ticket.issueKey)).toEqual(['REL-1']);
    expect(visible.history[0].tribalKnowledgeGapCount).toBeNull();
    plan.tickets.forEach(ticket => { ticket.hasTribalKnowledgeGap = true; });
    plan.tribalKnowledgeGapCount = 2;
    const counted = await getStudioBootstrapData(undefined, undefined, plan.id);
    expect(counted.history[0].tribalKnowledgeGapCount).toBe(1);

    mockJira.fetchIssuesByKeys.mockResolvedValue([]);
    const hidden = await getStudioBootstrapData(undefined, undefined, plan.id);
    expect(hidden.dossierUnavailable).toBe(true);
    expect(hidden.history).toEqual([]);
  });

  it('redacts plan for assignee whose ticket reassignment failed (reassigned: false)', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-failed-assignee',
      executedAt: '2026-12-10T10:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 2,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      notes: 'Private medical leave note',
      leaveStartDate: '2026-12-20',
      returnDate: '2026-12-30',
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Secret Project Alpha',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Failed assignment ticket',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: sam.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: false,
          commentPosted: false,
          error: '403 Forbidden',
        },
      ],
    };

    mockJira.getCurrentUser.mockResolvedValue(sam);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [plan], nextCursor: undefined });

    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1' })]);
    const history = await listHandoffHistory(10);
    expect(history).toHaveLength(1);
    expect(history[0].notes).toBeUndefined();
    expect(history[0].leaveStartDate).toBeUndefined();
    expect(history[0].tickets[0].summary).toContain('Restricted');
  });

  it('executeSingleTicketHandoff avoids duplicate getCurrentUser calls, normalizes keys, and persists a rollback record', async () => {
    mockJira.fetchSingleIssue.mockResolvedValue(
      makeIssue({ key: 'REL-88', assignee: alex, remoteConfluencePageIds: [] })
    );
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const res = await executeSingleTicketHandoff({
      issueKey: ' rel-88 ',
      newAssigneeAccountId: maya.accountId,
      newAssigneeDisplayName: maya.displayName,
    });

    expect(res.reassigned).toBe(true);
    expect(mockJira.getCurrentUser).toHaveBeenCalledTimes(1);
    expect(mockJira.fetchSingleIssue).toHaveBeenCalledWith('REL-88');
    expect(mockHistory.findLatestActivePlanForIssue).not.toHaveBeenCalled();
    expect(mockConfluence.fetchConfluencePagesForUser).not.toHaveBeenCalled();
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(expect.objectContaining({
      tickets: [expect.objectContaining({ issueKey: 'REL-88', previousAssigneeAccountId: alex.accountId })],
    }));

    // Does NOT clear pointer if reassignment fails
    vi.clearAllMocks();
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.fetchSingleIssue.mockResolvedValue(
      makeIssue({ key: 'REL-89', assignee: alex, remoteConfluencePageIds: [] })
    );
    mockJira.reassignJiraIssue.mockRejectedValue(Object.assign(new Error('403 Forbidden'), { status: 403 }));

    const failed = await executeSingleTicketHandoff({
      issueKey: 'REL-89',
      newAssigneeAccountId: maya.accountId,
      newAssigneeDisplayName: maya.displayName,
    });
    expect(failed.reassigned).toBe(false);
    expect(mockHistory.discardPendingHandoff).toHaveBeenCalledOnce();
  });

  it('reclaimHandoffTickets and acknowledgeTicketHandoff reject already-reclaimed plans', async () => {
    const reclaimedPlan: ExecutedHandoffPlan = {
      id: 'plan-already-reclaimed',
      executedAt: '2026-12-01T10:00:00Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      reclaimedAt: '2026-12-05T10:00:00Z',
      reclaimedIssueKeys: [],
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Previously Done ticket',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.getHandoffPlanById.mockResolvedValue(reclaimedPlan);
    mockJira.getCurrentUser.mockResolvedValue(alex);

    await expect(reclaimHandoffTickets({ planId: reclaimedPlan.id })).rejects.toThrow(
      /already reclaimed/i
    );
    await expect(
      acknowledgeTicketHandoff({ issueKey: 'REL-1', planId: reclaimedPlan.id })
    ).rejects.toThrow(/already reclaimed/i);
  });

  it('executeBatchHandoff deduplicates duplicate issue keys in assignments', async () => {
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.getSiteBaseUrl.mockResolvedValue('https://demo.atlassian.net');
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: alex })]);
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      projectKey: 'REL',
      assignments: [
        { issueKey: 'REL-1', newAssigneeAccountId: maya.accountId, newAssigneeDisplayName: maya.displayName },
        { issueKey: ' rel-1 ', newAssigneeAccountId: maya.accountId, newAssigneeDisplayName: maya.displayName },
      ],
    });

    expect(plan.totalTickets).toBe(1);
    expect(plan.reassignedCount).toBe(1);
    expect(mockJira.reassignJiraIssue).toHaveBeenCalledTimes(1);
    expect(mockJira.postJiraComment).toHaveBeenCalledTimes(1);
  });

  it('analyzeUserHandoff caps recommendedReplacements to top 20 and includes wipByAccountId', async () => {
    const manyTeammates = [
      alex,
      ...Array.from({ length: 30 }, (_, i) => ({
        accountId: `acc-user-${i}`,
        displayName: `User ${i}`,
      })),
    ];
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-1', assignee: alex })],
      truncated: false,
    });
    mockJira.listAssignableUsers.mockResolvedValue(manyTeammates);
    mockJira.countOpenWipByAssignee.mockResolvedValue({ counts: { 'acc-user-0': 2, 'acc-user-25': 5 }, partial: false });

    const preview = await analyzeUserHandoff(alex.accountId, 'REL');
    expect(preview.tickets[0].recommendedReplacements).toHaveLength(20);
    expect(preview.availableTeammates).toHaveLength(30);
    expect(preview.wipByAccountId).toEqual({ 'acc-user-0': 2, 'acc-user-25': 5 });
  });

  it('continues scanning other owners after an isolated Confluence failure', async () => {
    const team = [alex, maya, sam, ...Array.from({ length: 4 }, (_, i) => ({
      accountId: 'extra-' + i, displayName: 'Extra ' + i,
    }))];
    mockJira.listAssignableUsers.mockResolvedValue(team);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({ issues: [], truncated: false });
    mockConfluence.fetchConfluencePagesForUser.mockRejectedValueOnce(new Error('Temporary failure'));
    expect((await analyzeTeamBusFactor()).confluencePartial).toBe(true);
    expect(mockConfluence.fetchConfluencePagesForUser).toHaveBeenCalledTimes(team.length);
  });

  it('reports partial Confluence results for the preview and radar', async () => {
    mockConfluence.fetchConfluencePagesForUser.mockResolvedValue({ available: true, pages: [], truncated: true });
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({ issues: [], truncated: false });
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({ issues: [], truncated: false });
    expect((await analyzeTeamBusFactor()).confluencePartial).toBe(true);
    expect((await analyzeUserHandoff('current')).confluencePartial).toBe(true);
  });

  it('analyzeTeamBusFactor short-circuits Confluence queries when Confluence is unavailable', async () => {
    const team = [
      alex,
      ...Array.from({ length: 8 }, (_, i) => ({
        accountId: `acc-t-${i}`,
        displayName: `Teammate ${i}`,
      })),
    ];
    mockJira.listAssignableUsers.mockResolvedValue(team);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-1', assignee: alex })],
      truncated: false,
    });
    mockConfluence.fetchConfluencePagesForUser.mockResolvedValue({
      accessDenied: true,
      available: false,
      pages: [],
    });

    const report = await analyzeTeamBusFactor('REL');
    expect(report.totalSoloDocs).toBe(0);
    expect(report.confluencePartial).toBe(true);
    // Concurrency is 4, so at most the first in-flight batch (<= 4 calls) runs before short-circuiting
    expect(mockConfluence.fetchConfluencePagesForUser.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('analyzeUserHandoff falls back to issue assignee displayName when outgoing user is deactivated', async () => {
    const formerEmployee: JiraUser = {
      accountId: 'acc-departed',
      displayName: 'Jordan Ex-Lead',
    };
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya]);
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-70', assignee: formerEmployee })],
      truncated: false,
    });

    const preview = await analyzeUserHandoff('acc-departed', 'REL');
    expect(preview.outgoingUser).toEqual(formerEmployee);
  });

  it('analyzeTeamBusFactor propagates docsTruncated when remote-link scan cap is reached', async () => {
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-1', assignee: alex })],
      truncated: false,
      docsTruncated: true,
    });

    const report = await analyzeTeamBusFactor('REL');
    expect(report.truncated).toBeUndefined();
    expect(report.docsTruncated).toBe(true);
  });

  it('does not recommend the current user as a Bus Factor backup when Jira excludes them', async () => {
    mockJira.listAssignableUsers.mockResolvedValue([maya]);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      issues: [makeIssue({ key: 'REL-2', assignee: maya })],
      truncated: false,
    });

    const report = await analyzeTeamBusFactor('REL');
    expect(report.members.find((member) => member.accountId === maya.accountId)?.topBackup).toBeUndefined();
  });

  it('rollbackHandoffPlan and reclaimHandoffTickets re-read raw KVS plan so concurrent TWG metadata is preserved and acks are not inlined', async () => {
    const hydratedPlan: ExecutedHandoffPlan = {
      id: 'plan-race-1',
      executedAt: '2026-12-10T08:00:00Z',
      executedByAccountId: maya.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      acknowledgments: {
        'REL-1': {
          issueKey: 'REL-1',
          acknowledgedByAccountId: maya.accountId,
          acknowledgedByDisplayName: maya.displayName,
          acknowledgedAt: '2026-12-10T09:00:00Z',
        },
      },
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket One',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: maya.accountId,
          previousAssigneeAccountId: alex.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    const fresherRawPlan: ExecutedHandoffPlan = {
      ...hydratedPlan,
      acknowledgments: undefined,
      twgIngested: true,
      twgEntityId: 'twg:conn-1:plan-race-1',
    };

    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(hydratedPlan);
    mockHistory.getRawHandoffPlanById.mockResolvedValueOnce(fresherRawPlan);

    await rollbackHandoffPlan('plan-race-1', ['REL-1', 'REL-2']);
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-race-1',
        twgIngested: true,
        twgEntityId: 'twg:conn-1:plan-race-1',
        acknowledgments: undefined,
        rolledBackIssueKeys: ['REL-1'],
      })
    );

    vi.clearAllMocks();
    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-1', assignee: maya })]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(hydratedPlan);
    mockHistory.getRawHandoffPlanById.mockResolvedValueOnce(fresherRawPlan);

    await reclaimHandoffTickets({ planId: 'plan-race-1' });
    expect(mockHistory.saveHandoffPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'plan-race-1',
        twgIngested: true,
        twgEntityId: 'twg:conn-1:plan-race-1',
        acknowledgments: undefined,
        reclaimedIssueKeys: ['REL-1'],
      })
    );
  });

  it('analyzeTeamBusFactor excludes deactivated non-assignable assignees from topBackup recommendations', async () => {
    const departed: JiraUser = { accountId: 'acc-departed', displayName: 'Jordan Ex-Lead' };
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya]);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({
      issues: [
        makeIssue({
          key: 'REL-1',
          assignee: alex,
          comments: [
            {
              authorAccountId: departed.accountId,
              authorDisplayName: departed.displayName,
              created: '2026-12-01T10:00:00Z',
              excerpt: 'Heavy comment history before leaving',
            },
            {
              authorAccountId: departed.accountId,
              authorDisplayName: departed.displayName,
              created: '2026-12-02T10:00:00Z',
              excerpt: 'Another comment before leaving',
            },
            {
              authorAccountId: maya.accountId,
              authorDisplayName: maya.displayName,
              created: '2026-12-03T10:00:00Z',
              excerpt: 'One comment from active teammate',
            },
          ],
        }),
        makeIssue({ key: 'REL-2', assignee: departed }),
      ],
      truncated: false,
      docsTruncated: false,
    });

    const report = await analyzeTeamBusFactor('REL');
    const alexRow = report.members.find((m) => m.accountId === alex.accountId);
    const departedRow = report.members.find((m) => m.accountId === departed.accountId);

    // Departed employee still appears as an at-risk owner row, but is NEVER recommended as Alex's backup
    expect(departedRow).toBeDefined();
    expect(alexRow?.topBackup?.accountId).toBe(maya.accountId);
  });

  it('getTicketContinuityBrief and executeSingleTicketHandoff treat unassigned issues as Unassigned and include currentUser in backups', async () => {
    const unassignedIssue = makeIssue({
      key: 'REL-88',
      assignee: undefined,
      comments: [
        {
          authorAccountId: alex.accountId,
          authorDisplayName: alex.displayName,
          created: '2026-12-05T10:00:00Z',
          excerpt: 'I can pick this up',
        },
      ],
    });
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.fetchSingleIssue.mockResolvedValue(unassignedIssue);
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya]);
    mockJira.countOpenWipByAssignee.mockResolvedValue({ counts: { [alex.accountId]: 1, [maya.accountId]: 3 }, partial: false });

    const brief = await getTicketContinuityBrief('REL-88');
    expect(brief.analyzed.recommendedReplacements.map((r) => r.accountId)).toContain(
      alex.accountId
    );
    expect(mockConfluence.fetchConfluencePagesForUser).not.toHaveBeenCalled();
    expect(mockTwg.fetchTeamworkGraphContext).not.toHaveBeenCalled();
    expect(brief.briefText).toContain('Current owner: Unassigned.');

    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);
    await executeSingleTicketHandoff({
      issueKey: 'REL-88',
      newAssigneeAccountId: maya.accountId,
      newAssigneeDisplayName: maya.displayName,
    });

    expect(mockJira.postJiraComment).toHaveBeenCalledWith(
      '101',
      expect.stringContaining('Reassigned from Unassigned to Maya Chen')
    );
  });

  it('normalizes lowercase projectKey during batch handoff and visibility checks', async () => {
    const issue = makeIssue({ key: 'REL-99', projectKey: 'REL', assignee: alex });
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.fetchIssuesByKeys.mockResolvedValue([issue]);
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya]);
    mockJira.reassignJiraIssue.mockResolvedValue(undefined);
    mockJira.postJiraComment.mockResolvedValue(undefined);

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      projectKey: 'rel',
      assignments: [{ issueKey: 'REL-99', newAssigneeAccountId: maya.accountId }],
    });

    expect(plan.projectKey).toBe('REL');
    expect(plan.reassignedCount).toBe(1);

    // Non-participant with access to REL can still view a plan stored with lowercase projectKey
    const bystander: JiraUser = { accountId: 'acc-bystander', displayName: 'Jordan Lee' };
    mockJira.getCurrentUser.mockResolvedValue(bystander);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: [{ ...plan, projectKey: 'rel' }],
      nextCursor: undefined,
    });
    const visible = await listHandoffHistory(10);
    expect(visible).toHaveLength(1);
    expect(visible[0].id).toBe(plan.id);
  });

  it('clamps NaN and non-numeric history limits safely without scanning all pages', async () => {
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    const manyPlans = Array.from({ length: 15 }, (_, idx) => ({
      id: `plan-${idx}`,
      executedAt: `2026-12-10T10:${String(idx).padStart(2, '0')}:00.000Z`,
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [],
    }));
    mockHistory.queryHandoffPlans.mockResolvedValue({
      plans: manyPlans,
      nextCursor: 'cursor-page-2',
    });

    const result = await listHandoffHistory(Number.NaN);
    expect(result).toHaveLength(10);
    // Stopped on page 1 instead of looping through all 8 scan pages
    expect(mockHistory.queryHandoffPlans).toHaveBeenCalledTimes(1);
  });

  it('auto-detects teammates on active handoffs and skips them as default backups in analyzeUserHandoff', async () => {
    const sam: JiraUser = { accountId: 'acc-sam', displayName: 'Sam Patel' };
    const issue = makeIssue({
      key: 'REL-42',
      comments: [
        {
          authorAccountId: maya.accountId,
          authorDisplayName: maya.displayName,
          created: '2026-12-10T09:00:00Z',
          excerpt: 'Maya knows this deeply',
        },
      ],
    });
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockJira.fetchOpenIssuesForUser.mockResolvedValue({ issues: [issue], truncated: false });
    mockJira.listAssignableUsers.mockResolvedValue([alex, maya, sam]);
    mockJira.assignableUsersByProject.mockResolvedValue(new Map([['REL', [alex, maya, sam]]]));
    mockJira.countOpenWipByAssignee.mockResolvedValue({ counts: { [maya.accountId]: 0, [sam.accountId]: 1 }, partial: false });
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ key: 'REL-99', id: '99' })]);

    const mayaActivePlan: ExecutedHandoffPlan = {
      id: 'plan-maya-ooo',
      executedAt: '2026-12-14T10:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: maya.accountId,
      outgoingDisplayName: maya.displayName,
      projectKey: 'REL',
      returnDate: '2026-12-29',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-99',
          issueId: '99',
          summary: 'Maya ticket',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: sam.accountId,
          newAssigneeDisplayName: sam.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    mockHistory.findActivePlansForUsers.mockResolvedValueOnce([mayaActivePlan]);

    const preview = await analyzeUserHandoff(alex.accountId, 'REL');
    expect(preview.activeLeaveTeammates).toEqual([
      {
        accountId: maya.accountId,
        displayName: maya.displayName,
        planId: 'plan-maya-ooo',
        returnDate: '2026-12-29',
      },
    ]);
    expect(preview.tickets[0].defaultReplacementAccountId).toBe(sam.accountId);
    expect(preview.tickets[0].recommendedReplacements[0].accountId).toBe(sam.accountId);
    expect(preview.tickets[0].recommendedReplacements[1]).toMatchObject({
      accountId: maya.accountId,
      onActiveLeave: true,
      leaveReturnDate: '2026-12-29',
    });
    expect(preview.rankedBackups?.map((b) => b.accountId)).toEqual([sam.accountId]);
  });

  it('supports project-scoped team continuity and permission-checked pinned plan mode in getContinuityDashboard', async () => {
    const engIssue = makeIssue({ key: 'ENG-1', projectKey: 'ENG', dueDate: '2020-01-01' });
    const opsIssue = makeIssue({ key: 'OPS-1', projectKey: 'OPS' });
    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([
      { id: '1', key: 'ENG', name: 'Engineering' },
      { id: '2', key: 'OPS', name: 'Operations' },
    ]);
    mockJira.fetchOpenIssuesForProject.mockResolvedValue({ issues: [engIssue], truncated: false });
    mockJira.fetchIssuesByKeys.mockResolvedValue([engIssue, opsIssue]);

    const engPlan: ExecutedHandoffPlan = {
      id: 'plan-eng-1',
      executedAt: '2026-12-14T08:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'ENG',
      leaveStartDate: '2026-12-16',
      returnDate: '2026-12-30',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 1,
      tribalKnowledgeGapCount: 1,
      twgIngested: true,
      acknowledgments: {
        'ENG-1': {
          issueKey: 'ENG-1',
          acknowledgedByAccountId: maya.accountId,
          acknowledgedByDisplayName: maya.displayName,
          acknowledgedAt: '2026-12-14T09:00:00.000Z',
        },
      },
      tickets: [
        {
          issueKey: 'ENG-1',
          summary: 'Critical rollout',
          riskLevel: 'Critical',
          riskScore: 90,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    const opsPlan: ExecutedHandoffPlan = {
      ...engPlan,
      id: 'plan-ops-1',
      projectKey: 'OPS',
      tickets: [{ ...engPlan.tickets[0], issueKey: 'OPS-1' }],
    };
    mockHistory.queryHandoffPlans.mockResolvedValue({ plans: [engPlan, opsPlan], nextCursor: undefined });

    const teamResult = await getContinuityDashboard({ projectKey: 'eng' });
    expect(teamResult).toMatchObject({
      mode: 'team',
      projectKey: 'ENG',
      active: 1,
      historyCount: 1,
    });
    if (teamResult.mode === 'team') {
      expect(teamResult.activePlans).toHaveLength(1);
      expect(teamResult.activePlans[0]).toMatchObject({
        id: 'plan-eng-1',
        outgoingDisplayName: alex.displayName,
        returnDate: '2026-12-30',
        studioPlanUrl: 'https://demo.atlassian.net/jira/apps/app-id/env-id?dossierPlan=plan-eng-1',
      });
    }
    expect(mockHistory.hydratePlans).not.toHaveBeenCalled();

    // Pinned plan mode — authorized viewer sees live permission-checked dossier
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(engPlan);
    mockJira.fetchIssuesByKeys.mockResolvedValueOnce([engIssue]);
    const pinnedResult = await getContinuityDashboard({ planId: 'plan-eng-1' });
    expect(pinnedResult).toMatchObject({
      mode: 'plan',
      planId: 'plan-eng-1',
      accessDenied: false,
      acknowledgedCount: 1,
      totalHandedOff: 1,
      studioPlanUrl: 'https://demo.atlassian.net/jira/apps/app-id/env-id?dossierPlan=plan-eng-1',
    });

    // Pinned plan mode — unauthorized viewer (not a participant & no access to project) gets accessDenied
    const outsider: JiraUser = { accountId: 'acc-outsider', displayName: 'Outside Viewer' };
    mockJira.getCurrentUser.mockResolvedValueOnce(outsider);
    mockJira.listJiraProjects.mockResolvedValueOnce([]);
    mockHistory.getHandoffPlanById.mockResolvedValueOnce(engPlan);
    const deniedResult = await getContinuityDashboard({ planId: 'plan-eng-1' });
    expect(deniedResult).toEqual({
      mode: 'plan',
      planId: 'plan-eng-1',
      accessDenied: true,
      studioUrl: 'https://demo.atlassian.net/jira/apps/app-id/env-id',
    });
  });

  it('returns visible plans found within the 8-page history scan cap instead of throwing past 400 plans', async () => {
    const visiblePlan: ExecutedHandoffPlan = {
      id: 'plan-visible-1',
      executedAt: '2026-12-14T10:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-1',
          issueId: '101',
          summary: 'Visible ticket',
          riskLevel: 'Low',
          riskScore: 10,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };
    const hiddenPlan: ExecutedHandoffPlan = {
      ...visiblePlan,
      id: 'plan-hidden',
      executedByAccountId: sam.accountId,
      outgoingAccountId: sam.accountId,
      projectKey: 'SECRET',
      tickets: [{ ...visiblePlan.tickets[0], issueKey: 'SECRET-1', issueId: '999' }],
    };

    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.listJiraProjects.mockResolvedValue([{ id: '1', key: 'REL', name: 'Baton' }]);
    mockJira.fetchIssuesByKeys.mockResolvedValue([makeIssue({ id: '101', key: 'REL-1' })]);
    let pageCalls = 0;
    mockHistory.queryHandoffPlans.mockImplementation(async () => {
      pageCalls += 1;
      return {
        plans: pageCalls === 1 ? [visiblePlan] : [{ ...hiddenPlan, id: `plan-hidden-${pageCalls}` }],
        nextCursor: `cursor-${pageCalls}`,
      };
    });

    const history = await listHandoffHistory(10);
    expect(pageCalls).toBe(8);
    expect(history.map((p) => p.id)).toEqual(['plan-visible-1']);
  });

  it('retries contended plan locks during acknowledgeTicketHandoff and runs TWG upload outside the lock', async () => {
    const plan: ExecutedHandoffPlan = {
      id: 'plan-ack-retry',
      executedAt: '2026-12-14T10:00:00.000Z',
      executedByAccountId: alex.accountId,
      outgoingAccountId: alex.accountId,
      outgoingDisplayName: alex.displayName,
      projectKey: 'REL',
      totalTickets: 1,
      reassignedCount: 1,
      criticalOrHighRiskCount: 0,
      tribalKnowledgeGapCount: 0,
      twgIngested: false,
      tickets: [
        {
          issueKey: 'REL-55',
          issueId: '55',
          summary: 'Contended ack ticket',
          riskLevel: 'Medium',
          riskScore: 30,
          newAssigneeAccountId: maya.accountId,
          newAssigneeDisplayName: maya.displayName,
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    mockJira.getCurrentUser.mockResolvedValue(maya);
    mockJira.fetchSingleIssue.mockResolvedValue(
      makeIssue({ id: '55', key: 'REL-55', assignee: maya })
    );
    mockHistory.getHandoffPlanById.mockResolvedValue(plan);
    mockHistory.getActiveIssuePlanId.mockResolvedValue(plan.id);
    mockHistory.saveTicketAcknowledgment.mockResolvedValue(2026);

    let planLockAttempts = 0;
    let planLockHeld = false;
    mockHistory.withHandoffLock.mockImplementation(async (key: string, op: () => Promise<unknown>) => {
      if (key === `plan:${plan.id}`) {
        planLockAttempts += 1;
        if (planLockAttempts === 1) {
          throw new Error('Could not acquire the handoff lock.');
        }
        planLockHeld = true;
        try {
          return await op();
        } finally {
          planLockHeld = false;
        }
      }
      return op();
    });
    mockTwg.ingestHandoffPlansToTeamworkGraph.mockImplementationOnce(async () => {
      expect(planLockHeld).toBe(false);
      return { ingested: true, acceptedCount: 1, rejectedCount: 0, connectionCount: 1, entityIds: ['twg:1'], errors: [] };
    });

    const ack = await acknowledgeTicketHandoff({ issueKey: 'REL-55', planId: plan.id });
    expect(planLockAttempts).toBe(2);
    expect(ack.acknowledgedCount).toBe(1);
    expect(mockTwg.ingestHandoffPlansToTeamworkGraph).toHaveBeenCalledTimes(1);
  });

  it('resolves org-wide batch handoff backup display names per project via assignableUsersByProject', async () => {
    const farUser: JiraUser = { accountId: 'acc-600', displayName: 'Zoe Faraway' };
    const issue = makeIssue({ id: '600', key: 'OPS-600', projectKey: 'OPS', assignee: alex });

    mockJira.getCurrentUser.mockResolvedValue(alex);
    mockJira.fetchIssuesByKeys.mockResolvedValue([issue]);
    mockJira.listAssignableUsers.mockResolvedValue([alex]);
    mockJira.assignableUsersByProject.mockResolvedValue(new Map([['OPS', [alex, farUser]]]));
    mockJira.fetchIssueAssignment.mockResolvedValue({ issueId: '600', accountId: alex.accountId, done: false });

    const plan = await executeBatchHandoff({
      outgoingAccountId: alex.accountId,
      assignments: [{ issueKey: 'OPS-600', newAssigneeAccountId: farUser.accountId, expectedAssigneeAccountId: alex.accountId }],
    });
    expect(plan.tickets[0].newAssigneeDisplayName).toBe('Zoe Faraway');
  });
});
