import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutedHandoffPlan, HandoffAcknowledgment } from '../src/engine/types';

// In-memory KVS double supporting get/set/delete/query(beginsWith + limit + cursor)
const kvsStore = vi.hoisted(() => new Map<string, unknown>());

const mockKvs = vi.hoisted(() => ({
  get: vi.fn(async (key: string) => kvsStore.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    kvsStore.set(key, value);
  }),
  delete: vi.fn(async (key: string) => {
    kvsStore.delete(key);
  }),
  query: vi.fn(() => {
    let prefix = '';
    let maxLimit = 10;
    let startAfter = 0;
    const builder = {
      where: (_prop: string, cond: { value: string }) => {
        prefix = cond.value;
        return builder;
      },
      limit: (n: number) => {
        maxLimit = n;
        return builder;
      },
      cursor: (c: string) => {
        startAfter = Number(c);
        return builder;
      },
      getMany: async () => {
        const matching = Array.from(kvsStore.entries())
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        const slice = matching.slice(startAfter, startAfter + maxLimit);
        const nextIndex = startAfter + slice.length;
        return {
          results: slice.map(([key, value]) => ({ key, value })),
          nextCursor: nextIndex < matching.length ? String(nextIndex) : undefined,
        };
      },
    };
    return builder;
  }),
}));

const mockRequestJira = vi.hoisted(() => vi.fn());
const mockRequestConfluence = vi.hoisted(() => vi.fn());

vi.mock('@forge/kvs', () => ({
  kvs: mockKvs,
  WhereConditions: {
    beginsWith: (value: string) => ({ type: 'beginsWith', value }),
  },
}));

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

