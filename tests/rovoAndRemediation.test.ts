import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnalyzedTicket,
  ExecutedHandoffPlan,
  HandoffPreview,
  TeamBusFactorReport,
} from '../src/engine/types';

const mockHandoffService = vi.hoisted(() => ({
  analyzeTeamBusFactor: vi.fn(),
  analyzeUserHandoff: vi.fn(),
  prepareTicketHandoffInStudio: vi.fn(),
  getTicketContinuityBrief: vi.fn(),
  getWelcomeBackDiff: vi.fn(),
  listHandoffHistory: vi.fn(),
  publishDraftHandoffDossier: vi.fn(),
}));

const requests = vi.hoisted(() => new Map<string, string>());
vi.mock('@forge/kvs', () => ({ kvs: {
  get: async (key: string) => requests.get(key),
  set: async (key: string, value: string) => requests.set(key, value),
  delete: async (key: string) => requests.delete(key),
} }));
vi.mock('../src/engine/historyStore', () => ({
  withHandoffLock: (_key: string, operation: () => Promise<unknown>) => operation(),
}));
beforeEach(() => requests.clear());

const mockRequestJira = vi.hoisted(() => vi.fn());
const mockRequestConfluence = vi.hoisted(() => vi.fn());
const mockGetAppContext = vi.hoisted(() => vi.fn((): { license?: { active: boolean } } => ({})));

vi.mock('../src/engine/handoffService', () => mockHandoffService);

