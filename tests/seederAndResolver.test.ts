import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockResolverRequest {
  payload?: Record<string, unknown>;
  context?: { license?: { active?: boolean; isActive?: boolean } };
}

const definedResolvers = vi.hoisted(
  () => new Map<string, (req: MockResolverRequest) => Promise<unknown>>()
);

const mockRequestJira = vi.hoisted(() => vi.fn());
const mockRequestConfluence = vi.hoisted(() => vi.fn());

vi.mock('@forge/api', () => ({
  getAppContext: () => ({}),
  default: {
    asUser: () => ({
      requestJira: mockRequestJira,
      requestConfluence: mockRequestConfluence,
    }),
  },
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? String(values[i]) : ''), ''),
}));

vi.mock('@forge/resolver', () => ({
  default: class MockResolver {
    define(name: string, fn: (req: MockResolverRequest) => Promise<unknown>) {
      definedResolvers.set(name, fn);
    }
    getDefinitions() {
      return definedResolvers;
    }
  },
}));

const mockHandoffService = vi.hoisted(() => ({
  acknowledgeTicketHandoff: vi.fn(),
  analyzeTeamBusFactor: vi.fn(),
  analyzeUserHandoff: vi.fn(),
  assignBackupDocReview: vi.fn(),
  bulkDraftAndLinkRunbooks: vi.fn(),
  createContinuityGapMitigationTask: vi.fn(),
  draftAndLinkRunbookForTicket: vi.fn(),
  executeBatchHandoff: vi.fn(),
  executeSingleTicketHandoff: vi.fn(),
  getConfluencePageContinuity: vi.fn(),
  getContinuityDashboard: vi.fn(),
  getStudioBootstrapData: vi.fn(),
  getTicketContinuityBrief: vi.fn(),
  getWelcomeBackDiff: vi.fn(),
  linkExistingDocToTicket: vi.fn(),
  listHandoffHistory: vi.fn(),
  nudgeOwnerForTicketDoc: vi.fn(),
  reclaimHandoffTickets: vi.fn(),
  resumeHandoffSummary: vi.fn(),
  rollbackHandoffPlan: vi.fn(),
}));

const mockJiraHelpers = vi.hoisted(() => ({
  buildAdfDoc: vi.fn((lines: string[]) => ({ type: 'doc', version: 1, content: lines })),
  getCurrentUser: vi.fn(),
  linkConfluencePageToJiraIssue: vi.fn(),
  listAssignableUsers: vi.fn(),
  postJiraComment: vi.fn(),
  resolveProjectIssueTypeName: vi.fn(),
}));

const mockConfluenceHelpers = vi.hoisted(() => ({
  listConfluencePagesBySpaceKey: vi.fn(),
}));

vi.mock('../src/engine/handoffService', () => mockHandoffService);
vi.mock('../src/engine/jiraClient', () => mockJiraHelpers);
vi.mock('../src/engine/confluenceClient', () => mockConfluenceHelpers);
vi.mock('../src/rovo/actions', () => ({}));
vi.mock('../src/engine/twgClient', () => ({ onTwgConnectionChangeHandler: vi.fn() }));

import { seedSampleHandoffScenario } from '../src/seeder/sampleScenario';
import '../src/index';

