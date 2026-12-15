import { describe, expect, it } from 'vitest';
import {
  acknowledgmentCounts,
  aggregateBackupCandidates,
  autoBalanceAssignments,
  buildContinuityBriefText,
  computeProjectedWorkloads,
  computeRiskScore,
  computeTeamResilienceScore,
  computeWalkAwayRiskScore,
  detectTribalKnowledgeGaps,
  hasTribalKnowledgeGap,
  orderReplacementCandidates,
  rankReplacementCandidates,
  selectDefaultReplacement,
} from '../src/engine/scoring';
import {
  AnalyzedTicket,
  ConfluencePageSnapshot,
  JiraIssueSnapshot,
  JiraUser,
  TwgCollaborationEdge,
} from '../src/engine/types';

const now = new Date('2026-12-10T00:00:00Z');

const outgoingUser: JiraUser = {
  accountId: 'user-alex',
  displayName: 'Alex Rivera',
};

const teammates: JiraUser[] = [
  outgoingUser,
  { accountId: 'user-maya', displayName: 'Maya Chen' },
  { accountId: 'user-sam', displayName: 'Sam Patel' },
];

const criticalIssue: JiraIssueSnapshot = {
  id: '1001',
  key: 'REL-1',
  summary: 'Q4 Enterprise Billing Renewal Sign-Off',
  projectKey: 'REL',
  status: 'In Progress',
  statusCategory: 'indeterminate',
  priority: 'Highest',
  dueDate: '2026-12-13',
  updated: '2026-12-09T12:00:00Z',
  assignee: outgoingUser,
  comments: [
    {
      authorAccountId: 'user-maya',
      authorDisplayName: 'Maya Chen',
      created: '2026-12-08T10:00:00Z',
      excerpt: 'Legal approved section 4, waiting on final billing schedule.',
    },
    {
      authorAccountId: 'user-sam',
      authorDisplayName: 'Sam Patel',
      created: '2026-12-09T09:00:00Z',
      excerpt: 'Finance sign-off queued for tomorrow.',
    },
  ],
  links: [
    {
      type: 'blocks',
      direction: 'outward',
      linkedIssueKey: 'REL-3',
      linkedIssueSummary: 'GTM Launch Readiness',
      isBlocker: true,
    },
  ],
  remoteConfluencePageIds: [],
  watcherCount: 4,
};