vi.mock('@forge/api', () => ({
  getAppContext: mockGetAppContext,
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
  analyzeUserHandoffAction,
  executeTicketHandoffAction,
  getHandoffHistoryAction,
  getTeamBusFactorAction,
  getTicketContinuityBriefAction,
} from '../src/rovo/actions';
import {
  createBackupDocReviewJiraTask,
  createContinuityGapJiraTask,
  fetchOpenIssuesForProject,
  findContinuityGapTaskByRequest,
  findOpenContinuityGapTask,
} from '../src/engine/jiraClient';
import {
  assignBackupDocReview,
  bulkDraftAndLinkRunbooks,
  linkExistingDocToTicket,
  nudgeOwnerForTicketDoc,
} from '../src/engine/gapRemediationService';

function makeRawJiraIssue(
  key: string,
  overrides?: {
    summary?: string;
    priority?: string;
    statusName?: string;
    statusCategoryKey?: string;
    projectKey?: string;
  }
): Record<string, unknown> {
  return {
    id: key.replace(/\D/g, '') || '1',
    key,
    fields: {
      summary: overrides?.summary ?? `Issue ${key}`,
      status: {
        name: overrides?.statusName ?? 'In Progress',
        statusCategory: { key: overrides?.statusCategoryKey ?? 'indeterminate' },
      },
      priority: { name: overrides?.priority ?? 'High' },
      project: { key: overrides?.projectKey ?? 'REL' },
      updated: '2026-12-10T00:00:00Z',
      comment: { comments: [] },
      issuelinks: [],
      watches: { watchCount: 2 },
    },
  };
}

function makeAnalyzedTicket(overrides?: Partial<AnalyzedTicket>): AnalyzedTicket {
  return {
    issue: {
      id: '101',
      key: 'REL-12',
      summary: 'Rotate OAuth signing keys',
      projectKey: 'REL',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      priority: 'Critical',
      dueDate: '2026-12-15',
      updated: '2026-12-10T00:00:00Z',
      comments: [],
      links: [],
      remoteConfluencePageIds: ['501'],
      watcherCount: 3,
    },
    riskScore: 82,
    riskLevel: 'Critical',
    riskFactors: [
      { label: 'Priority: Critical', points: 30 },
      { label: 'Due within 7 days', points: 25 },
      { label: 'Active work in progress', points: 15 },
    ],
    linkedPages: [
      {
        id: '501',
        title: 'OAuth Rotation Runbook',
        spaceKey: 'ENG',
        url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/501',
        lastUpdated: '2026-12-01T00:00:00Z',
        contributorAccountIds: ['acc-alex', 'acc-maya'],
      },
    ],
    hasTribalKnowledgeGap: false,
    recommendedReplacements: [
      {
        accountId: 'acc-maya',
        displayName: 'Maya Chen',
        score: 91,
        reasons: ['Co-edited linked runbook', 'Low WIP'],
        currentWip: 2,
      },
      {
        accountId: 'acc-sam',
        displayName: 'Sam Patel',
        score: 74,
        reasons: ['Commented on ticket'],
        currentWip: 3,
      },
    ],
    defaultReplacementAccountId: 'acc-maya',
    ...overrides,
  };
}

describe('Rovo & MCP action handlers (src/rovo/actions.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('falls back to the installed license when the action context contains an empty license', async () => {
    mockGetAppContext.mockReturnValueOnce({ license: { active: false } });
    expect(await analyzeUserHandoffAction({}, { license: {} })).toMatchObject({ error: expect.stringContaining('active Marketplace license') });
    expect(mockHandoffService.analyzeUserHandoff).not.toHaveBeenCalled();
  });

  it('uses the Forge runtime license when the action context omits it', async () => {
    mockGetAppContext.mockReturnValueOnce({ license: { active: false } });
    expect(await analyzeUserHandoffAction({ accountId: 'current' })).toEqual({
      error: 'Baton requires an active Marketplace license. Contact your Atlassian site admin.',
    });
    expect(mockHandoffService.analyzeUserHandoff).not.toHaveBeenCalled();
  });

  describe('analyzeUserHandoffAction', () => {
    it('formats summary, tickets, riskFactors, topReplacement, and tribalKnowledgeGaps on happy path', async () => {
      const documentedTicket = makeAnalyzedTicket();
      const undocumentedTicket = makeAnalyzedTicket({
        issue: {
          ...documentedTicket.issue,
          id: '102',
          key: 'REL-13',
          summary: 'Patch webhook retry loop',
          priority: 'High',
          dueDate: undefined,
          remoteConfluencePageIds: [],
        },
        riskScore: 55,
        riskLevel: 'High',
        riskFactors: [{ label: 'Undocumented active ticket', points: 20 }],
        linkedPages: [],
        hasTribalKnowledgeGap: true,
        recommendedReplacements: [],
      });

      const preview: HandoffPreview = {
        generatedAt: '2026-12-10T10:00:00Z',
        outgoingUser: { accountId: 'acc-alex', displayName: 'Alex Rivera' },
        projectKey: undefined,
        totalOpenTickets: 2,
        criticalOrHighRiskCount: 2,
        tribalKnowledgeGapCount: 1,
        soloMaintainedDocCount: 1,
        twgSignalCount: 4,
        confluenceAvailable: true,
        singleUserMode: false,
        truncated: true,
        tickets: [documentedTicket, undocumentedTicket],
        gaps: [
          {
            kind: 'undocumented_ticket',
            id: 'REL-13',
            title: 'Patch webhook retry loop',
            severity: 'High',
            reason: 'No linked Confluence page',
            issueKey: 'REL-13',
          },
        ],
        soloDocs: [],
        availableTeammates: [],
      };
      mockHandoffService.analyzeUserHandoff.mockResolvedValue(preview);

      const res = await analyzeUserHandoffAction();

      expect(mockHandoffService.analyzeUserHandoff).toHaveBeenCalledWith('current', undefined);
      expect(res).toEqual({
        outgoingUser: 'Alex Rivera',
        projectKey: 'ALL',
        summary: {
          totalOpenTickets: 2,
          criticalOrHighRiskCount: 2,
          tribalKnowledgeGapCount: 1,
          soloMaintainedDocCount: 1,
          twgSignalCount: 4,
          twgPartial: false,
          confluencePartial: false,
          uncheckedTicketCount: 0,
          wipPartial: false,
          truncated: true,
        },
        tickets: [
          {
            issueKey: 'REL-12',
            summary: 'Rotate OAuth signing keys',
            status: 'In Progress',
            priority: 'Critical',
            dueDate: '2026-12-15',
            riskScore: 82,
            riskLevel: 'Critical',
            riskFactors: [
              'Priority: Critical (+30)',
              'Due within 7 days (+25)',
              'Active work in progress (+15)',
            ],
            hasTribalKnowledgeGap: false,
            linkedConfluenceDocs: [
              {
                title: 'OAuth Rotation Runbook',
                url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/501',
              },
            ],
            topReplacement: documentedTicket.recommendedReplacements[0],
          },
          {
            issueKey: 'REL-13',
            summary: 'Patch webhook retry loop',
            status: 'In Progress',
            priority: 'High',
            dueDate: null,
            riskScore: 55,
            riskLevel: 'High',
            riskFactors: ['Undocumented active ticket (+20)'],
            hasTribalKnowledgeGap: true,
            linkedConfluenceDocs: [],
            topReplacement: null,
          },
        ],
        tribalKnowledgeGaps: preview.gaps,
      });
    });

    it('passes explicit accountId and projectKey and returns { error } on failure', async () => {
      mockHandoffService.analyzeUserHandoff.mockRejectedValueOnce(new Error('Jira search 503'));
      const errRes = await analyzeUserHandoffAction({
        accountId: 'acc-alex',
        projectKey: 'REL',
      });

      expect(mockHandoffService.analyzeUserHandoff).toHaveBeenCalledWith('acc-alex', 'REL');
      expect(errRes).toEqual({ error: 'Jira search 503' });

      mockHandoffService.analyzeUserHandoff.mockRejectedValueOnce('non-error failure');
      const fallbackRes = await analyzeUserHandoffAction({});
      expect(fallbackRes).toEqual({ error: 'Unable to analyze user handoff.' });
    });
  });

  describe('getTicketContinuityBriefAction', () => {
    it('validates missing or blank issueKey without calling backend', async () => {
      expect(await getTicketContinuityBriefAction()).toEqual({
        error: 'issueKey is required (for example, BATON-12).',
      });
      expect(await getTicketContinuityBriefAction({ issueKey: '   ' })).toEqual({
        error: 'issueKey is required (for example, BATON-12).',
      });
      expect(mockHandoffService.getTicketContinuityBrief).not.toHaveBeenCalled();
    });

    it('trims issueKey, slices recommendedReplacements to 3, and returns linkedConfluenceDocs & briefText', async () => {
      const candidates = [
        { accountId: 'u-1', displayName: 'Maya Chen', score: 95, reasons: ['Co-editor'], currentWip: 1 },
        { accountId: 'u-2', displayName: 'Sam Patel', score: 80, reasons: ['Co-commenter'], currentWip: 2 },
        { accountId: 'u-3', displayName: 'Priya Nair', score: 70, reasons: ['TWG edge'], currentWip: 2 },
        { accountId: 'u-4', displayName: 'Jordan Lee', score: 60, reasons: ['Low WIP'], currentWip: 1 },
      ];
      const analyzed = makeAnalyzedTicket({ recommendedReplacements: candidates });
      mockHandoffService.getTicketContinuityBrief.mockResolvedValue({
        analyzed,
        briefText: 'Continuity Brief for REL-12: Rotate keys before Dec 15.',
      });

      const res = await getTicketContinuityBriefAction({ issueKey: '  REL-12  ' });

      expect(mockHandoffService.getTicketContinuityBrief).toHaveBeenCalledWith('REL-12');
      expect(res).toEqual({
        issueKey: 'REL-12',
        summary: 'Rotate OAuth signing keys',
        riskScore: 82,
        riskLevel: 'Critical',
        riskFactors: analyzed.riskFactors,
        hasTribalKnowledgeGap: false,
        linkedConfluenceDocs: [
          {
            title: 'OAuth Rotation Runbook',
            url: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/501',
          },
        ],
        recommendedReplacements: candidates.slice(0, 3),
        briefText: 'Continuity Brief for REL-12: Rotate keys before Dec 15.',
      });
    });

    it('returns { error } when service throws', async () => {
      mockHandoffService.getTicketContinuityBrief.mockRejectedValueOnce(
        new Error('Issue REL-999 not found')
      );
      expect(await getTicketContinuityBriefAction({ issueKey: 'REL-999' })).toEqual({
        error: 'Issue REL-999 not found',
      });
    });
  });

  describe('getHandoffHistoryAction', () => {
    it('maps count and plan summaries with defaults for projectKey and confluenceDossierUrl', async () => {
      const plans: ExecutedHandoffPlan[] = [
        {
          id: 'plan-1',
          executedAt: '2026-12-10T09:00:00Z',
          executedByAccountId: 'acc-mgr',
          outgoingAccountId: 'acc-alex',
          outgoingDisplayName: 'Alex Rivera',
          projectKey: 'REL',
          totalTickets: 4,
          reassignedCount: 3,
          criticalOrHighRiskCount: 2,
          tribalKnowledgeGapCount: 1,
          confluenceDossierUrl: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/900',
          twgIngested: true,
          tickets: [],
        },
        {
          id: 'plan-2',
          executedAt: '2026-12-08T14:30:00Z',
          executedByAccountId: 'acc-mgr',
          outgoingAccountId: 'acc-sam',
          outgoingDisplayName: 'Sam Patel',
          projectKey: undefined,
          totalTickets: 2,
          reassignedCount: 2,
          criticalOrHighRiskCount: 0,
          tribalKnowledgeGapCount: 0,
          confluenceDossierUrl: undefined,
          twgIngested: false,
          tickets: [],
        },
      ];
      mockHandoffService.listHandoffHistory.mockResolvedValue(plans);

      const res = await getHandoffHistoryAction({ limit: 5 });

      expect(mockHandoffService.listHandoffHistory).toHaveBeenCalledWith(5);
      expect(res).toEqual({
        count: 2,
        plans: [
          {
            id: 'plan-1',
            executedAt: '2026-12-10T09:00:00Z',
            outgoingUser: 'Alex Rivera',
            projectKey: 'REL',
            status: 'active', outstandingCount: 3, dossierPending: false,
            reassignedCount: 3,
            totalTickets: 4,
            criticalOrHighRiskCount: 2,
            confluenceDossierUrl: 'https://demo.atlassian.net/wiki/spaces/ENG/pages/900',
            twgIngested: true,
          },
          {
            id: 'plan-2',
            executedAt: '2026-12-08T14:30:00Z',
            outgoingUser: 'Sam Patel',
            projectKey: 'ALL',
            status: 'active', outstandingCount: 2, dossierPending: false,
            reassignedCount: 2,
            totalTickets: 2,
            criticalOrHighRiskCount: 0,
            confluenceDossierUrl: null,
            twgIngested: false,
          },
        ],
      });

      await getHandoffHistoryAction();
      expect(mockHandoffService.listHandoffHistory).toHaveBeenLastCalledWith(10);
    });

    it('returns { error } when listHandoffHistory rejects', async () => {
      mockHandoffService.listHandoffHistory.mockRejectedValueOnce(new Error('KVS timeout'));
      expect(await getHandoffHistoryAction()).toEqual({ error: 'KVS timeout' });
    });
  });

  describe('getTeamBusFactorAction', () => {
    it('maps team resilience metrics, truncation flags, and member topBackup display names', async () => {
      const report: TeamBusFactorReport = {
        generatedAt: '2026-12-10T11:00:00Z',
        projectKey: 'REL',
        undocumentedHighRiskCount: 0,
        teamResilienceScore: 64,
        scannedMemberCount: 2,
        criticalSpofCount: 1,
        totalUndocumentedTickets: 3,
        totalSoloDocs: 2,
        unassignedHighRiskCount: 1,
        singleUserConcentration: false,
        truncated: true,
        docsTruncated: false,
        confluencePartial: true,
        membersTruncated: true,
        members: [
          {
            accountId: 'acc-alex',
            displayName: 'Alex Rivera',
            walkAwayRiskScore: 84,
            status: 'Critical SPOF',
            openTicketCount: 6,
            criticalOrHighCount: 4,
            blockedOrBlockingCount: 2,
            undocumentedTicketCount: 3,
            soloMaintainedDocCount: 2,
            undocumentedTicketKeys: ['REL-1', 'REL-2', 'REL-3'],
            soloDocTitles: ['Billing Runbook', 'OAuth Spec'],
            topBackup: { accountId: 'acc-maya', displayName: 'Maya Chen', score: 88 },
            riskDrivers: ['4 critical/high tickets', '2 solo-maintained docs'],
            riskBreakdown: [{ label: 'Critical tickets', points: 40 }],
          },
          {
            accountId: 'acc-maya',
            displayName: 'Maya Chen',
            walkAwayRiskScore: 22,
            status: 'Resilient',
            openTicketCount: 2,
            criticalOrHighCount: 0,
            blockedOrBlockingCount: 0,
            undocumentedTicketCount: 0,
            soloMaintainedDocCount: 0,
            undocumentedTicketKeys: [],
            soloDocTitles: [],
            topBackup: undefined,
            riskDrivers: [],
            riskBreakdown: [],
          },
        ],
      };
      mockHandoffService.analyzeTeamBusFactor.mockResolvedValue(report);

      const res = await getTeamBusFactorAction({ projectKey: 'REL' });

      expect(mockHandoffService.analyzeTeamBusFactor).toHaveBeenCalledWith('REL');
      expect(res).toEqual({
        projectKey: 'REL',
        teamResilienceScore: 64,
        scannedMemberCount: 2,
        criticalSpofCount: 1,
        totalUndocumentedTickets: 3,
        totalSoloDocs: 2,
        unassignedHighRiskCount: 1,
        singleUserConcentration: false,
        truncated: true,
        docsTruncated: false,
        confluencePartial: true,
        membersTruncated: true,
        members: [
          {
            displayName: 'Alex Rivera',
            accountId: 'acc-alex',
            walkAwayRiskScore: 84,
            status: 'Critical SPOF',
            openTicketCount: 6,
            criticalOrHighCount: 4,
            undocumentedTicketCount: 3,
            soloMaintainedDocCount: 2,
            topBackup: 'Maya Chen',
            riskDrivers: ['4 critical/high tickets', '2 solo-maintained docs'],
          },
          {
            displayName: 'Maya Chen',
            accountId: 'acc-maya',
            walkAwayRiskScore: 22,
            status: 'Resilient',
            openTicketCount: 2,
            criticalOrHighCount: 0,
            undocumentedTicketCount: 0,
            soloMaintainedDocCount: 0,
            topBackup: null,
            riskDrivers: [],
          },
        ],
      });
    });

    it('defaults projectKey to ALL when unspecified and returns { error } on failure', async () => {
      mockHandoffService.analyzeTeamBusFactor.mockResolvedValueOnce({
        generatedAt: '2026-12-10T11:00:00Z',
        projectKey: undefined,
        undocumentedHighRiskCount: 0,
        teamResilienceScore: 100,
        scannedMemberCount: 0,
        criticalSpofCount: 0,
        totalUndocumentedTickets: 0,
        totalSoloDocs: 0,
        unassignedHighRiskCount: 0,
        singleUserConcentration: false,
        members: [],
      });
      const okRes = await getTeamBusFactorAction();
      expect(mockHandoffService.analyzeTeamBusFactor).toHaveBeenCalledWith(undefined);
      expect(okRes).toMatchObject({
        projectKey: 'ALL',
        truncated: false,
        membersTruncated: false,
        members: [],
      });

      mockHandoffService.analyzeTeamBusFactor.mockRejectedValueOnce(
        new Error('Unable to scan project')
      );
      expect(await getTeamBusFactorAction()).toEqual({ error: 'Unable to scan project' });
    });
  });

  describe('executeTicketHandoffAction', () => {
    it('validates missing issueKey and newAssigneeAccountId', async () => {
      expect(await executeTicketHandoffAction({ newAssigneeAccountId: 'acc-maya' })).toEqual({
        error: 'issueKey is required to execute a ticket handoff.',
      });
      expect(await executeTicketHandoffAction({ issueKey: 'REL-12', newAssigneeAccountId: '  ' })).toEqual({
        error: 'newAssigneeAccountId is required to reassign the ticket.',
      });
      expect(mockHandoffService.prepareTicketHandoffInStudio).not.toHaveBeenCalled();
    });

    it('calls prepareTicketHandoffInStudio with trimmed inputs on happy path and catches errors', async () => {
      const serviceResult = {
        issueKey: 'REL-12',
        reviewUrl: 'https://demo.atlassian.net/jira/apps/app/env?handoff=preview-id',
        message: 'Review the assignee in Studio.',
      };
      mockHandoffService.prepareTicketHandoffInStudio.mockResolvedValueOnce(serviceResult);

      const okRes = await executeTicketHandoffAction({
        issueKey: '  REL-12  ',
        newAssigneeAccountId: '  acc-maya  ',
        handoffNotes: 'Deploy window is Thursday 2pm UTC.',
      });

      expect(mockHandoffService.prepareTicketHandoffInStudio).toHaveBeenCalledWith({
        issueKey: 'REL-12',
        newAssigneeAccountId: 'acc-maya',
        handoffNotes: 'Deploy window is Thursday 2pm UTC.',
      });
      expect(okRes).toEqual(serviceResult);

      mockHandoffService.prepareTicketHandoffInStudio.mockRejectedValueOnce(
        new Error('Assignee cannot be assigned to REL-12')
      );
      const errRes = await executeTicketHandoffAction({
        issueKey: 'REL-12',
        newAssigneeAccountId: 'acc-maya',
      });
      expect(errRes).toEqual({ error: 'Assignee cannot be assigned to REL-12' });
    });
  });
});

