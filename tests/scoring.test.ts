import { describe, expect, it } from 'vitest';
import {
  buildContinuityBriefText,
  computeRiskScore,
  computeTeamResilienceScore,
  computeWalkAwayRiskScore,
  detectTribalKnowledgeGaps,
  rankReplacementCandidates,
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
        relationType: 'COLLABORATES_WITH',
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
    expect(text).toContain('Reassigned from Alex Rivera to Maya Chen');
    expect(text).toContain('CRITICAL (100/100)');
    expect(text).toContain('Escalate blockers to Legal immediately.');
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
});
