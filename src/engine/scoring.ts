import {
  AnalyzedTicket,
  BusFactorStatus,
  ConfluencePageSnapshot,
  JiraIssueSnapshot,
  JiraUser,
  ProjectedBackupWorkload,
  ReplacementCandidate,
  RiskFactor,
  RiskLevel,
  TribalKnowledgeGap,
  TwgCollaborationEdge,
} from './types';

const MS_PER_DAY = 1000 * 60 * 60 * 24;

export function mapScoreToRiskLevel(score: number): RiskLevel {
  if (score >= 75) return 'Critical';
  if (score >= 50) return 'High';
  if (score >= 25) return 'Medium';
  return 'Low';
}

/**
 * Shared rule for whether a status category + priority requires linked Confluence docs.
 */
export function isHighOrActiveStatusPriority(
  statusCategory: string,
  priority?: string
): boolean {
  const category = statusCategory.toLowerCase();
  if (category === 'done') return false;
  const priorityNorm = (priority || 'Medium').toLowerCase();
  return (
    category === 'indeterminate' ||
    priorityNorm === 'highest' ||
    priorityNorm === 'high' ||
    priorityNorm === 'blocker' ||
    priorityNorm === 'critical'
  );
}

/**
 * Shared rule for whether an issue is active or high-priority enough to require linked Confluence docs.
 */
export function isHighOrActiveIssue(issue: JiraIssueSnapshot): boolean {
  return isHighOrActiveStatusPriority(issue.statusCategory, issue.priority);
}

/**
 * Shared rule for whether an issue has an undocumented tribal knowledge gap.
 */
export function hasTribalKnowledgeGap(
  issue: JiraIssueSnapshot,
  linkedPagesCount: number
): boolean {
  return issue.docsChecked !== false && linkedPagesCount === 0 && isHighOrActiveIssue(issue);
}

/**
 * Shared rule for whether a Confluence page is maintained solely by the given user.
 */
export function isSoloMaintainedBy(
  page: ConfluencePageSnapshot,
  accountId: string
): boolean {
  const uniqueContributors = new Set(
    [...page.contributorAccountIds, page.authorAccountId].filter(Boolean)
  );
  return uniqueContributors.size <= 1 && uniqueContributors.has(accountId);
}

/**
 * Deterministic Handoff Risk Score (0-100) computed from Jira + Confluence signals.
 */
export function computeRiskScore(
  issue: JiraIssueSnapshot,
  linkedPagesCount: number,
  now: Date = new Date()
): { riskScore: number; riskLevel: RiskLevel; riskFactors: RiskFactor[] } {
  if (issue.statusCategory.toLowerCase() === 'done') {
    return { riskScore: 0, riskLevel: 'Low', riskFactors: [] };
  }
  const factors: RiskFactor[] = [];
  const priorityNorm = (issue.priority || 'Medium').toLowerCase();

  if (priorityNorm === 'highest' || priorityNorm === 'blocker' || priorityNorm === 'critical') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 30 });
  } else if (priorityNorm === 'high') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 20 });
  } else if (priorityNorm === 'medium') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 10 });
  } else {
    factors.push({ label: `Priority: ${issue.priority || 'Low'}`, points: 5 });
  }

  if (issue.dueDate) {
    const match = issue.dueDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dueUtcMidnight = match
      ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      : new Date(issue.dueDate).getTime();
    if (!Number.isNaN(dueUtcMidnight)) {
      const todayUtcMidnight = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate()
      );
      const daysUntilDue = Math.round((dueUtcMidnight - todayUtcMidnight) / MS_PER_DAY);
      if (daysUntilDue < 0) {
        factors.push({ label: 'Overdue commitment', points: 25 });
      } else if (daysUntilDue === 0) {
        factors.push({ label: 'Due today', points: 25 });
      } else if (daysUntilDue <= 7) {
        factors.push({ label: `Due in ${daysUntilDue}d`, points: 25 });
      } else if (daysUntilDue <= 14) {
        factors.push({ label: `Due in ${daysUntilDue}d`, points: 15 });
      }
    }
  }

  const blockerLinks = issue.links.filter((l) => l.isBlocker);
  if (blockerLinks.length > 0) {
    factors.push({
      label: `${blockerLinks.length} blocker dependency link${blockerLinks.length > 1 ? 's' : ''}`,
      points: 20,
    });
  }

  if (hasTribalKnowledgeGap(issue, linkedPagesCount)) {
    factors.push({ label: 'No linked Confluence spec (tribal knowledge risk)', points: 15 });
  }

  const distinctCommenters = new Set(
    issue.comments.map((c) => c.authorAccountId).filter(Boolean)
  );
  if (distinctCommenters.size >= 2 || issue.watcherCount >= 3) {
    factors.push({ label: 'Cross-team stakeholder visibility', points: 10 });
  }

  const rawTotal = factors.reduce((sum, f) => sum + f.points, 0);
  const riskScore = Math.min(100, Math.max(0, rawTotal));
  return {
    riskScore,
    riskLevel: mapScoreToRiskLevel(riskScore),
    riskFactors: factors,
  };
}

