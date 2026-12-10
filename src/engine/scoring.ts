import {
  AnalyzedTicket,
  BusFactorStatus,
  ConfluencePageSnapshot,
  JiraIssueSnapshot,
  JiraUser,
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
 * Shared rule for whether an issue is active or high-priority enough to require linked Confluence docs.
 */
export function isHighOrActiveIssue(issue: JiraIssueSnapshot): boolean {
  const priorityNorm = (issue.priority || 'Medium').toLowerCase();
  return (
    issue.statusCategory.toLowerCase() === 'indeterminate' ||
    priorityNorm === 'highest' ||
    priorityNorm === 'high' ||
    priorityNorm === 'blocker' ||
    priorityNorm === 'critical'
  );
}

/**
 * Deterministic Handoff Risk Score (0-100) computed from Jira + Confluence signals.
 */
export function computeRiskScore(
  issue: JiraIssueSnapshot,
  linkedPagesCount: number,
  now: Date = new Date()
): { riskScore: number; riskLevel: RiskLevel; riskFactors: RiskFactor[] } {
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

  if (linkedPagesCount === 0 && isHighOrActiveIssue(issue)) {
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

/**
 * Ranks eligible teammates for taking over an issue using real collaboration signals.
 */
export function rankReplacementCandidates(
  issue: JiraIssueSnapshot,
  linkedPages: ConfluencePageSnapshot[],
  allOutgoingIssues: JiraIssueSnapshot[],
  teamMembers: JiraUser[],
  twgEdges: TwgCollaborationEdge[],
  wipByAccountId: Record<string, number>,
  outgoingAccountId: string
): ReplacementCandidate[] {
  const candidates = teamMembers.filter((m) => m.accountId !== outgoingAccountId);

  const scored: ReplacementCandidate[] = candidates.map((member) => {
    let score = 0;
    const reasons: string[] = [];

    const issueCommentCount = issue.comments.filter(
      (c) => c.authorAccountId === member.accountId
    ).length;
    if (issueCommentCount > 0) {
      score += issueCommentCount * 5;
      reasons.push(
        `${issueCommentCount} comment${issueCommentCount > 1 ? 's' : ''} on ${issue.key}`
      );
    }

    const editedLinkedDocs = linkedPages.filter((p) =>
      p.contributorAccountIds.includes(member.accountId)
    ).length;
    if (editedLinkedDocs > 0) {
      score += editedLinkedDocs * 4;
      reasons.push(
        `Contributed to ${editedLinkedDocs} linked Confluence doc${editedLinkedDocs > 1 ? 's' : ''}`
      );
    }

    const siblingCollabCount = allOutgoingIssues.filter(
      (other) =>
        other.key !== issue.key &&
        other.projectKey === issue.projectKey &&
        (other.reporter?.accountId === member.accountId ||
          other.comments.some((c) => c.authorAccountId === member.accountId))
    ).length;
    if (siblingCollabCount > 0) {
      score += siblingCollabCount * 2;
      reasons.push(`Collaborated on ${siblingCollabCount} sibling issue${siblingCollabCount > 1 ? 's' : ''}`);
    }

    const twgWeight = twgEdges
      .filter((e) => e.targetAccountId === member.accountId)
      .reduce((acc, e) => acc + e.weight, 0);
    if (twgWeight > 0) {
      score += Math.min(12, twgWeight * 3);
      reasons.push('Teamwork Graph collaborator');
    }

    const currentWip = wipByAccountId[member.accountId] ?? 0;
    const wipPenalty = Math.min(10, Math.floor(currentWip / 2));
    score = Math.max(0, score - wipPenalty);
    if (currentWip <= 3) {
      reasons.push(`Balanced WIP (${currentWip} open)`);
    } else {
      reasons.push(`High WIP (${currentWip} open)`);
    }

    if (reasons.length === 0) {
      reasons.push('Available project teammate');
    }

    return {
      accountId: member.accountId,
      displayName: member.displayName,
      score,
      reasons,
      currentWip,
    };
  });

  return scored.sort((a, b) => b.score - a.score || a.currentWip - b.currentWip);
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

  const soloDocs = allUserPages.filter((page) => {
    const uniqueContributors = new Set(
      [...page.contributorAccountIds, page.authorAccountId].filter(Boolean)
    );
    return uniqueContributors.size <= 1 && uniqueContributors.has(outgoingAccountId);
  });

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
  managerNotes?: string
): string {
  const lines: string[] = [
    `[Baton Work Handoff Brief]`,
    `Reassigned from ${outgoingUser.displayName} to ${incomingDisplayName}`,
    `Continuity Risk: ${ticket.riskLevel.toUpperCase()} (${ticket.riskScore}/100)`,
  ];

  if (ticket.riskFactors.length > 0) {
    lines.push(
      `Key Risk Signals: ${ticket.riskFactors.map((f) => `${f.label} (+${f.points})`).join('; ')}`
    );
  }

  const blockers = ticket.issue.links.filter((l) => l.isBlocker);
  if (blockers.length > 0) {
    lines.push(
      `Dependencies: ${blockers.map((b) => `${b.type} ${b.linkedIssueKey} (${b.linkedIssueSummary})`).join(', ')}`
    );
  }

  if (ticket.linkedPages.length > 0) {
    lines.push(
      `Linked Confluence Context: ${ticket.linkedPages.map((p) => `${p.title} (${p.url})`).join(' | ')}`
    );
  } else {
    lines.push(
      `Tribal Knowledge Alert: No linked Confluence doc detected — confirm context with ${outgoingUser.displayName} or recent commenters.`
    );
  }

  if (ticket.issue.comments.length > 0) {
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

/**
 * Ranks backup candidates across ALL of a teammate's open issues (for Bus Factor Radar),
 * aggregating comment collaboration across their entire workload plus WIP balance.
 */
export function rankTeamMemberBackup(
  ownedIssues: JiraIssueSnapshot[],
  teamMembers: JiraUser[],
  wipByAccountId: Record<string, number>,
  ownerAccountId: string
): { accountId: string; displayName: string; score: number } | undefined {
  const candidates = teamMembers.filter((m) => m.accountId !== ownerAccountId);
  if (candidates.length === 0 || ownedIssues.length === 0) return undefined;

  const scored = candidates.map((member) => {
    let totalComments = 0;
    let issuesCollaboratedOn = 0;
    for (const issue of ownedIssues) {
      const count = issue.comments.filter((c) => c.authorAccountId === member.accountId).length;
      if (count > 0 || issue.reporter?.accountId === member.accountId) {
        issuesCollaboratedOn += 1;
        totalComments += count;
      }
    }
    const currentWip = wipByAccountId[member.accountId] ?? 0;
    const wipPenalty = Math.min(10, Math.floor(currentWip / 2));
    const rawScore = totalComments * 4 + issuesCollaboratedOn * 3;
    const score = Math.max(0, rawScore - wipPenalty);
    return {
      accountId: member.accountId,
      displayName: member.displayName,
      score,
      currentWip,
    };
  });

  scored.sort((a, b) => b.score - a.score || a.currentWip - b.currentWip);
  const top = scored[0];
  // Require at least one positive collaboration signal (> 0) before recommending as a matched backup
  if (!top || top.score <= 0) return undefined;
  return { accountId: top.accountId, displayName: top.displayName, score: top.score };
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
