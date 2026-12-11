import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockResolverRequest {
  payload?: Record<string, unknown>;
  context?: { license?: { active: boolean } };
}

const definedResolvers = vi.hoisted(
  () => new Map<string, (req: MockResolverRequest) => Promise<unknown>>()
);

const mockRequestJira = vi.hoisted(() => vi.fn());
const mockRequestConfluence = vi.hoisted(() => vi.fn());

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
  getStudioBootstrapData: vi.fn(),
  getTicketContinuityBrief: vi.fn(),
  getWelcomeBackDiff: vi.fn(),
  linkExistingDocToTicket: vi.fn(),
  listHandoffHistory: vi.fn(),
  nudgeOwnerForTicketDoc: vi.fn(),
  reclaimHandoffTickets: vi.fn(),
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

  it('rejects an inactive Marketplace license before a resolver accesses Jira', async () => {
    const listUsers = definedResolvers.get('listUsers')!;
    await expect(listUsers({ context: { license: { active: false } } })).rejects.toThrow(/active Marketplace license/);
    expect(mockJiraHelpers.listAssignableUsers).not.toHaveBeenCalled();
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
  });
});
