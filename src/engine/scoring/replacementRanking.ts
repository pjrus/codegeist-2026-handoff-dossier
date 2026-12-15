import {
  ConfluencePageSnapshot,
  JiraIssueSnapshot,
  JiraUser,
  ReplacementCandidate,
  TwgCollaborationEdge,
} from '../types';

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
    unavailableByAccountId?: Map<string, { returnDate?: string }>;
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
      reasons.push(`Current WIP: ${currentWip} open`);
    }

    const leaveInfo = options?.unavailableByAccountId?.get(member.accountId);
    if (leaveInfo) {
      reasons.unshift(
        leaveInfo.returnDate
          ? `Currently on active handoff (returns ${leaveInfo.returnDate})`
          : 'Currently on active handoff'
      );
    }

    return {
      accountId: member.accountId,
      displayName: member.displayName,
      score,
      reasons,
      currentWip,
      ...(leaveInfo
        ? {
            onActiveLeave: true,
            ...(leaveInfo.returnDate ? { leaveReturnDate: leaveInfo.returnDate } : {}),
          }
        : {}),
    };
  });

  scored.sort(
    (a, b) =>
      Number(Boolean(a.onActiveLeave)) - Number(Boolean(b.onActiveLeave)) ||
      b.score - a.score ||
      (a.currentWip ?? 0) - (b.currentWip ?? 0)
  );
  return options?.maxResults ? scored.slice(0, options.maxResults) : scored;
}

/**
 * Returns candidates ordered with available teammates first (preserving score order within each group).
 */
export function orderReplacementCandidates(
  candidates: ReplacementCandidate[],
  excludedAccountIds?: ReadonlySet<string>
): ReplacementCandidate[] {
  const isUnavailable = (c: ReplacementCandidate) =>
    Boolean(c.onActiveLeave || excludedAccountIds?.has(c.accountId));
  return [...candidates].sort(
    (a, b) =>
      Number(isUnavailable(a)) - Number(isUnavailable(b)) ||
      b.score - a.score ||
      (a.currentWip ?? 0) - (b.currentWip ?? 0)
  );
}

/**
 * Picks the highest-ranked available replacement candidate, skipping teammates on active leave
 * or manually excluded as unavailable.
 */
export function selectDefaultReplacement(
  candidates: ReplacementCandidate[],
  excludedAccountIds?: ReadonlySet<string>
): string | undefined {
  return candidates.find(
    (c) => !c.onActiveLeave && !excludedAccountIds?.has(c.accountId)
  )?.accountId;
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
      if (cand.onActiveLeave) continue;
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

  // A whole-handoff backup must be eligible for every ticket in the scan.
  return Array.from(byId.values())
    .filter(entry => entry.ticketMatches === perTicketCandidates.length)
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