export type ProjectCollaboratorIndex = Map<string, Map<string, Set<string>>>;

/**
 * Precomputes per-project collaborator -> set of issue keys collaborated on (reporter or commenter)
 * so ranking candidates across many issues avoids O(issues² × users × comments) scans.
 */
export function buildProjectCollaboratorIndex(
  issues: JiraIssueSnapshot[]
): ProjectCollaboratorIndex {
  const byProject: ProjectCollaboratorIndex = new Map();
  for (const issue of issues) {
    let byAccount = byProject.get(issue.projectKey);
    if (!byAccount) {
      byAccount = new Map<string, Set<string>>();
      byProject.set(issue.projectKey, byAccount);
    }
    const addAccount = (accountId?: string) => {
      if (!accountId) return;
      let keys = byAccount!.get(accountId);
      if (!keys) {
        keys = new Set<string>();
        byAccount!.set(accountId, keys);
      }
      keys.add(issue.key);
    };
    addAccount(issue.reporter?.accountId);
    for (const c of issue.comments) {
      addAccount(c.authorAccountId);
    }
  }
  return byProject;
}

/**
 * Ranks eligible teammates for taking over an issue using real collaboration signals.
 */
export function rankReplacementCandidates(
  issue: JiraIssueSnapshot,
  linkedPages: ConfluencePageSnapshot[],
  allOutgoingIssues: JiraIssueSnapshot[],
  teamMembers: JiraUser[],
  twgEdges: TwgCollaborationEdge[],
  wipByAccountId: Record<string, number> | undefined,
  outgoingAccountId: string,
  options?: {
    maxResults?: number;
    collaboratorIndex?: ProjectCollaboratorIndex;
  }
): ReplacementCandidate[] {
  const candidates = teamMembers.filter((m) => m.accountId !== outgoingAccountId);

  const issueCommentCounts = new Map<string, number>();
  for (const c of issue.comments) {
    if (c.authorAccountId) {
      issueCommentCounts.set(c.authorAccountId, (issueCommentCounts.get(c.authorAccountId) ?? 0) + 1);
    }
  }

  const linkedDocCounts = new Map<string, number>();
  for (const p of linkedPages) {
    for (const id of new Set(p.contributorAccountIds)) {
      if (id) linkedDocCounts.set(id, (linkedDocCounts.get(id) ?? 0) + 1);
    }
  }

  const twgWeightByAccount = new Map<string, number>();
  for (const e of twgEdges) {
    if (e.targetAccountId) {
      twgWeightByAccount.set(
        e.targetAccountId,
        (twgWeightByAccount.get(e.targetAccountId) ?? 0) + e.weight
      );
    }
  }

  const collabIndex =
    options?.collaboratorIndex ?? buildProjectCollaboratorIndex(allOutgoingIssues);
  const projectCollabs = collabIndex.get(issue.projectKey);

  const scored: ReplacementCandidate[] = candidates.map((member) => {
    let score = 0;
    const reasons: string[] = [];

    const issueCommentCount = issueCommentCounts.get(member.accountId) ?? 0;
    if (issueCommentCount > 0) {
      score += issueCommentCount * 5;
      reasons.push(
        `${issueCommentCount} comment${issueCommentCount > 1 ? 's' : ''} on ${issue.key}`
      );
    }

    const editedLinkedDocs = linkedDocCounts.get(member.accountId) ?? 0;
    if (editedLinkedDocs > 0) {
      score += editedLinkedDocs * 4;
      reasons.push(
        `Contributed to ${editedLinkedDocs} linked Confluence doc${editedLinkedDocs > 1 ? 's' : ''}`
      );
    }

    const collabIssueKeys = projectCollabs?.get(member.accountId);
    const siblingCollabCount = collabIssueKeys
      ? collabIssueKeys.size - (collabIssueKeys.has(issue.key) ? 1 : 0)
      : 0;
    if (siblingCollabCount > 0) {
      score += siblingCollabCount * 2;
      reasons.push(
        `Collaborated on ${siblingCollabCount} sibling issue${siblingCollabCount > 1 ? 's' : ''}`
      );
    }

    const twgWeight = twgWeightByAccount.get(member.accountId) ?? 0;
    if (twgWeight > 0) {
      score += Math.min(12, twgWeight * 3);
      reasons.push('Teamwork Graph collaborator');
    }

    const currentWip = wipByAccountId ? wipByAccountId[member.accountId] ?? 0 : undefined;
    if (currentWip !== undefined) {
      score = Math.max(0, score - Math.min(10, Math.floor(currentWip / 2)));
      reasons.push(`${currentWip <= 3 ? 'Balanced WIP' : 'High WIP'} (${currentWip} open)`);
    }

    return {
      accountId: member.accountId,
      displayName: member.displayName,
      score,
      reasons,
      currentWip,
    };
  });

  scored.sort((a, b) => b.score - a.score || (a.currentWip ?? 0) - (b.currentWip ?? 0));
  return options?.maxResults ? scored.slice(0, options.maxResults) : scored;
}

