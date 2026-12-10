import {
  AnalyzedTicket,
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
    const dueMs = new Date(issue.dueDate).getTime();
    if (!Number.isNaN(dueMs)) {
      const daysUntilDue = Math.ceil((dueMs - now.getTime()) / MS_PER_DAY);
      if (daysUntilDue <= 0) {
        factors.push({ label: 'Overdue commitment', points: 25 });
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

  const isActiveOrHigh =
    issue.statusCategory.toLowerCase() === 'indeterminate' ||
    priorityNorm === 'highest' ||
    priorityNorm === 'high';
  if (linkedPagesCount === 0 && isActiveOrHigh) {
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
      gaps.push({
        kind: 'undocumented_ticket',
        id: t.issue.key,
        title: `${t.issue.key}: ${t.issue.summary}`,
        severity: t.riskLevel === 'Critical' || t.riskLevel === 'High' ? 'High' : 'Medium',
        reason: 'Active or high-priority commitment has no linked Confluence specification or runbook.',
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
      reason: 'Only the outgoing user has authored or edited this Confluence page — assign a backup doc owner.',
      url: doc.url,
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