describe('jiraClient — project scan cap, continuity gap tasks, and backup doc review tasks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('fetchOpenIssuesForProject', () => {
    it('caps remote-link checks at 35 high-priority issues and propagates truncated flag', async () => {
      const raw40 = Array.from({ length: 40 }, (_, i) =>
        makeRawJiraIssue(`REL-${i + 1}`, {
          priority: 'High',
          statusName: 'To Do',
          statusCategoryKey: 'new',
        })
      );

      mockRequestJira.mockImplementation(async (path: string) => {
        if (path === '/rest/api/3/search/jql') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              issues: raw40,
              nextPageToken: 'page-token-2',
              isLast: false,
            }),
          };
        }
        const match = path.match(/^\/rest\/api\/3\/issue\/(REL-\d+)\/remotelink$/);
        if (match) {
          const num = match[1].replace('REL-', '');
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                globalId: `appId=conf&pageId=100${num}`,
                object: {
                  url: `https://demo.atlassian.net/wiki/pages/100${num}`,
                  title: `Runbook ${num}`,
                },
              },
            ],
          };
        }
        throw new Error(`Unexpected Jira path: ${path}`);
      });

      const { issues, truncated, docsTruncated } = await fetchOpenIssuesForProject('REL', 80);

      expect(truncated).toBe(true);
      expect(docsTruncated).toBe(true);
      expect(issues).toHaveLength(40);

      const remoteLinkCalls = mockRequestJira.mock.calls.filter(([path]) =>
        String(path).endsWith('/remotelink')
      );
      expect(remoteLinkCalls).toHaveLength(35);

      const first35 = issues.slice(0, 35);
      const remaining5 = issues.slice(35);
      expect(first35.every((issue) => issue.docsChecked === true)).toBe(true);
      expect(first35.every((issue) => issue.remoteConfluencePageIds.length === 1)).toBe(true);
      expect(remaining5.every((issue) => issue.docsChecked === false)).toBe(true);
      expect(remaining5.every((issue) => issue.remoteConfluencePageIds.length === 0)).toBe(true);

      const [, searchInit] = mockRequestJira.mock.calls[0] as [string, { body: string }];
      const searchBody = JSON.parse(searchInit.body) as { jql: string };
      expect(searchBody.jql).toContain('project = "REL"');
      expect(searchBody.jql).toContain('statusCategory != Done');
    });

    it('skips remote-link checks for low-priority non-active issues and throws on search failure', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            issues: [
              makeRawJiraIssue('REL-1', {
                priority: 'Low',
                statusName: 'To Do',
                statusCategoryKey: 'new',
              }),
              makeRawJiraIssue('REL-2', {
                priority: 'Low',
                statusName: 'In Progress',
                statusCategoryKey: 'indeterminate',
              }),
            ],
            isLast: true,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => [],
        });

      const { issues, truncated, docsTruncated } = await fetchOpenIssuesForProject();
      expect(truncated).toBe(false);
      expect(docsTruncated).toBe(false);
      expect(issues[0].docsChecked).toBe(false);
      expect(issues[1].docsChecked).toBe(true);
      expect(mockRequestJira).toHaveBeenCalledTimes(2);

      mockRequestJira.mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => 'Internal error',
      });
      await expect(fetchOpenIssuesForProject('REL')).rejects.toThrow(
        /Jira project scan failed \(500\)/
      );
    });

    it('reports incomplete documentation coverage when a selected Jira link check fails', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ issues: [makeRawJiraIssue('REL-1', { priority: 'High' })], isLast: true }),
        })
        .mockResolvedValueOnce({ ok: false, status: 403 });

      const result = await fetchOpenIssuesForProject('REL');
      expect(result.docsTruncated).toBe(true);
      expect(result.issues[0].docsChecked).toBe(false);
    });
  });

  describe('findOpenContinuityGapTask & createContinuityGapJiraTask', () => {
    it('queries duplicate tasks with baton-continuity-gap and sanitized baton-owner label', async () => {
      mockRequestJira.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          issues: [
            {
              key: 'REL-77',
              fields: { summary: 'Close tribal knowledge gaps for Alex Rivera' },
            },
          ],
        }),
      });

      const existing = await findOpenContinuityGapTask('REL', '5b10ac8d:82e05b-22cc7d4ef5', 12345);

      expect(existing).toEqual({
        key: 'REL-77',
        summary: 'Close tribal knowledge gaps for Alex Rivera',
      });
      const [path, init] = mockRequestJira.mock.calls[0] as [string, { body: string }];
      expect(path).toBe('/rest/api/3/search/jql');
      const parsed = JSON.parse(init.body) as { jql: string; maxResults: number };
      expect(parsed.maxResults).toBe(1);
      expect(parsed).toMatchObject({ reconcileIssues: [12345] });
      expect(parsed.jql).toContain('project = "REL"');
      expect(parsed.jql).toContain('labels = "baton-continuity-gap"');
      expect(parsed.jql).toContain('labels = "baton-owner-82e05b22cc7d4ef5"');
      expect(parsed.jql).toContain('statusCategory != Done');
    });

    it('recovers a task by its request label even if it is already closed', async () => {
      mockRequestJira.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [{ id: '12345', key: 'REL-88', fields: { summary: 'Close documentation gaps' } }],
        }),
      });
      await expect(findContinuityGapTaskByRequest('baton-request-123')).resolves.toMatchObject({
        id: 12345,
        key: 'REL-88',
      });
      const [, init] = mockRequestJira.mock.calls[0];
      expect(JSON.parse(init.body).jql).toBe('labels = "baton-request-123"');
    });

    it('returns null for an empty search and reports Jira search failures', async () => {
      mockRequestJira.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ issues: [] }),
      });
      expect(await findOpenContinuityGapTask('REL', 'acc-alex')).toBeNull();

      mockRequestJira.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(findOpenContinuityGapTask('REL', 'acc-alex')).rejects.toThrow(/check for an existing continuity task/i);
    });

    it('resolves project issue type and posts expected fields, labels, and ADF description', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            issueTypes: [
              { name: 'Sub-task', subtask: true },
              { name: 'Story', subtask: false },
              { name: 'Task', subtask: false },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ id: '12345', key: 'REL-120' }),
        });

      const created = await createContinuityGapJiraTask({
        projectKey: 'REL',
        targetAccountId: 'acc:alex-001!',
        assigneeAccountId: 'acc-alex',
        summary: 'Document critical Q4 runbooks',
        requestLabel: 'baton-request-123',
        descriptionLines: ['Line 1: Link runbook to REL-12', '   ', 'Line 2: Add backup editor'],
      });

      expect(created).toEqual({ id: 12345, key: 'REL-120' });
      expect(mockRequestJira).toHaveBeenNthCalledWith(1, '/rest/api/3/project/REL');

      const [createPath, createInit] = mockRequestJira.mock.calls[1] as [
        string,
        { method: string; body: string },
      ];
      expect(createPath).toBe('/rest/api/3/issue');
      expect(createInit.method).toBe('POST');

      const payload = JSON.parse(createInit.body) as {
        fields: {
          project: { key: string };
          issuetype: { name: string };
          summary: string;
          assignee: { accountId: string };
          labels: string[];
          description: { type: string; version: number; content: Array<{ content: Array<{ text: string }> }> };
        };
      };
      expect(payload.fields.project).toEqual({ key: 'REL' });
      expect(payload.fields.issuetype).toEqual({ name: 'Task' });
      expect(payload.fields.summary).toBe('Document critical Q4 runbooks');
      expect(payload.fields.assignee).toEqual({ accountId: 'acc-alex' });
      expect(payload.fields.labels).toEqual(['baton-continuity-gap', 'baton-owner-accalex001', 'baton-request-123']);
      expect(payload.fields.description).toEqual({
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Line 1: Link runbook to REL-12' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Line 2: Add backup editor' }] },
        ],
      });
    });

    it('falls back to first non-subtask issue type when Task is absent and throws on create failure', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            issueTypes: [
              { name: 'Sub-task', subtask: true },
              { name: 'Story', subtask: false },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ id: '12346', key: 'ENG-9' }),
        });

      const created = await createContinuityGapJiraTask({
        projectKey: 'ENG',
        targetAccountId: '---',
        assigneeAccountId: 'acc-maya',
        summary: 'Close gaps',
        descriptionLines: ['Ensure backup coverage'],
      });
      expect(created).toEqual({ id: 12346, key: 'ENG-9' });

      const [, createInit] = mockRequestJira.mock.calls[1] as [string, { body: string }];
      const parsed = JSON.parse(createInit.body) as {
        fields: { issuetype: { name: string }; labels: string[] };
      };
      expect(parsed.fields.issuetype.name).toBe('Story');
      expect(parsed.fields.labels).toEqual(['baton-continuity-gap', 'baton-owner-unknown']);

      mockRequestJira
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'Summary missing' });
      await expect(
        createContinuityGapJiraTask({
          projectKey: 'ENG',
          targetAccountId: 'acc-alex',
          assigneeAccountId: 'acc-alex',
          summary: '',
          descriptionLines: ['Note'],
        })
      ).rejects.toThrow(/Failed to create Continuity Gap Task \(400\)/);
    });
  });

  describe('createBackupDocReviewJiraTask', () => {
    it('creates a Jira task with baton-doc-backup-review label and attaches the Confluence remote link', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ issueTypes: [{ name: 'Task', subtask: false }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ key: 'REL-200' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          text: async () => '',
        });

      const res = await createBackupDocReviewJiraTask({
        projectKey: 'REL',
        pageId: '555',
        pageTitle: 'Billing Rollback Runbook',
        pageUrl: '/wiki/spaces/ENG/pages/555',
        assigneeAccountId: 'acc-maya',
        outgoingDisplayName: 'Alex Rivera',
        notes: 'Please verify staging steps before PTO.',
      });

      expect(res).toEqual({ key: 'REL-200' });

      const [issuePath, issueInit] = mockRequestJira.mock.calls[1] as [string, { body: string }];
      expect(issuePath).toBe('/rest/api/3/issue');
      const issueBody = JSON.parse(issueInit.body) as {
        fields: {
          summary: string;
          labels: string[];
          assignee: { accountId: string };
          description: { content: Array<{ content: Array<{ text: string }> }> };
        };
      };
      expect(issueBody.fields.labels).toEqual(['baton-doc-backup-review']);
      expect(issueBody.fields.summary).toBe(
        '[Baton Doc Review] Co-own a Confluence page'
      );
      expect(issueBody.fields.assignee).toEqual({ accountId: 'acc-maya' });
      const descText = issueBody.fields.description.content
        .map((p) => p.content[0]?.text ?? '')
        .join('\n');
      expect(descText).not.toContain('Billing Rollback Runbook');
      expect(descText).toContain('Alex Rivera');
      expect(descText).toContain('Manager Notes: Please verify staging steps before PTO.');

      const [linkPath, linkInit] = mockRequestJira.mock.calls[3] as [string, { body: string }];
      expect(linkPath).toBe('/rest/api/3/issue/REL-200/remotelink');
      const linkBody = JSON.parse(linkInit.body) as {
        globalId: string;
        object: { url: string; title: string };
      };
      expect(linkBody.globalId).toBe('appId=baton&pageId=555');
      expect(linkBody.object).toEqual({
        url: 'https://demo.atlassian.net/wiki/pages/555',
        title: 'Confluence documentation',
      });
    });

    it('succeeds non-fatally if attaching the Confluence remote link fails', async () => {
      mockRequestJira
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ issueTypes: [{ name: 'Task', subtask: false }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ key: 'REL-201' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          text: async () => 'Remote link service unavailable',
        });

      const res = await createBackupDocReviewJiraTask({
        projectKey: 'REL',
        pageId: '555',
        pageTitle: 'Billing Rollback Runbook',
        pageUrl: '/wiki/spaces/ENG/pages/555',
        assigneeAccountId: 'acc-maya',
        outgoingDisplayName: 'Alex Rivera',
      });

      expect(res).toEqual({ key: 'REL-201', linkFailed: true });
      expect(mockRequestJira).toHaveBeenCalledTimes(4);
    });
  });
});