/**
 * Identifies both undocumented active tickets and solo-maintained Confluence pages.
 */
export function detectTribalKnowledgeGaps(
  analyzedTickets: AnalyzedTicket[],
  allUserPages: ConfluencePageSnapshot[],
  outgoingAccountId: string
): { gaps: TribalKnowledgeGap[]; soloDocs: ConfluencePageSnapshot[] } {
  const gaps: TribalKnowledgeGap[] = [];

  for (const t of analyzedTickets) {
    if (t.hasTribalKnowledgeGap) {
      const blockerCount = t.issue.links.filter((l) => l.isBlocker).length;
      const reasonParts: string[] = [`${t.issue.priority} priority`];
      if (t.issue.dueDate) reasonParts.push(`due ${t.issue.dueDate}`);
      if (blockerCount > 0) reasonParts.push(`${blockerCount} blocker${blockerCount === 1 ? '' : 's'}`);
      if (t.issue.comments.length > 0) {
        reasonParts.push(`${t.issue.comments.length} comment${t.issue.comments.length === 1 ? '' : 's'} with undocumented context`);
      }

      gaps.push({
        kind: 'undocumented_ticket',
        id: t.issue.key,
        issueKey: t.issue.key,
        title: t.issue.summary,
        severity: t.riskLevel === 'Critical' || t.riskLevel === 'High' ? 'High' : 'Medium',
        reason: `No linked Confluence runbook (${reasonParts.join(' · ')}).`,
        priority: t.issue.priority,
        dueDate: t.issue.dueDate,
        riskScore: t.riskScore,
        riskLevel: t.riskLevel,
        blockerCount,
        commentCount: t.issue.comments.length,
      });
    }
  }

  const soloDocs = allUserPages.filter((page) => isSoloMaintainedBy(page, outgoingAccountId));

  for (const doc of soloDocs) {
    gaps.push({
      kind: 'solo_maintained_doc',
      id: doc.id,
      title: doc.title,
      severity: 'High',
      reason: `Single author/editor only${doc.spaceKey ? ` in space ${doc.spaceKey}` : ''} — assign a backup reviewer.`,
      url: doc.url,
      lastUpdated: doc.lastUpdated,
      spaceKey: doc.spaceKey,
    });
  }

  return { gaps, soloDocs };
}

