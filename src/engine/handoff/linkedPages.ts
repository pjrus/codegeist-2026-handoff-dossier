import { ConfluencePageSnapshot, JiraIssueSnapshot } from '../types';

/**
 * Resolves Confluence pages linked to a Jira issue, enriching from the user's Confluence page map
 * when available and falling back to Jira remote link metadata so pages authored by teammates
 * (or outside the user's recent 50 pages) still count as valid documentation.
 */
export function resolveLinkedConfluencePages(
  issue: JiraIssueSnapshot,
  pageById: Map<string, ConfluencePageSnapshot>
): ConfluencePageSnapshot[] {
  const resolved: ConfluencePageSnapshot[] = [];
  const seen = new Set<string>();

  for (const remote of issue.remoteConfluenceLinks ?? []) {
    if (seen.has(remote.pageId)) continue;
    seen.add(remote.pageId);
    const enriched = pageById.get(remote.pageId);
    if (enriched) {
      resolved.push(enriched);
    } else {
      resolved.push({
        id: remote.pageId,
        title: remote.title || 'Linked Confluence Page',
        url: remote.url,
        lastUpdated: '',
        contributorAccountIds: [],
      });
    }
  }

  for (const pageId of issue.remoteConfluencePageIds) {
    if (seen.has(pageId)) continue;
    seen.add(pageId);
    const enriched = pageById.get(pageId);
    if (enriched) {
      resolved.push(enriched);
    } else {
      resolved.push({
        id: pageId,
        title: `Confluence Page #${pageId}`,
        url: `/wiki/pages/${pageId}`,
        lastUpdated: '',
        contributorAccountIds: [],
      });
    }
  }

  return resolved;
}