describe('gapRemediationService helpers (src/engine/gapRemediationService.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('linkExistingDocToTicket links the Confluence page and returns link_existing result', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        text: async () => '',
      });

    const result = await linkExistingDocToTicket({
      issueKey: 'REL-10',
      pageId: '888',
      pageTitle: 'Auth Architecture Spec',
      pageUrl: '/wiki/spaces/ENG/pages/888',
    });

    expect(result).toEqual({
      success: true,
      action: 'link_existing',
      targetId: 'REL-10',
      pageId: '888',
      pageTitle: 'Auth Architecture Spec',
      pageUrl: '/wiki/spaces/ENG/pages/888',
      message: 'Linked "Auth Architecture Spec" to REL-10.',
    });

    const [linkPath, linkInit] = mockRequestJira.mock.calls[1] as [string, { body: string }];
    expect(linkPath).toBe('/rest/api/3/issue/REL-10/remotelink');
    const linkBody = JSON.parse(linkInit.body) as {
      globalId: string;
      object: { url: string; title: string };
    };
    expect(linkBody.globalId).toBe('appId=baton&pageId=888');
    expect(linkBody.object).toEqual({
      url: 'https://demo.atlassian.net/wiki/pages/888',
      title: 'Confluence documentation',
    });
  });

  it('nudgeOwnerForTicketDoc posts a Jira documentation nudge comment and returns nudge_owner result', async () => {
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      status: 201,
      text: async () => '',
    });

    const result = await nudgeOwnerForTicketDoc({
      issueKey: 'REL-11',
      outgoingDisplayName: 'Alex Rivera',
    });

    expect(result).toEqual({
      success: true,
      action: 'nudge_owner',
      targetId: 'REL-11',
      message: 'Posted a documentation nudge comment on REL-11.',
    });

    const [commentPath, commentInit] = mockRequestJira.mock.calls[0] as [
      string,
      { method: string; body: string },
    ];
    expect(commentPath).toBe('/rest/api/3/issue/REL-11/comment');
    expect(commentInit.method).toBe('POST');
    const commentBody = JSON.parse(commentInit.body) as {
      body: { content: Array<{ content: Array<{ text: string }> }> };
    };
    const commentText = commentBody.body.content.map((p) => p.content[0]?.text ?? '').join('\n');
    expect(commentText).toContain('[Baton Documentation Request]');
    expect(commentText).toContain('Hi Alex Rivera');
  });

  it('recovers an uncertain review POST by label and refuses duplicates during search lag', async () => {
    const input = { projectKey: 'REL', pageId: '555', pageTitle: 'Runbook', pageUrl: '',
      assigneeAccountId: 'maya', outgoingDisplayName: 'Alex' };
    mockRequestJira.mockResolvedValueOnce({ ok: true, json: async () => ({ issueTypes: [] }) })
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ issues: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ issues: [{ key: 'REL-42' }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) })
      .mockResolvedValueOnce({ ok: true });
    await expect(assignBackupDocReview(input)).rejects.toThrow(/unconfirmed/);
    await expect(assignBackupDocReview(input)).rejects.toThrow(/matching review/);
    expect(await assignBackupDocReview(input)).toMatchObject({ createdIssueKey: 'REL-42', success: true });
    expect(mockRequestJira.mock.calls.filter(([path]) => path === '/rest/api/3/issue')).toHaveLength(1);
    const label = JSON.parse(mockRequestJira.mock.calls[1][1].body).fields.labels[1];
    expect(JSON.parse(mockRequestJira.mock.calls[3][1].body).jql).toContain(label);
  });

  it('repairs a failed review link without creating a second Jira task', async () => {
    const site = { ok: true, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) };
    mockRequestJira
      .mockResolvedValueOnce({ ok: true, json: async () => ({ issueTypes: [{ name: 'Task' }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ key: 'REL-99' }) })
      .mockResolvedValueOnce(site)
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'Unavailable' })
      .mockResolvedValueOnce(site)
      .mockResolvedValueOnce({ ok: true });
    const result = await assignBackupDocReview({
      projectKey: 'REL', pageId: '555', pageTitle: 'Runbook', pageUrl: '',
      assigneeAccountId: 'maya', outgoingDisplayName: 'Alex',
    });
    expect(result).toMatchObject({ success: false, createdIssueKey: 'REL-99', pageId: '555' });
    const linked = await linkExistingDocToTicket({
      issueKey: result.createdIssueKey!, pageId: result.pageId!, pageTitle: 'Confluence documentation', pageUrl: '',
    });
    expect(linked.success).toBe(true);
    const paths = mockRequestJira.mock.calls.map(([path]) => String(path));
    expect(paths.filter(path => path === '/rest/api/3/issue')).toHaveLength(1);
    expect(paths.filter(path => path.endsWith('/REL-99/remotelink'))).toHaveLength(2);
  });

  it('assignBackupDocReview creates a backup review Jira task and returns backup_review result', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ issueTypes: [{ name: 'Task', subtask: false }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ key: 'REL-305' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        text: async () => '',
      });

    const result = await assignBackupDocReview({
      projectKey: 'REL',
      pageId: '999',
      pageTitle: 'Deploy Playbook',
      pageUrl: '/wiki/spaces/OPS/pages/999',
      assigneeAccountId: 'acc-maya',
      outgoingDisplayName: 'Alex Rivera',
      notes: 'Co-edit before Friday release.',
    });

    expect(result).toEqual({
      success: true,
      action: 'backup_review',
      targetId: '999',
      createdIssueKey: 'REL-305',
      pageId: '999',
      pageTitle: 'Deploy Playbook',
      pageUrl: '/wiki/spaces/OPS/pages/999',
      message: 'Created backup review task REL-305 for "Deploy Playbook".',
    });

    const [issuePath, issueInit] = mockRequestJira.mock.calls[1] as [string, { body: string }];
    expect(issuePath).toBe('/rest/api/3/issue');
    const issueBody = JSON.parse(issueInit.body) as { fields: { labels: string[] } };
    expect(issueBody.fields.labels).toEqual(['baton-doc-backup-review', expect.stringMatching(/^baton-request-/)]);
    expect(mockRequestJira.mock.calls[3][0]).toBe('/rest/api/3/issue/REL-305/remotelink');
  });

  it('bulkDraftAndLinkRunbooks deduplicates duplicate and mixed-case issue keys', async () => {
    // 1. getSiteBaseUrl
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
    });
    // 2. fetchSingleIssue(REL-10)
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        id: '10',
        key: 'REL-10',
        fields: {
          summary: 'Gateway hotfix',
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          priority: { name: 'High' },
          project: { key: 'REL' },
          comment: { comments: [] },
          issuelinks: [],
          watches: { watchCount: 1 },
        },
      }),
    });
    // 3. fetchRemoteConfluenceLinks(REL-10)
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [],
    });
    // 4. createConfluenceRunbookStub
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        id: '777',
        title: 'Runbook: REL-10 — Gateway hotfix',
        _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/ENG/pages/777' },
      }),
    });
    // 5. linkConfluencePageToJiraIssue + 6. postJiraComment
    mockRequestJira.mockResolvedValueOnce({ ok: true, status: 201, text: async () => '' });
    mockRequestJira.mockResolvedValueOnce({ ok: true, status: 201, text: async () => '' });

    const res = await bulkDraftAndLinkRunbooks({
      issueKeys: ['rel-10', 'REL-10', ' REL-10 '],
      spaceId: 'space-1',
    });

    expect(res.succeeded).toHaveLength(1);
    expect(res.failed).toHaveLength(0);
    expect(mockRequestConfluence).toHaveBeenCalledTimes(1);
  });
});