/**
 * Generates a crisp, structured continuity brief posted as a Jira comment on reassigned tickets.
 */
export function buildContinuityBriefText(
  ticket: AnalyzedTicket,
  outgoingUser: JiraUser,
  incomingDisplayName: string,
  managerNotes?: string,
  leaveWindow?: { leaveStartDate?: string; returnDate?: string; forJiraComment?: boolean }
): string {
  const lines: string[] = [
    `[Baton Work Handoff Brief]`,
    leaveWindow?.forJiraComment
      ? `Reassigned from ${outgoingUser.displayName} to ${incomingDisplayName}`
      : `Current owner: ${outgoingUser.displayName}. Suggested backup: ${incomingDisplayName}.`,
  ];

  const start = leaveWindow?.leaveStartDate?.trim();
  const ret = leaveWindow?.returnDate?.trim();
  if (start && ret) {
    lines.push(`Leave Window: ${start} to ${ret}`);
  } else if (start) {
    lines.push(`Leave Start: ${start}`);
  } else if (ret) {
    lines.push(`Expected Return: ${ret}`);
  }

  lines.push(`Continuity Risk: ${ticket.riskLevel.toUpperCase()} (${ticket.riskScore}/100)`);

  if (ticket.riskFactors.length > 0) {
    lines.push(
      `Key Risk Signals: ${ticket.riskFactors.map((f) => `${f.label} (+${f.points})`).join('; ')}`
    );
  }

  const blockers = ticket.issue.links.filter((l) => l.isBlocker);
  if (blockers.length > 0 && !leaveWindow?.forJiraComment) {
    lines.push(
      `Dependencies: ${blockers.map((b) => `${b.type} ${b.linkedIssueKey} (${b.linkedIssueSummary})`).join(', ')}`
    );
  }

  if (ticket.linkedPages.length > 0 && leaveWindow?.forJiraComment) {
    lines.push('Review the linked documentation in Jira with your existing access.');
  } else if (ticket.linkedPages.length > 0) {
    lines.push(
      `Linked Confluence Context: ${ticket.linkedPages.map((p) => `${p.title} (${p.url})`).join(' | ')}`
    );
  } else if (ticket.issue.docsChecked === false) {
    lines.push('Baton could not verify Confluence links. Check the Jira issue for linked documentation.');
  } else if (ticket.hasTribalKnowledgeGap) {
    lines.push(
      `Tribal Knowledge Alert: No linked Confluence doc detected — confirm context with ${outgoingUser.displayName} or recent commenters.`
    );
  }

  if (ticket.issue.comments.length > 0 && !leaveWindow?.forJiraComment) {
    const latest = ticket.issue.comments[ticket.issue.comments.length - 1];
    lines.push(`Latest Activity (${latest.authorDisplayName}): "${latest.excerpt}"`);
  }

  if (managerNotes && managerNotes.trim().length > 0) {
    lines.push(`Manager Notes: ${managerNotes.trim()}`);
  }

  return lines.join('\n');
}

/**
 * Deterministic Walk-Away Risk Score (0-100) for Proactive Bus Factor Radar.
 */