describe('Baton deterministic scoring engine', () => {
  it.each([[2, 25], [3, 15], [4, 15], [5, 0]])('uses the custom urgency bands at day %i', (day, points) => {
    const dueDate = new Date(now.getTime() + day * 86400000).toISOString().slice(0, 10);
    const result = computeRiskScore({ ...criticalIssue, dueDate }, 0, now, 2);
    expect(result.riskFactors.find(factor => factor.label.startsWith('Due in'))?.points ?? 0).toBe(points);
  });

  it('does not count self-handoffs as new work or new high-risk assignments', () => {
    const tickets: AnalyzedTicket[] = Array.from({ length: 4 }, (_, index) => ({
      issue: { ...criticalIssue, key: 'REL-' + index }, riskScore: 90, riskLevel: 'Critical',
      riskFactors: [], linkedPages: [], hasTribalKnowledgeGap: true, recommendedReplacements: [],
    }));
    const keys = tickets.map(ticket => ticket.issue.key);
    const assignments = Object.fromEntries(keys.map(key => [key, outgoingUser.accountId]));
    const workload = computeProjectedWorkloads(tickets, assignments, keys, [outgoingUser], {
      wipByAccountId: { [outgoingUser.accountId]: 4 },
    });
    expect(workload[outgoingUser.accountId]).toMatchObject({
      projectedWip: 4, assignedCount: 0, assignedHighRiskCount: 0, isOverloaded: false,
    });
  });

  it('computes Critical risk score for urgent, blocked, undocumented high-priority issues', () => {
    const result = computeRiskScore(criticalIssue, 0, now);
    expect(result.riskScore).toBe(100);
    expect(result.riskLevel).toBe('Critical');
    expect(result.riskFactors.length).toBeGreaterThanOrEqual(4);
  });

  it('reduces risk score when linked Confluence documentation exists', () => {
    const undocumented = computeRiskScore(criticalIssue, 0, now);
    const documented = computeRiskScore(criticalIssue, 1, now);
    expect(documented.riskScore).toBeLessThan(undocumented.riskScore);
  });

  it('excludes a closed, overdue highest-priority issue from handoff risk and documentation gaps', () => {
    const issue = { ...criticalIssue, statusCategory: 'done', dueDate: '2026-12-01' };
    expect(computeRiskScore(issue, 0, now)).toEqual({ riskScore: 0, riskLevel: 'Low', riskFactors: [] });
    expect(hasTribalKnowledgeGap(issue, 0)).toBe(false);
  });

  it('ranks replacement candidates using comments, Confluence co-edits, TWG signals, and WIP', () => {
    const linkedPages: ConfluencePageSnapshot[] = [
      {
        id: 'page-1',
        title: 'Billing Renewal Spec',
        url: 'https://example.atlassian.net/wiki/pages/1',
        lastUpdated: '2026-12-08T00:00:00Z',
        authorAccountId: 'user-alex',
        contributorAccountIds: ['user-alex', 'user-maya'],
      },
    ];
    const twgEdges: TwgCollaborationEdge[] = [
      {
        sourceAccountId: 'user-alex',
        targetAccountId: 'user-maya',
        weight: 3,
      },
    ];

    const ranked = rankReplacementCandidates(
      criticalIssue,
      linkedPages,
      [criticalIssue],
      teammates,
      twgEdges,
      { 'user-maya': 2, 'user-sam': 8 },
      outgoingUser.accountId
    );

    expect(ranked).toHaveLength(2);
    expect(ranked[0].accountId).toBe('user-maya');
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[0].reasons).toContain('Teamwork Graph collaborator');
  });

  it('detects both undocumented active tickets and solo-maintained Confluence pages', () => {
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(criticalIssue, 0, now);
    const analyzed: AnalyzedTicket = {
      issue: criticalIssue,
      riskScore,
      riskLevel,
      riskFactors,
      linkedPages: [],
      hasTribalKnowledgeGap: true,
      recommendedReplacements: [],
    };
    const soloPage: ConfluencePageSnapshot = {
      id: 'page-solo',
      title: 'Solo-Maintained Payment Ops Runbook',
      url: 'https://example.atlassian.net/wiki/pages/99',
      lastUpdated: '2026-12-01T00:00:00Z',
      authorAccountId: 'user-alex',
      contributorAccountIds: ['user-alex'],
    };

    const { gaps, soloDocs } = detectTribalKnowledgeGaps([analyzed], [soloPage], 'user-alex');
    expect(soloDocs).toHaveLength(1);
    expect(gaps.map((g) => g.kind)).toEqual(['undocumented_ticket', 'solo_maintained_doc']);
  });

  it('generates structured continuity brief text with risk signals and manager notes', () => {
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(criticalIssue, 0, now);
    const analyzed: AnalyzedTicket = {
      issue: criticalIssue,
      riskScore,
      riskLevel,
      riskFactors,
      linkedPages: [],
      hasTribalKnowledgeGap: true,
      recommendedReplacements: [],
    };
    const text = buildContinuityBriefText(
      analyzed,
      outgoingUser,
      'Maya Chen',
      'Escalate blockers to Legal immediately.'
    );
    expect(text).toContain('[Baton Work Handoff Brief]');
    expect(text).toContain('Current owner: Alex Rivera. Suggested backup: Maya Chen.');
    expect(text).toContain('CRITICAL (100/100)');
    expect(text).toContain('Escalate blockers to Legal immediately.');
    const unchecked = buildContinuityBriefText(
      { ...analyzed, issue: { ...analyzed.issue, docsChecked: false }, hasTribalKnowledgeGap: false },
      outgoingUser,
      'Maya Chen',
    );
    expect(unchecked).toContain('Baton could not verify Confluence links');
    expect(unchecked).not.toContain('Tribal Knowledge Alert');
  });

  it('flags a teammate with critical undocumented work, solo docs, and no backup as Critical SPOF', () => {
    const result = computeWalkAwayRiskScore({
      openTicketCount: 5,
      criticalOrHighCount: 3,
      blockedOrBlockingCount: 2,
      undocumentedTicketCount: 2,
      soloMaintainedDocCount: 1,
      hasStrongBackup: false,
      shareOfProjectTickets: 0.8,
      totalProjectTickets: 6,
    });
    expect(result.walkAwayRiskScore).toBeGreaterThanOrEqual(70);
    expect(result.status).toBe('Critical SPOF');
    expect(result.riskDrivers.length).toBeGreaterThanOrEqual(4);
    expect(result.riskBreakdown.some((f) => f.label === '2 blocker dependencies')).toBe(true);
  });

  it('scores a well-documented teammate with a strong backup as Resilient', () => {
    const result = computeWalkAwayRiskScore({
      openTicketCount: 2,
      criticalOrHighCount: 1,
      blockedOrBlockingCount: 0,
      undocumentedTicketCount: 0,
      soloMaintainedDocCount: 0,
      hasStrongBackup: true,
      shareOfProjectTickets: 0.2,
      totalProjectTickets: 10,
    });
    expect(result.walkAwayRiskScore).toBeLessThan(40);
    expect(result.status).toBe('Resilient');
  });

  it('computes higher Team Resilience Score for balanced teams than SPOF-heavy teams', () => {
    const balanced = computeTeamResilienceScore([15, 20, 25, 10]);
    const spofHeavy = computeTeamResilienceScore([95, 85, 20, 10]);
    expect(balanced).toBeGreaterThan(spofHeavy);
    expect(balanced).toBeGreaterThanOrEqual(75);
    expect(spofHeavy).toBeLessThan(45);
  });

  it('includes leave window dates cleanly in continuity brief text when provided', () => {
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(criticalIssue, 0, now);
    const analyzed: AnalyzedTicket = {
      issue: criticalIssue,
      riskScore,
      riskLevel,
      riskFactors,
      linkedPages: [],
      hasTribalKnowledgeGap: true,
      recommendedReplacements: [],
    };
    const both = buildContinuityBriefText(analyzed, outgoingUser, 'Maya Chen', undefined, {
      leaveStartDate: '2026-12-15',
      returnDate: '2026-12-22',
    });
    expect(both).toContain('Leave Window: 2026-12-15 to 2026-12-22');

    const comment = buildContinuityBriefText(analyzed, outgoingUser, 'Maya Chen', undefined, {
      leaveStartDate: '2026-12-15', returnDate: '2026-12-22', forJiraComment: true,
    });
    expect(comment).not.toMatch(/2026-12-15|2026-12-22/);

    const returnOnly = buildContinuityBriefText(analyzed, outgoingUser, 'Maya Chen', undefined, {
      returnDate: '2026-12-22',
    });
    expect(returnOnly).toContain('Expected Return: 2026-12-22');
  });

  it('computes projected WIP and flags overloaded backups without flagging unassigned teammates', () => {
    const makeTicket = (key: string, riskLevel: 'Critical' | 'High' | 'Low', riskScore: number): AnalyzedTicket => ({
      issue: { ...criticalIssue, key },
      riskScore,
      riskLevel,
      riskFactors: [],
      linkedPages: [],
      hasTribalKnowledgeGap: false,
      recommendedReplacements: [
        { accountId: 'user-maya', displayName: 'Maya Chen', score: 15, reasons: [], currentWip: 4 },
        { accountId: 'user-sam', displayName: 'Sam Patel', score: 10, reasons: [], currentWip: 7 },
      ],
    });

    const tickets = [
      makeTicket('REL-1', 'Critical', 90),
      makeTicket('REL-2', 'High', 65),
      makeTicket('REL-3', 'High', 55),
    ];

    const workloads = computeProjectedWorkloads(
      tickets,
      { 'REL-1': 'user-maya', 'REL-2': 'user-maya', 'REL-3': 'user-maya' },
      ['REL-1', 'REL-2', 'REL-3'],
      teammates.slice(1)
    );

    expect(workloads['user-maya'].projectedWip).toBe(7);
    expect(workloads['user-maya'].assignedHighRiskCount).toBe(3);
    expect(workloads['user-maya'].isOverloaded).toBe(true);
    expect(workloads['user-maya'].overloadReasons.length).toBe(2);

    // Sam has baseline WIP 7 but 0 newly assigned tickets -> should NOT be flagged overloaded
    expect(workloads['user-sam'].assignedCount).toBe(0);
    expect(workloads['user-sam'].isOverloaded).toBe(false);
  });

  it('greedily auto-balances selected tickets across qualified backups to reduce peak WIP', () => {
    const makeTicket = (key: string, riskScore: number): AnalyzedTicket => ({
      issue: { ...criticalIssue, key },
      riskScore,
      riskLevel: riskScore >= 75 ? 'Critical' : 'High',
      riskFactors: [],
      linkedPages: [],
      hasTribalKnowledgeGap: false,
      recommendedReplacements: [
        { accountId: 'user-maya', displayName: 'Maya Chen', score: 12, reasons: [], currentWip: 1 },
        { accountId: 'user-sam', displayName: 'Sam Patel', score: 10, reasons: [], currentWip: 1 },
      ],
    });

    const tickets = [
      makeTicket('REL-1', 90),
      makeTicket('REL-2', 80),
      makeTicket('REL-3', 70),
      makeTicket('REL-4', 60),
    ];

    const balanced = autoBalanceAssignments(
      tickets,
      ['REL-1', 'REL-2', 'REL-3', 'REL-4'],
      teammates.slice(1)
    );

    const mayaCount = Object.values(balanced).filter((id) => id === 'user-maya').length;
    const samCount = Object.values(balanced).filter((id) => id === 'user-sam').length;
    // Top ticket goes to higher-familiarity Maya, then load balances evenly 2/2
    expect(balanced['REL-1']).toBe('user-maya');
    expect(mayaCount).toBe(2);
    expect(samCount).toBe(2);
  });

  it('deprioritizes teammates on active leave in ranking, default selection, and whole-handoff aggregation', () => {
    const unavailable = new Map<string, { returnDate?: string }>([
      ['user-maya', { returnDate: '2026-12-28' }],
    ]);
    const ranked = rankReplacementCandidates(
      criticalIssue,
      [],
      [criticalIssue],
      teammates,
      [{ sourceAccountId: 'user-alex', targetAccountId: 'user-maya', weight: 4 }],
      { 'user-maya': 0, 'user-sam': 2 },
      'user-alex',
      { unavailableByAccountId: unavailable }
    );

    // Maya has a much higher collaboration score, but Sam sorts first because Maya is on active leave
    expect(ranked[0].accountId).toBe('user-sam');
    expect(ranked[0].onActiveLeave).toBeUndefined();
    expect(ranked[1]).toMatchObject({
      accountId: 'user-maya',
      onActiveLeave: true,
      leaveReturnDate: '2026-12-28',
    });
    expect(ranked[1].reasons[0]).toContain('2026-12-28');
    expect(selectDefaultReplacement(ranked)).toBe('user-sam');
    expect(aggregateBackupCandidates([ranked]).map((c) => c.accountId)).toEqual(['user-sam']);

    // When Sam is also manually excluded, no default replacement is picked and ordering pushes both to the back
    const excluded = new Set(['user-sam']);
    expect(selectDefaultReplacement(ranked, excluded)).toBeUndefined();
    expect(orderReplacementCandidates(ranked, excluded).map((c) => c.accountId)).toEqual([
      'user-maya',
      'user-sam',
    ]);
  });

  it('skips on-leave and manually excluded teammates during auto-balance', () => {
    const tickets: AnalyzedTicket[] = [
      {
        issue: { ...criticalIssue, key: 'REL-1' },
        riskScore: 90,
        riskLevel: 'Critical',
        riskFactors: [],
        linkedPages: [],
        hasTribalKnowledgeGap: false,
        recommendedReplacements: [
          { accountId: 'user-maya', displayName: 'Maya Chen', score: 15, reasons: [], currentWip: 0 },
          { accountId: 'user-sam', displayName: 'Sam Patel', score: 10, reasons: [], currentWip: 1 },
          {
            accountId: 'user-lee',
            displayName: 'Lee Jordan',
            score: 18,
            reasons: ['Currently on active handoff'],
            currentWip: 0,
            onActiveLeave: true,
          },
        ],
      },
    ];

    // Exclude Maya manually ("Also out"); Lee is already on active leave -> Sam must be chosen
    const balanced = autoBalanceAssignments(
      tickets,
      ['REL-1'],
      [...teammates.slice(1), { accountId: 'user-lee', displayName: 'Lee Jordan' }],
      undefined,
      new Set(['user-maya'])
    );
    expect(balanced).toEqual({ 'REL-1': 'user-sam' });

    // Exclude both Maya and Sam -> no available backup remains
    const noneLeft = autoBalanceAssignments(
      tickets,
      ['REL-1'],
      [...teammates.slice(1), { accountId: 'user-lee', displayName: 'Lee Jordan' }],
      undefined,
      new Set(['user-maya', 'user-sam'])
    );
    expect(noneLeft).toEqual({});
  });

  it('acknowledgmentCounts deduplicates case-insensitive keys and counts only reassigned tickets', () => {
    const counts = acknowledgmentCounts({
      reassignedCount: 2,
      tickets: [
        { issueKey: 'REL-1', summary: 'A', riskLevel: 'High', riskScore: 60, newAssigneeAccountId: 'u2', newAssigneeDisplayName: 'Bob', reassigned: true, commentPosted: true },
        { issueKey: 'REL-2', summary: 'B', riskLevel: 'Low', riskScore: 10, newAssigneeAccountId: 'u2', newAssigneeDisplayName: 'Bob', reassigned: true, commentPosted: true },
        { issueKey: 'REL-3', summary: 'C', riskLevel: 'Low', riskScore: 10, newAssigneeAccountId: 'u2', newAssigneeDisplayName: 'Bob', reassigned: false, commentPosted: false },
      ],
      acknowledgments: {
        'rel-1': { issueKey: 'rel-1', acknowledgedByAccountId: 'u2', acknowledgedByDisplayName: 'Bob', acknowledgedAt: '2026-12-14T10:00:00Z' },
        'REL-1': { issueKey: 'REL-1', acknowledgedByAccountId: 'u2', acknowledgedByDisplayName: 'Bob', acknowledgedAt: '2026-12-14T10:00:00Z' },
        'REL-3': { issueKey: 'REL-3', acknowledgedByAccountId: 'u2', acknowledgedByDisplayName: 'Bob', acknowledgedAt: '2026-12-14T10:00:00Z' },
      },
    });
    expect(counts).toEqual({ acknowledgedCount: 1, totalHandedOff: 2 });
  });
});
