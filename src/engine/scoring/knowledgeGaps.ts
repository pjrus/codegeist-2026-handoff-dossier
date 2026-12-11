import {
  AnalyzedTicket,
  ConfluencePageSnapshot,
  JiraIssueSnapshot,
  TribalKnowledgeGap,
} from '../types';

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