export function computeWalkAwayRiskScore(params: {
  openTicketCount: number;
  criticalOrHighCount: number;
  blockedOrBlockingCount: number;
  undocumentedTicketCount: number;
  soloMaintainedDocCount: number;
  hasStrongBackup: boolean;
  shareOfProjectTickets: number;
  totalProjectTickets: number;
}): {
  walkAwayRiskScore: number;
  status: BusFactorStatus;
  riskDrivers: string[];
  riskBreakdown: RiskFactor[];
} {
  let score = 0;
  const riskDrivers: string[] = [];
  const riskBreakdown: RiskFactor[] = [];

  if (params.criticalOrHighCount > 0) {
    const pts = Math.min(36, params.criticalOrHighCount * 12);
    score += pts;
    const label = `${params.criticalOrHighCount} Critical/High`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.criticalOrHighCount} Critical/High ticket${params.criticalOrHighCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  if (params.blockedOrBlockingCount > 0) {
    const pts = Math.min(18, params.blockedOrBlockingCount * 9);
    score += pts;
    const label = `${params.blockedOrBlockingCount} blocker${params.blockedOrBlockingCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.blockedOrBlockingCount} blocker dependenc${params.blockedOrBlockingCount === 1 ? 'y' : 'ies'}`,
      points: pts,
    });
  }

  if (params.undocumentedTicketCount > 0) {
    const pts = Math.min(24, params.undocumentedTicketCount * 8);
    score += pts;
    const label = `${params.undocumentedTicketCount} undoc ticket${params.undocumentedTicketCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.undocumentedTicketCount} undocumented active ticket${params.undocumentedTicketCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  if (params.soloMaintainedDocCount > 0) {
    const pts = Math.min(16, params.soloMaintainedDocCount * 8);
    score += pts;
    const label = `${params.soloMaintainedDocCount} solo doc${params.soloMaintainedDocCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.soloMaintainedDocCount} solo-maintained Confluence doc${params.soloMaintainedDocCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  const hasAnyRiskLoad = params.openTicketCount > 0 || params.soloMaintainedDocCount > 0;
  if (hasAnyRiskLoad && !params.hasStrongBackup) {
    score += 10;
    riskDrivers.push('No strong backup');
    riskBreakdown.push({ label: 'No strong backup owner detected', points: 10 });
  }

  if (params.totalProjectTickets >= 3 && params.shareOfProjectTickets >= 0.6) {
    score += 8;
    const pct = Math.round(params.shareOfProjectTickets * 100);
    riskDrivers.push(`${pct}% workload share`);
    riskBreakdown.push({ label: `Owns ${pct}% of project workload`, points: 8 });
  }

  const clamped = Math.min(100, Math.max(0, score));
  let status: BusFactorStatus = 'Resilient';
  if (clamped >= 70) status = 'Critical SPOF';
  else if (clamped >= 40) status = 'Elevated';

  return { walkAwayRiskScore: clamped, status, riskDrivers, riskBreakdown };
}

export const STRONG_BACKUP_SCORE_THRESHOLD = 6;

export interface AggregatedBackupCandidate {
  accountId: string;
  displayName: string;
  avgScore: number;
  currentWip?: number;
  reasons: string[];
}

/**
 * Aggregates per-ticket ReplacementCandidate rankings across multiple issues into a single
 * ranked backup list using average familiarity score, WIP tie-breaking, and deduplicated reasons.
 */
export function aggregateBackupCandidates(
  perTicketCandidates: ReplacementCandidate[][],
  maxResults = 5
): AggregatedBackupCandidate[] {
  const byId = new Map<
    string,
    {
      accountId: string;
      displayName: string;
      totalScore: number;
      ticketMatches: number;
      currentWip?: number;
      reasons: Set<string>;
    }
  >();

  for (const candidates of perTicketCandidates) {
    for (const cand of candidates) {
      const existing = byId.get(cand.accountId);
      if (existing) {
        existing.totalScore += cand.score;
        existing.ticketMatches += 1;
        for (const r of cand.reasons) existing.reasons.add(r);
      } else {
        byId.set(cand.accountId, {
          accountId: cand.accountId,
          displayName: cand.displayName,
          totalScore: cand.score,
          ticketMatches: 1,
          currentWip: cand.currentWip,
          reasons: new Set(cand.reasons),
        });
      }
    }
  }

  return Array.from(byId.values())
    .map((entry) => ({
      accountId: entry.accountId,
      displayName: entry.displayName,
      avgScore: Math.round(entry.totalScore / Math.max(1, entry.ticketMatches)),
      currentWip: entry.currentWip,
      reasons: Array.from(entry.reasons).slice(0, 4),
    }))
    .sort((a, b) => b.avgScore - a.avgScore || (a.currentWip ?? 0) - (b.currentWip ?? 0))
    .slice(0, maxResults);
}

/**
 * Ranks backup candidates across ALL of a teammate's open issues (for Bus Factor Radar),
 * reusing `rankReplacementCandidates` + `aggregateBackupCandidates` so Radar and
 * Member Continuity Profile share one consistent scoring scale.
 */
export function rankTeamMemberBackup(
  ownedIssues: JiraIssueSnapshot[],
  teamMembers: JiraUser[],
  wipByAccountId: Record<string, number>,
  ownerAccountId: string
): { accountId: string; displayName: string; score: number } | undefined {
  const candidates = teamMembers.filter((m) => m.accountId !== ownerAccountId);
  if (candidates.length === 0 || ownedIssues.length === 0) return undefined;

  const collaboratorIndex = buildProjectCollaboratorIndex(ownedIssues);
  const perTicket = ownedIssues.map((issue) =>
    rankReplacementCandidates(
      issue,
      [],
      ownedIssues,
      candidates,
      [],
      wipByAccountId,
      ownerAccountId,
      { collaboratorIndex }
    )
  );
  const top = aggregateBackupCandidates(perTicket, 1)[0];
  // Require at least one positive collaboration signal (> 0) before recommending as a matched backup
  if (!top || top.avgScore <= 0) return undefined;
  return { accountId: top.accountId, displayName: top.displayName, score: top.avgScore };
}

/**
 * Computes an aggregate 0-100 Team Resilience Score (higher = healthier continuity).
 */
export function computeTeamResilienceScore(memberScores: number[]): number {
  if (memberScores.length === 0) return 100;
  const sortedDesc = [...memberScores].sort((a, b) => b - a);
  const topSlice = sortedDesc.slice(0, Math.min(3, sortedDesc.length));
  const topAvg = topSlice.reduce((sum, v) => sum + v, 0) / topSlice.length;
  const allAvg = sortedDesc.reduce((sum, v) => sum + v, 0) / sortedDesc.length;
  const weightedRisk = topAvg * 0.7 + allAvg * 0.3;
  return Math.max(0, Math.min(100, Math.round(100 - weightedRisk)));
}

export const DEFAULT_OVERLOAD_WIP_THRESHOLD = 6;
export const DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD = 3;

function extractBaselineWipByAccount(tickets: AnalyzedTicket[]): Record<string, number> {
  const wip: Record<string, number> = {};
  for (const ticket of tickets) {
    for (const candidate of ticket.recommendedReplacements) {
      if (candidate.currentWip !== undefined && wip[candidate.accountId] === undefined) {
        wip[candidate.accountId] = candidate.currentWip;
      }
    }
  }
  return wip;
}

/**
 * Computes projected open WIP and overload warnings per backup owner based on the
 * manager's current preview selections.
 */
export function computeProjectedWorkloads(
  tickets: AnalyzedTicket[],
  assignments: Record<string, string>,
  selectedKeys: Set<string> | string[],
  availableTeammates: JiraUser[],
  options?: {
    wipThreshold?: number;
    highRiskThreshold?: number;
    wipByAccountId?: Record<string, number>;
  }
): Record<string, ProjectedBackupWorkload> {
  const wipThreshold = options?.wipThreshold ?? DEFAULT_OVERLOAD_WIP_THRESHOLD;
  const highRiskThreshold = options?.highRiskThreshold ?? DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD;
  const selectedSet = selectedKeys instanceof Set ? selectedKeys : new Set(selectedKeys);
  const baselineWip = {
    ...extractBaselineWipByAccount(tickets),
    ...(options?.wipByAccountId ?? {}),
  };

  const nameById = new Map<string, string>();
  for (const teammate of availableTeammates) {
    nameById.set(teammate.accountId, teammate.displayName);
  }
  for (const ticket of tickets) {
    for (const c of ticket.recommendedReplacements) {
      if (!nameById.has(c.accountId)) {
        nameById.set(c.accountId, c.displayName);
      }
    }
  }

  const assignedCountById: Record<string, number> = {};
  const highRiskCountById: Record<string, number> = {};

  for (const ticket of tickets) {
    if (!selectedSet.has(ticket.issue.key)) continue;
    const assigneeId = assignments[ticket.issue.key];
    if (!assigneeId) continue;
    assignedCountById[assigneeId] = (assignedCountById[assigneeId] ?? 0) + 1;
    if (ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High') {
      highRiskCountById[assigneeId] = (highRiskCountById[assigneeId] ?? 0) + 1;
    }
  }

  const allIds = new Set<string>([
    ...availableTeammates.map((t) => t.accountId),
    ...Object.keys(assignedCountById),
  ]);

  const result: Record<string, ProjectedBackupWorkload> = {};
  for (const accountId of allIds) {
    const currentWip = baselineWip[accountId] ?? 0;
    const assignedCount = assignedCountById[accountId] ?? 0;
    const assignedHighRiskCount = highRiskCountById[accountId] ?? 0;
    const projectedWip = currentWip + assignedCount;
    const overloadReasons: string[] = [];

    if (assignedCount > 0) {
      if (projectedWip >= wipThreshold) {
        overloadReasons.push(`Projected WIP ${projectedWip} (≥ ${wipThreshold})`);
      }
      if (assignedHighRiskCount >= highRiskThreshold) {
        overloadReasons.push(
          `${assignedHighRiskCount} new Critical/High ticket${assignedHighRiskCount === 1 ? '' : 's'} (≥ ${highRiskThreshold})`
        );
      }
    }

    result[accountId] = {
      accountId,
      displayName: nameById.get(accountId) ?? accountId,
      currentWip,
      assignedCount,
      assignedHighRiskCount,
      projectedWip,
      isOverloaded: overloadReasons.length > 0,
      overloadReasons,
    };
  }

  return result;
}

/**
 * Greedily distributes selected tickets across qualified backup candidates to minimize
 * peak projected WIP and high-risk concentration while favoring familiarity score.
 */
export function autoBalanceAssignments(
  tickets: AnalyzedTicket[],
  selectedKeys: Set<string> | string[],
  availableTeammates: JiraUser[],
  wipByAccountId?: Record<string, number>
): Record<string, string> {
  const selectedSet = selectedKeys instanceof Set ? selectedKeys : new Set(selectedKeys);
  const selectedTickets = tickets
    .filter((t) => selectedSet.has(t.issue.key))
    .sort((a, b) => b.riskScore - a.riskScore || a.issue.key.localeCompare(b.issue.key));

  const baselineWip = {
    ...extractBaselineWipByAccount(tickets),
    ...(wipByAccountId ?? {}),
  };
  const runningWip: Record<string, number> = { ...baselineWip };
  const runningHighRisk: Record<string, number> = {};
  for (const teammate of availableTeammates) {
    if (runningWip[teammate.accountId] === undefined) {
      runningWip[teammate.accountId] = 0;
    }
    runningHighRisk[teammate.accountId] = 0;
  }

  const balanced: Record<string, string> = {};

  for (const ticket of selectedTickets) {
    const isHighRisk = ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High';
    const candidates = ticket.recommendedReplacements;

    if (candidates.length === 0) continue;

    let best = candidates[0];
    let bestEffective = -Infinity;

    for (const candidate of candidates) {
      const wip = runningWip[candidate.accountId] ?? 0;
      const highRisk = runningHighRisk[candidate.accountId] ?? 0;
      const effective = candidate.score - wip * 3 - (isHighRisk ? highRisk * 4 : 0);

      if (
        effective > bestEffective ||
        (effective === bestEffective &&
          (wip < (runningWip[best.accountId] ?? 0) ||
            (wip === (runningWip[best.accountId] ?? 0) &&
              (candidate.score > best.score ||
                (candidate.score === best.score &&
                  candidate.accountId.localeCompare(best.accountId) < 0)))))
      ) {
        best = candidate;
        bestEffective = effective;
      }
    }

    balanced[ticket.issue.key] = best.accountId;
    runningWip[best.accountId] = (runningWip[best.accountId] ?? 0) + 1;
    if (isHighRisk) {
      runningHighRisk[best.accountId] = (runningHighRisk[best.accountId] ?? 0) + 1;
    }
  }

  return balanced;
}