describe('seedSampleHandoffScenario', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockJiraHelpers.getCurrentUser.mockResolvedValue({
      accountId: 'acc-alex',
      displayName: 'Alex Rivera',
    });
    mockJiraHelpers.listAssignableUsers.mockResolvedValue([
      { accountId: 'acc-alex', displayName: 'Alex Rivera' },
      { accountId: 'acc-maya', displayName: 'Maya Chen' },
    ]);
    mockJiraHelpers.resolveProjectIssueTypeName.mockResolvedValue('Task');
    mockJiraHelpers.postJiraComment.mockResolvedValue(undefined);
    mockJiraHelpers.linkConfluencePageToJiraIssue.mockResolvedValue(undefined);
  });

  it('creates sample issues with HTTP 400 fallback for team-managed projects, blocker links, and linked Confluence pages', async () => {
    let issueSeq = 0;
    let firstIssueAttempted = false;
    mockRequestJira.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path === '/rest/api/3/issue') {
        const parsed = JSON.parse(init?.body ?? '{}') as { fields?: Record<string, unknown> };
        // Simulate a team-managed project rejecting priority/duedate on the first create attempt
        if (!firstIssueAttempted && parsed.fields?.duedate) {
          firstIssueAttempted = true;
          return { ok: false, status: 400, text: async () => 'Field duedate cannot be set' };
        }
        issueSeq += 1;
        const id = issueSeq;
        return { ok: true, status: 201, json: async () => ({ id: String(id), key: `REL-${id}` }) };
      }
      if (path === '/rest/api/3/issueLink') {
        return { ok: true, status: 201, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    let pageSeq = 0;
    mockRequestConfluence.mockImplementation(async () => {
      pageSeq += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `${1000 + pageSeq}`,
          title: `Sample Page ${pageSeq}`,
          _links: { webui: `/spaces/ENG/pages/${1000 + pageSeq}` },
        }),
      };
    });

    const result = await seedSampleHandoffScenario({ projectKey: 'REL', spaceId: 'space-1' });

    expect(result.createdIssueKeys).toHaveLength(8);
    expect(new Set(result.createdIssueIds)).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(result.createdConfluencePages).toHaveLength(4);
    expect(mockJiraHelpers.linkConfluencePageToJiraIssue).toHaveBeenCalledTimes(3);
    expect(firstIssueAttempted).toBe(true);
  });

  it('returns confirmed sample issues even when one Jira create request fails', async () => {
    let nextId = 0;
    mockRequestJira.mockImplementation(async (path: string) => {
      if (path !== '/rest/api/3/issue') return { ok: true };
      const id = ++nextId;
      if (id === 2) throw new Error('Jira connection interrupted');
      return { ok: true, json: async () => ({ id: String(id), key: `REL-${id}` }) };
    });

    const result = await seedSampleHandoffScenario({ projectKey: 'REL' });
    expect(result.createdIssueKeys).toEqual(['REL-1', 'REL-3', 'REL-4', 'REL-5', 'REL-6', 'REL-7', 'REL-8']);
    expect(result.createdIssueIds).not.toContain(2);
    expect(result.message).toContain('Created 7 of 8 sample Jira issues');
  });
});