import {
  buildPlanKey,
  clearActiveIssuePointer,
  findLatestActivePlanForIssue,
  findLatestActivePlanForUser,
  getHandoffPlanById,
  getRawHandoffPlanById,
  hydratePlans,
  markPlanTwgIngested,
  queryHandoffPlans,
  saveHandoffPlan,
  saveTicketAcknowledgment,
} from '../src/engine/historyStore';
import {
  buildAdfDoc,
  countOpenWipByAssignee,
  createBackupDocReviewJiraTask,
  fetchIssuesByKeys,
  fetchOpenIssuesForUser,
  linkConfluencePageToJiraIssue,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
} from '../src/engine/jiraClient';
import {
  createConfluenceRunbookStub,
  fetchConfluencePageDetailsById,
  fetchConfluencePagesForUser,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from '../src/engine/confluenceClient';

function makePlan(id: string, executedAt: string, issueKey = 'REL-1'): ExecutedHandoffPlan {
  return {
    id,
    executedAt,
    executedByAccountId: 'acc-mgr',
    outgoingAccountId: 'acc-alex',
    outgoingDisplayName: 'Alex Rivera',
    projectKey: 'REL',
    totalTickets: 1,
    reassignedCount: 1,
    criticalOrHighRiskCount: 1,
    tribalKnowledgeGapCount: 0,
    twgIngested: false,
    tickets: [
      {
        issueKey,
        summary: 'Task',
        riskLevel: 'High',
        riskScore: 60,
        newAssigneeAccountId: 'acc-maya',
        newAssigneeDisplayName: 'Maya Chen',
        reassigned: true,
        commentPosted: true,
      },
    ],
  };
}

describe('historyStore — KVS indexing, pagination, and concurrent acks', () => {
  beforeEach(() => {
    kvsStore.clear();
    vi.clearAllMocks();
  });

  it('finds plans past the 50-plan boundary in O(1) via plan-id index and active-issue pointer', async () => {
    const oldest = makePlan('plan-old-1', '2026-01-01T00:00:00.000Z', 'REL-OLD');
    await saveHandoffPlan(oldest);

    for (let i = 0; i < 55; i++) {
      const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString();
      await saveHandoffPlan(makePlan(`plan-new-${i}`, ts, `REL-${i}`));
    }

    const foundById = await getHandoffPlanById('plan-old-1');
    expect(foundById?.id).toBe('plan-old-1');

    const foundByIssue = await findLatestActivePlanForIssue('REL-OLD');
    expect(foundByIssue?.id).toBe('plan-old-1');

    // Removing active status clears active-issue pointer cleanly
    await saveHandoffPlan({ ...oldest, rolledBackAt: '2026-06-02T00:00:00.000Z' });
    const afterRollback = await findLatestActivePlanForIssue('REL-OLD');
    expect(afterRollback).toBeUndefined();
  });

  it('findLatestActivePlanForIssue returns undefined in O(1) without scanning KVS history on pointer miss', async () => {
    await saveHandoffPlan(makePlan('plan-1', '2026-12-01T00:00:00.000Z', 'REL-1'));
    mockKvs.query.mockClear();

    const missing = await findLatestActivePlanForIssue('REL-NEVER-HANDED-OFF');
    expect(missing).toBeUndefined();
    expect(mockKvs.query).not.toHaveBeenCalled();
  });

  it('stores per-ticket acknowledgments separately so concurrent sign-offs never overwrite each other', async () => {
    const plan = makePlan('plan-concurrent', '2026-12-10T10:00:00.000Z', 'REL-1');
    plan.tickets.push({
      issueKey: 'REL-2',
      summary: 'Task 2',
      riskLevel: 'Medium',
      riskScore: 30,
      newAssigneeAccountId: 'acc-sam',
      newAssigneeDisplayName: 'Sam Patel',
      reassigned: true,
      commentPosted: true,
    });
    await saveHandoffPlan(plan);

    const ack1: HandoffAcknowledgment = {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    };
    const ack2: HandoffAcknowledgment = {
      issueKey: 'REL-2',
      acknowledgedByAccountId: 'acc-sam',
      acknowledgedByDisplayName: 'Sam Patel',
      acknowledgedAt: '2026-12-10T11:00:01.000Z',
    };

    await Promise.all([
      saveTicketAcknowledgment(plan.id, ack1),
      saveTicketAcknowledgment(plan.id, ack2),
    ]);

    const loaded = await getHandoffPlanById(plan.id);
    expect(loaded?.acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(loaded?.acknowledgments?.['REL-2']?.acknowledgedByAccountId).toBe('acc-sam');

    const { plans } = await queryHandoffPlans({ limit: 5 });
    const listed = await hydratePlans(plans);
    expect(Object.keys(listed[0].acknowledgments ?? {})).toHaveLength(2);

    const raw = await getRawHandoffPlanById(plan.id);
    expect(raw?.acknowledgments).toBeUndefined();
  });

  it('markPlanTwgIngested re-reads fresh state without hydrating or inlining per-ticket acks', async () => {
    const plan = makePlan('plan-backfill', '2026-12-10T10:00:00.000Z');
    await saveHandoffPlan(plan);
    await saveTicketAcknowledgment(plan.id, {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    });
    await saveHandoffPlan({ ...plan, rolledBackAt: '2026-12-10T12:00:00.000Z' });

    mockKvs.query.mockClear();
    await markPlanTwgIngested(plan.id, 'twg:conn-1:plan-backfill');
    // Must not run an ack query when marking TWG ingestion
    expect(mockKvs.query).not.toHaveBeenCalled();

    const rawStored = kvsStore.get(buildPlanKey(plan)) as ExecutedHandoffPlan | undefined;
    expect(rawStored?.twgIngested).toBe(true);
    expect(rawStored?.rolledBackAt).toBe('2026-12-10T12:00:00.000Z');
    expect(rawStored?.acknowledgments).toBeUndefined();

    // Hydrated read still merges the separate per-ticket ack
    const latest = await getHandoffPlanById(plan.id);
    expect(latest?.acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(buildPlanKey(plan)).toContain('baton:plan:');
  });

  it('clears active-issue pointers for partially reclaimed tickets while keeping unreclaimed ones active', async () => {
    const plan: ExecutedHandoffPlan = {
      ...makePlan('plan-partial-reclaim', '2026-12-10T10:00:00.000Z'),
      totalTickets: 2,
      reassignedCount: 2,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket 1',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Ticket 2',
          riskLevel: 'High',
          riskScore: 55,
          newAssigneeAccountId: 'acc-sam',
          newAssigneeDisplayName: 'Sam Patel',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    await saveHandoffPlan(plan);
    expect((await findLatestActivePlanForIssue('REL-1'))?.id).toBe(plan.id);
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);

    await saveHandoffPlan({ ...plan, reclaimedIssueKeys: ['REL-1'] });
    expect(await findLatestActivePlanForIssue('REL-1')).toBeUndefined();
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);
  });

  it('clears active-issue pointers for partially rolled-back tickets and supports clearActiveIssuePointer', async () => {
    const plan: ExecutedHandoffPlan = {
      ...makePlan('plan-partial-rb', '2026-12-10T10:00:00.000Z'),
      totalTickets: 2,
      reassignedCount: 2,
      tickets: [
        {
          issueKey: 'REL-1',
          summary: 'Ticket 1',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya Chen',
          reassigned: true,
          commentPosted: true,
        },
        {
          issueKey: 'REL-2',
          summary: 'Ticket 2',
          riskLevel: 'High',
          riskScore: 55,
          newAssigneeAccountId: 'acc-sam',
          newAssigneeDisplayName: 'Sam Patel',
          reassigned: true,
          commentPosted: true,
        },
      ],
    };

    await saveHandoffPlan(plan);
    await saveHandoffPlan({ ...plan, rolledBackIssueKeys: ['REL-1'] });
    expect(await findLatestActivePlanForIssue('REL-1')).toBeUndefined();
    expect((await findLatestActivePlanForIssue('REL-2'))?.id).toBe(plan.id);

    await clearActiveIssuePointer('rel-2');
    expect(await findLatestActivePlanForIssue('REL-2')).toBeUndefined();
  });

  it('normalizes lowercase issue keys for active-issue lookup and per-ticket acknowledgments', async () => {
    const plan = makePlan('plan-case', '2026-12-10T10:00:00.000Z', 'REL-42');
    await saveHandoffPlan(plan);

    const found = await findLatestActivePlanForIssue('  rel-42 ');
    expect(found?.id).toBe('plan-case');

    await saveTicketAcknowledgment(plan.id, {
      issueKey: 'rel-42',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T11:00:00.000Z',
    });

    const loaded = await getHandoffPlanById(plan.id);
    expect(loaded?.acknowledgments?.['REL-42']?.issueKey).toBe('REL-42');
    expect(loaded?.acknowledgments?.['REL-42']?.acknowledgedByAccountId).toBe('acc-maya');
  });

  it('maintains per-user active plan pointer across >50 other plans and clears on rollback or reclaim', async () => {
    const alexPlan: ExecutedHandoffPlan = {
      ...makePlan('plan-alex-active', '2026-01-01T00:00:00.000Z', 'REL-100'),
      outgoingAccountId: '712020:alex-uuid-1234',
    };
    await saveHandoffPlan(alexPlan);

    // 55 plans in other departments
    for (let i = 0; i < 55; i++) {
      const ts = new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString();
      await saveHandoffPlan({
        ...makePlan(`plan-other-${i}`, ts, `OPS-${i}`),
        outgoingAccountId: `acc-other-${i}`,
        projectKey: 'OPS',
      });
    }

    mockKvs.query.mockClear();
    const found = await findLatestActivePlanForUser('712020:alex-uuid-1234');
    expect(found?.id).toBe('plan-alex-active');

    // Reclaiming clears the user-active pointer
    await saveHandoffPlan({ ...alexPlan, reclaimedAt: '2026-06-05T00:00:00.000Z' });
    expect(await findLatestActivePlanForUser('712020:alex-uuid-1234')).toBeUndefined();
  });

  it('queryHandoffPlans paginates raw pages without ack queries and hydratePlans skips rolled-back plans', async () => {
    const activePlan = makePlan('plan-active', '2026-12-10T12:00:00.000Z', 'REL-1');
    const rolledBackPlan: ExecutedHandoffPlan = {
      ...makePlan('plan-rb', '2026-12-10T11:00:00.000Z', 'REL-2'),
      rolledBackAt: '2026-12-10T11:30:00.000Z',
    };
    await saveHandoffPlan(activePlan);
    await saveHandoffPlan(rolledBackPlan);
    await saveTicketAcknowledgment(activePlan.id, {
      issueKey: 'REL-1',
      acknowledgedByAccountId: 'acc-maya',
      acknowledgedByDisplayName: 'Maya Chen',
      acknowledgedAt: '2026-12-10T12:05:00.000Z',
    });

    mockKvs.query.mockClear();
    const page1 = await queryHandoffPlans({ limit: 1 });
    expect(page1.plans).toHaveLength(1);
    expect(page1.plans[0].id).toBe('plan-active');
    expect(page1.plans[0].acknowledgments).toBeUndefined();
    expect(page1.nextCursor).toBeDefined();
    // Only 1 query call (plans page), zero ack hydration queries
    expect(mockKvs.query).toHaveBeenCalledTimes(1);

    const page2 = await queryHandoffPlans({ limit: 1, cursor: page1.nextCursor });
    expect(page2.plans).toHaveLength(1);
    expect(page2.plans[0].id).toBe('plan-rb');

    mockKvs.query.mockClear();
    const hydrated = await hydratePlans([...page1.plans, ...page2.plans]);
    expect(hydrated[0].acknowledgments?.['REL-1']?.acknowledgedByAccountId).toBe('acc-maya');
    expect(hydrated[1].acknowledgments).toBeUndefined();
    // Only 1 ack query (for activePlan); rolledBackPlan was skipped
    expect(mockKvs.query).toHaveBeenCalledTimes(1);
  });
});

describe('jiraClient — pagination, retries, ADF, and batch fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds ADF documents skipping blank lines', () => {
    const doc = buildAdfDoc(['Line 1', '   ', 'Line 2']) as {
      content: Array<{ content: Array<{ text: string }> }>;
    };
    expect(doc.content).toHaveLength(2);
    expect(doc.content[1].content[0].text).toBe('Line 2');
  });

  it('paginates countOpenWipByAssignee across nextPageToken pages', async () => {
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            { fields: { assignee: { accountId: 'acc-maya' } } },
            { fields: { assignee: { accountId: 'acc-maya' } } },
          ],
          nextPageToken: 'page-2',
          isLast: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            { fields: { assignee: { accountId: 'acc-maya' } } },
            { fields: { assignee: { accountId: 'acc-sam' } } },
          ],
          isLast: true,
        }),
      });

    const wip = await countOpenWipByAssignee('REL');
    expect(wip).toEqual({ 'acc-maya': 3, 'acc-sam': 1 });
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
  });

  it('fetchOpenIssuesForUser reports truncated flag and retries HTTP 429 on remote links', async () => {
    mockRequestJira
      // 1. search/jql
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            {
              id: '1',
              key: 'REL-1',
              fields: {
                summary: 'Urgent',
                status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                priority: { name: 'High' },
                project: { key: 'REL' },
                updated: '2026-12-10T00:00:00Z',
                comment: { comments: [] },
                issuelinks: [],
                watches: { watchCount: 1 },
              },
            },
          ],
          nextPageToken: 'more-pages',
          isLast: false,
        }),
      })
      // 2. remotelink returns 429 first
      .mockResolvedValueOnce({ ok: false, status: 429 })
      // 3. remotelink succeeds on retry
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          {
            globalId: 'appId=abc&pageId=777',
            object: { url: 'https://demo.atlassian.net/wiki/pages/777', title: 'Runbook' },
          },
        ],
      });

    const { issues, truncated } = await fetchOpenIssuesForUser('acc-alex', 'REL');
    expect(truncated).toBe(true);
    expect(issues).toHaveLength(1);
    expect(issues[0].remoteConfluencePageIds).toEqual(['777']);
    expect(issues[0].docsChecked).toBe(true);
  });

  it('listAssignableUsers queries up to 1000 users in one single-project request with query= and filters out bots/inactive accounts', async () => {
    const rawUsers = [
      ...Array.from({ length: 51 }, (_, idx) => ({
        accountId: `u-${idx}`,
        displayName: `User ${idx}`,
        accountType: 'atlassian',
        active: true,
      })),
      { accountId: 'u-bot', displayName: 'Automation for Jira', accountType: 'atlassian', active: true },
      { accountId: 'u-old', displayName: 'Former User', accountType: 'atlassian', active: false },
      { accountId: 'u-app', displayName: 'App Bot', accountType: 'app', active: true },
    ];
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => rawUsers,
    });

    const users = await listAssignableUsers('REL');
    expect(users).toHaveLength(51);
    expect(users[50].accountId).toBe('u-50');
    expect(mockRequestJira).toHaveBeenCalledTimes(1);
    expect(String(mockRequestJira.mock.calls[0][0])).toContain(
      '/rest/api/3/user/assignable/search?project=REL&query=&maxResults=1000&startAt=0'
    );
  });

  it('fetchIssuesByKeys batches multiple keys in 1 JQL call and skips remotelinks when disabled', async () => {
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        issues: [
          { id: '1', key: 'REL-1', fields: { summary: 'One', status: { name: 'Done', statusCategory: { key: 'done' } } } },
          { id: '2', key: 'REL-2', fields: { summary: 'Two', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
        ],
      }),
    });

    const issues = await fetchIssuesByKeys(['REL-1', 'REL-2'], { includeRemoteLinks: false });
    expect(issues.map((i) => i.key)).toEqual(['REL-1', 'REL-2']);
    expect(mockRequestJira).toHaveBeenCalledTimes(1);
  });

  it('fetchIssuesByKeys falls back per key when Jira returns HTTP 400 due to a deleted or hidden key', async () => {
    mockRequestJira
      // Batch JQL fails with 400 because REL-2 was deleted
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => "The value 'REL-2' does not exist for the field 'key'",
      })
      // Individual fetch for REL-1 succeeds
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: '1',
          key: 'REL-1',
          fields: { summary: 'Surviving issue', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
        }),
      })
      // Individual fetch for REL-2 returns 404
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
      });

    const issues = await fetchIssuesByKeys(['REL-1', 'REL-2'], {
      includeRemoteLinks: false,
      fields: ['summary', 'status'],
    });
    expect(issues.map((i) => i.key)).toEqual(['REL-1']);
    expect(issues[0].summary).toBe('Surviving issue');
    expect(mockRequestJira).toHaveBeenCalledTimes(3);
  });

  it('listAssignableUsers paginates /rest/api/3/users/search org-wide without multiProjectSearch intersection', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      accountId: `u-${i}`,
      displayName: `User ${i}`,
      accountType: 'atlassian',
      active: true,
    }));
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => page1,
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { accountId: 'u-100', displayName: 'Maya Chen', accountType: 'atlassian', active: true },
          { accountId: 'u-inactive', displayName: 'Old User', accountType: 'atlassian', active: false },
        ],
      });

    const orgUsers = await listAssignableUsers();
    expect(orgUsers).toHaveLength(101);
    expect(orgUsers[100].accountId).toBe('u-100');
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
    expect(String(mockRequestJira.mock.calls[0][0])).toBe(
      '/rest/api/3/users/search?maxResults=100&startAt=0'
    );
    expect(String(mockRequestJira.mock.calls[1][0])).toBe(
      '/rest/api/3/users/search?maxResults=100&startAt=100'
    );
  });

  it('reassignJiraIssue and postJiraComment send expected Jira REST payloads and surface HTTP errors', async () => {
    mockRequestJira
      .mockResolvedValueOnce({ ok: true, status: 204 })
      .mockResolvedValueOnce({ ok: false, status: 403, text: async () => 'Assign denied' })
      .mockResolvedValueOnce({ ok: true, status: 201 })
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'Invalid body' });

    await reassignJiraIssue('REL-12', 'acc-maya');
    expect(mockRequestJira).toHaveBeenNthCalledWith(
      1,
      '/rest/api/3/issue/REL-12/assignee',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ accountId: 'acc-maya' }),
      })
    );

    await expect(reassignJiraIssue('REL-12', 'acc-bad')).rejects.toThrow(
      /Failed to reassign REL-12 \(403\)/
    );

    await postJiraComment('REL-12', 'Line A\n\nLine B');
    const [commentPath, commentInit] = mockRequestJira.mock.calls[2] as [
      string,
      { method: string; body: string },
    ];
    expect(commentPath).toBe('/rest/api/3/issue/REL-12/comment');
    expect(commentInit.method).toBe('POST');
    const commentBody = JSON.parse(commentInit.body) as {
      body: { type: string; content: Array<{ content: Array<{ text: string }> }> };
    };
    expect(commentBody.body.type).toBe('doc');
    expect(commentBody.body.content.map((p) => p.content[0].text)).toEqual(['Line A', 'Line B']);

    await expect(postJiraComment('REL-12', 'Retry')).rejects.toThrow(
      /Failed to comment on REL-12 \(400\)/
    );
  });

  it('createBackupDocReviewJiraTask links the Confluence page even when pageUrl is empty', async () => {
    mockRequestJira
      // 1. resolveProjectIssueTypeName
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issueTypes: [{ name: 'Task', subtask: false }] }),
      })
      // 2. POST /rest/api/3/issue
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ key: 'REL-500' }),
      })
      // 3. getSiteBaseUrl inside linkConfluencePageToJiraIssue
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ baseUrl: 'https://demo.atlassian.net' }),
      })
      // 4. POST /rest/api/3/issue/REL-500/remotelink
      .mockResolvedValueOnce({ ok: true, text: async () => '' });

    const created = await createBackupDocReviewJiraTask({
      projectKey: 'REL',
      pageId: '12345',
      pageTitle: 'Solo Runbook',
      pageUrl: '',
      assigneeAccountId: 'acc-maya',
      outgoingDisplayName: 'Alex Rivera',
    });

    expect(created.key).toBe('REL-500');
    expect(mockRequestJira).toHaveBeenCalledTimes(4);
    expect(String(mockRequestJira.mock.calls[3][0])).toContain('/rest/api/3/issue/REL-500/remotelink');
    const linkBody = JSON.parse(String((mockRequestJira.mock.calls[3][1] as { body: string }).body));
    expect(linkBody.object.url).toBe('https://demo.atlassian.net/wiki/pages/12345');
  });
});