describe('Forge resolver entrypoints (src/index.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates required fields on write resolvers and delegates listUsers', async () => {
    const executeHandoff = definedResolvers.get('executeHandoff')!;
    await expect(executeHandoff({ payload: { assignments: [] } })).rejects.toThrow(
      /non-empty list/i
    );

    const executeSingle = definedResolvers.get('executeSingleHandoff')!;
    await expect(executeSingle({ payload: { issueKey: '  ' } })).rejects.toThrow(
      /issueKey is required/i
    );

    const bulkDraft = definedResolvers.get('bulkDraftRunbooks')!;
    await expect(bulkDraft({ payload: { issueKeys: [] } })).rejects.toThrow(/non-empty list/i);

    const listUsers = definedResolvers.get('listUsers')!;
    mockJiraHelpers.listAssignableUsers.mockResolvedValue([
      { accountId: 'acc-maya', displayName: 'Maya Chen' },
    ]);
    const users = await listUsers({ payload: { projectKey: 'REL' } });
    expect(mockJiraHelpers.listAssignableUsers).toHaveBeenCalledWith('REL');
    expect(users).toEqual([{ accountId: 'acc-maya', displayName: 'Maya Chen' }]);
  });

  it.each(['active', 'isActive'])('checks both active and inactive Marketplace states via %s', async field => {
    const list = definedResolvers.get('listUsers')!;
    mockJiraHelpers.listAssignableUsers.mockResolvedValueOnce([]);
    await expect(list({ context: { license: { [field]: true } } })).resolves.toEqual([]);
    await expect(list({ context: { license: { [field]: false } } })).rejects.toThrow(/active Marketplace/);
    expect(mockJiraHelpers.listAssignableUsers).toHaveBeenCalledOnce();
  });

  it('rejects an inactive Marketplace license before a resolver accesses Jira', async () => {
    const listUsers = definedResolvers.get('listUsers')!;
    await expect(listUsers({ context: { license: { active: false } } })).rejects.toThrow(/active Marketplace license/);
    expect(mockJiraHelpers.listAssignableUsers).not.toHaveBeenCalled();
  });

  it('requires the Welcome Back selection and preserves an empty selection', async () => {
    const reclaim = definedResolvers.get('reclaimTickets')!;
    await expect(reclaim({ payload: { planId: 'plan-1' } })).rejects.toThrow(/list of issue keys/);
    expect(mockHandoffService.reclaimHandoffTickets).not.toHaveBeenCalled();
    await reclaim({ payload: { planId: 'plan-1', issueKeys: [] } });
    expect(mockHandoffService.reclaimHandoffTickets).toHaveBeenCalledWith({ planId: 'plan-1', issueKeys: [] });
  });

  it('requires explicit rollback keys and forwards the confirmed selection', async () => {
    const rollback = definedResolvers.get('rollbackHandoff')!;
    await expect(rollback({ payload: { planId: 'plan-1' } })).rejects.toThrow(/issue keys/);
    await expect(rollback({ payload: { planId: 'plan-1', issueKeys: [] } })).rejects.toThrow(/issue keys/);
    expect(mockHandoffService.rollbackHandoffPlan).not.toHaveBeenCalled();
    await rollback({ payload: { planId: 'plan-1', issueKeys: ['REL-2'] } });
    expect(mockHandoffService.rollbackHandoffPlan).toHaveBeenCalledWith('plan-1', ['REL-2']);
  });

  it('returns only progress and publication status from Resume', async () => {
    mockHandoffService.resumeHandoffSummary.mockResolvedValueOnce({
      reassignedCount: 1,
      failedAssignments: 0, failedComments: 0, unverified: 0,
      executionPending: true,
      confluenceDossierError: 'Publication needs attention',
    });
    await expect(definedResolvers.get('resumeHandoff')!({ payload: { planId: 'plan-1' } })).resolves.toEqual({
      reassignedCount: 1,
      failedAssignments: 0, failedComments: 0, unverified: 0,
      executionPending: true,
      confluenceDossierError: 'Publication needs attention',
    });
    expect(mockHandoffService.resumeHandoffSummary).toHaveBeenCalledWith('plan-1');
  });

  it('validates required fields across all remaining read and write resolvers', async () => {
    await expect(definedResolvers.get('getTicketBrief')!({ payload: {} })).rejects.toThrow(
      /issueKey is required/i
    );
    await expect(definedResolvers.get('reclaimTickets')!({ payload: {} })).rejects.toThrow(
      /planId is required/i
    );
    await expect(definedResolvers.get('acknowledgeHandoff')!({ payload: {} })).rejects.toThrow(
      /issueKey is required/i
    );
    await expect(definedResolvers.get('rollbackHandoff')!({ payload: {} })).rejects.toThrow(
      /planId is required/i
    );
    await expect(
      definedResolvers.get('createContinuityGapTask')!({ payload: { projectKey: 'REL' } })
    ).rejects.toThrow(/targetAccountId is required/i);
    await expect(
      definedResolvers.get('draftAndLinkRunbook')!({ payload: { issueKey: 'REL-1' } })
    ).rejects.toThrow(/spaceId is required/i);
    await expect(
      definedResolvers.get('linkExistingDoc')!({ payload: { issueKey: 'REL-1', pageId: '12' } })
    ).rejects.toThrow(/pageTitle is required/i);
    await expect(
      definedResolvers.get('nudgeOwnerForDoc')!({ payload: { issueKey: 'REL-1' } })
    ).rejects.toThrow(/outgoingDisplayName is required/i);
    await expect(
      definedResolvers.get('assignBackupDocReview')!({
        payload: { projectKey: 'REL', pageId: '12', pageTitle: 'Runbook' },
      })
    ).rejects.toThrow(/assigneeAccountId is required/i);
    await expect(
      definedResolvers.get('getConfluencePageContinuity')!({ payload: {} })
    ).rejects.toThrow(/pageId is required/i);
    await expect(definedResolvers.get('seedSampleScenario')!({ payload: {} })).rejects.toThrow(
      /projectKey is required/i
    );

    const dashboardResolver = definedResolvers.get('getContinuityDashboard')!;
    mockHandoffService.getContinuityDashboard.mockResolvedValueOnce({ mode: 'team' });
    await dashboardResolver({ payload: {} });
    expect(mockHandoffService.getContinuityDashboard).toHaveBeenLastCalledWith(undefined);

    mockHandoffService.getContinuityDashboard.mockResolvedValueOnce({ mode: 'plan' });
    await dashboardResolver({ payload: { projectKey: ' ENG ', planId: ' plan-42 ' } });
    expect(mockHandoffService.getContinuityDashboard).toHaveBeenLastCalledWith({
      projectKey: 'ENG',
      planId: 'plan-42',
    });
  });
});