describe('confluenceClient — XHTML escaping, status reporting, and contributor extraction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('escapes XHTML characters and accurately reports comment failures in published dossier', async () => {
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: '900',
        title: 'Dossier',
        _links: { webui: '/spaces/ENG/pages/900' },
      }),
    });

    const res = await publishConfluenceHandoffDossier({
      spaceId: 'space-1',
      preview: {
        generatedAt: '2026-12-10T00:00:00Z',
        outgoingUser: { accountId: 'acc-alex', displayName: 'Alex <Admin>' },
        totalOpenTickets: 1,
        criticalOrHighRiskCount: 1,
        tribalKnowledgeGapCount: 0,
        soloMaintainedDocCount: 0,
        twgSignalCount: 0,
        confluenceAvailable: true,
        singleUserMode: false,
        tickets: [],
        gaps: [],
        soloDocs: [],
        availableTeammates: [],
      },
      executedTickets: [
        {
          issueKey: 'REL-1',
          summary: 'Fix <script> & "quotes"',
          riskLevel: 'High',
          riskScore: 60,
          newAssigneeAccountId: 'acc-maya',
          newAssigneeDisplayName: 'Maya',
          reassigned: true,
          commentPosted: false,
          error: '403 Comment blocked',
        },
      ],
    });

    expect(res?.url).toBe('/wiki/spaces/ENG/pages/900');
    const [, init] = mockRequestConfluence.mock.calls[0] as [string, { body: string }];
    const parsed = JSON.parse(init.body) as { body: { value: string } };
    expect(parsed.body.value).toContain('Alex &lt;Admin&gt;');
    expect(parsed.body.value).toContain('Fix &lt;script&gt; &amp; &quot;quotes&quot;');
    expect(parsed.body.value).toContain('Reassigned (Brief comment failed)');
    expect(parsed.body.value).not.toContain('Reassigned &amp; Brief Posted');
  });

  it('deduplicates creator and publisher contributors across both page queries', async () => {
    const rawPage = {
      id: '555',
      title: 'Ops Runbook',
      space: { id: 'sp-1', key: 'OPS' },
      _links: { webui: '/spaces/OPS/pages/555' },
      version: { when: '2026-12-01T00:00:00Z' },
      history: {
        createdBy: { accountId: 'acc-alex', displayName: 'Alex' },
        contributors: {
          publishers: {
            users: [
              { accountId: 'acc-alex', displayName: 'Alex' },
              { accountId: 'acc-maya', displayName: 'Maya' },
            ],
          },
        },
      },
    };

    mockRequestConfluence
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _links: { base: 'https://demo.atlassian.net/wiki' }, results: [rawPage] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _links: { base: 'https://demo.atlassian.net/wiki' }, results: [rawPage] }),
      });

    const userPages = await fetchConfluencePagesForUser('acc-alex');
    expect(userPages.pages[0].contributorAccountIds).toEqual(['acc-alex', 'acc-maya']);

    const details = await fetchConfluencePageDetailsById('555');
    expect(details?.contributors).toHaveLength(2);
    expect(details?.contributors[0]).toEqual({
      accountId: 'acc-alex',
      displayName: 'Alex',
      isCreator: true,
    });
  });

  it('listJiraProjects paginates past the first 50 projects', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: String(i + 1),
      key: `P${i + 1}`,
      name: `Project ${i + 1}`,
    }));
    mockRequestJira
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ values: page1, isLast: false, total: 52 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          values: [
            { id: '51', key: 'P51', name: 'Project 51' },
            { id: '52', key: 'P52', name: 'Project 52' },
          ],
          isLast: true,
          total: 52,
        }),
      });

    const projects = await listJiraProjects();
    expect(projects).toHaveLength(52);
    expect(projects[51].key).toBe('P52');
    expect(mockRequestJira).toHaveBeenCalledTimes(2);
  });

  it('linkConfluencePageToJiraIssue rejects non-numeric pageId and normalizes off-site URLs', async () => {
    await expect(
      linkConfluencePageToJiraIssue({
        issueKey: 'REL-1',
        pageId: 'bad-id&evil=1',
        pageTitle: 'Runbook',
        pageUrl: 'https://evil.example/phish',
        siteBaseUrl: 'https://demo.atlassian.net',
      })
    ).rejects.toThrow(/Invalid Confluence page ID/i);

    mockRequestJira.mockResolvedValueOnce({ ok: true, text: async () => '' });
    await linkConfluencePageToJiraIssue({
      issueKey: 'REL-1',
      pageId: '98765',
      pageTitle: 'Runbook',
      pageUrl: 'https://evil.example/phish',
      siteBaseUrl: 'https://demo.atlassian.net',
    });

    const [, init] = mockRequestJira.mock.calls[0];
    const body = JSON.parse(String((init as { body?: string }).body));
    expect(body.globalId).toBe('appId=baton&pageId=98765');
    expect(body.object.url).toBe('https://demo.atlassian.net/wiki/pages/98765');
  });

  it('listConfluenceSpaces prioritizes global team spaces and falls back to all spaces when none exist', async () => {
    mockRequestConfluence.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [{ id: '10', key: 'ENG', name: 'Engineering' }],
      }),
    });
    const globalResult = await listConfluenceSpaces();
    expect(globalResult).toEqual({
      available: true,
      spaces: [{ id: '10', key: 'ENG', name: 'Engineering' }],
    });
    expect(String(mockRequestConfluence.mock.calls[0][0])).toBe(
      '/wiki/api/v2/spaces?limit=100&status=current&type=global'
    );

    vi.clearAllMocks();
    mockRequestConfluence
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: [{ id: '20', key: '~alex', name: 'Alex Personal' }],
        }),
      });
    const fallbackResult = await listConfluenceSpaces();
    expect(fallbackResult).toEqual({
      available: true,
      spaces: [{ id: '20', key: '~alex', name: 'Alex Personal' }],
    });
    expect(mockRequestConfluence).toHaveBeenCalledTimes(2);
  });

  it('createConfluenceRunbookStub escapes XHTML in summary, blockers, and comments and surfaces errors', async () => {
    mockRequestConfluence
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: '701',
          title: 'Runbook: REL-5 — Payment <Fix>',
          _links: { webui: '/spaces/ENG/pages/701' },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: async () => 'Space write denied',
      });

    const created = await createConfluenceRunbookStub({
      spaceId: '10',
      issueKey: 'REL-5',
      summary: '[Baton Sample] Payment <Fix> & "Cutover"',
      priority: 'Highest',
      status: 'In Progress',
      dueDate: '2026-12-20',
      ownerName: 'Alex <Lead>',
      blockers: ['blocks REL-6: Checkout <v2>'],
      comments: [{ author: 'Maya & Co', excerpt: 'Drain <DLQ> first' }],
    });

    expect(created.id).toBe('701');
    expect(created.url).toBe('/wiki/spaces/ENG/pages/701');
    const [, init] = mockRequestConfluence.mock.calls[0] as [string, { body: string }];
    const parsed = JSON.parse(init.body) as { body: { value: string } };
    expect(parsed.body.value).toContain('Payment &lt;Fix&gt; &amp; &quot;Cutover&quot;');
    expect(parsed.body.value).toContain('Alex &lt;Lead&gt;');
    expect(parsed.body.value).toContain('Checkout &lt;v2&gt;');
    expect(parsed.body.value).toContain('Drain &lt;DLQ&gt; first');

    await expect(
      createConfluenceRunbookStub({
        spaceId: '10',
        issueKey: 'REL-5',
        summary: 'Test',
        priority: 'High',
        status: 'To Do',
        ownerName: 'Alex',
        blockers: [],
        comments: [],
      })
    ).rejects.toThrow(/Confluence runbook creation failed \(403\)/);
  });
});
