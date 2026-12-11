import {
  createConfluenceRunbookStub,
  fetchConfluencePageDetailsById,
} from './confluenceClient';
import {
  createBackupDocReviewJiraTask,
  fetchSingleIssue,
  getSiteBaseUrl,
  linkConfluencePageToJiraIssue,
  listJiraProjects,
  postJiraComment,
  resolveAbsoluteSiteUrl,
} from './jiraClient';
import { mapWithConcurrency, normalizeIssueKey } from './queryUtils';
import {
  BulkDraftRunbooksResult,
  ConfluencePageContinuity,
  GapRemediationResult,
} from './types';

/**
 * Drafts a structured Confluence Runbook stub pre-populated with a Jira issue's context,
 * blockers, and recent comments, then attaches it back to the Jira issue via Remote Link.
 */
export async function draftAndLinkRunbookForTicket(params: {
  issueKey: string;
  spaceId: string;
  siteBaseUrl?: string;
}): Promise<GapRemediationResult> {
  const issue = await fetchSingleIssue(params.issueKey);
  const blockers = issue.links
    .filter((l) => l.isBlocker)
    .map((l) => `${l.type} ${l.linkedIssueKey}: ${l.linkedIssueSummary}`);

  const page = await createConfluenceRunbookStub({
    spaceId: params.spaceId,
    issueKey: issue.key,
    summary: issue.summary,
    priority: issue.priority,
    status: issue.status,
    dueDate: issue.dueDate,
    ownerName: issue.assignee?.displayName ?? 'Unassigned',
    blockers,
    comments: issue.comments.map((c) => ({
      author: c.authorDisplayName,
      excerpt: c.excerpt,
    })),
  });

  const absolutePageUrl = await resolveAbsoluteSiteUrl(
    page.url || `/wiki/pages/${page.id}`,
    params.siteBaseUrl
  );

  await linkConfluencePageToJiraIssue({
    issueKey: issue.key,
    pageId: page.id,
    pageTitle: page.title,
    pageUrl: absolutePageUrl,
    siteBaseUrl: params.siteBaseUrl,
  });

  try {
    await postJiraComment(
      issue.key,
      `[Baton Knowledge Gap Closed]\nAuto-drafted and linked Confluence runbook: ${page.title}\n${absolutePageUrl}`
    );
  } catch {
    // Non-fatal if comment fails
  }

  return {
    success: true,
    action: 'draft_runbook',
    targetId: issue.key,
    pageId: page.id,
    pageTitle: page.title,
    pageUrl: absolutePageUrl,
    message: `Drafted & linked Confluence runbook for ${issue.key}.`,
  };
}

export async function bulkDraftAndLinkRunbooks(params: {
  issueKeys: string[];
  spaceId: string;
}): Promise<BulkDraftRunbooksResult> {
  const MAX_BULK_RUNBOOKS = 10;
  const uniqueKeys = Array.from(
    new Set(params.issueKeys.map(normalizeIssueKey).filter(Boolean))
  );
  const batchKeys = uniqueKeys.slice(0, MAX_BULK_RUNBOOKS);
  const skippedCount = Math.max(0, uniqueKeys.length - batchKeys.length);
  const succeeded: Array<{ issueKey: string; pageTitle: string; pageUrl: string }> = [];
  const failed: Array<{ issueKey: string; error: string }> = [];
  const siteBaseUrl = await getSiteBaseUrl();

  await mapWithConcurrency(batchKeys, 4, async (issueKey) => {
    try {
      const res = await draftAndLinkRunbookForTicket({
        issueKey,
        spaceId: params.spaceId,
        siteBaseUrl,
      });
      succeeded.push({
        issueKey,
        pageTitle: res.pageTitle ?? issueKey,
        pageUrl: res.pageUrl ?? '',
      });
    } catch (err) {
      failed.push({
        issueKey,
        error: err instanceof Error ? err.message : 'Draft failed',
      });
    }
  });

  const parts: string[] = [
    `Drafted & linked ${succeeded.length} Confluence runbook${succeeded.length === 1 ? '' : 's'}`,
  ];
  if (failed.length > 0) parts.push(`${failed.length} failed`);
  if (skippedCount > 0) {
    parts.push(`${skippedCount} remaining (max ${MAX_BULK_RUNBOOKS} per batch — run again to finish)`);
  }

  return {
    succeeded,
    failed,
    message: `${parts.join(' · ')}.`,
  };
}

export async function linkExistingDocToTicket(params: {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
}): Promise<GapRemediationResult> {
  await linkConfluencePageToJiraIssue(params);
  return {
    success: true,
    action: 'link_existing',
    targetId: params.issueKey,
    pageId: params.pageId,
    pageTitle: params.pageTitle,
    pageUrl: params.pageUrl,
    message: `Linked "${params.pageTitle}" to ${params.issueKey}.`,
  };
}

export async function nudgeOwnerForTicketDoc(params: {
  issueKey: string;
  outgoingDisplayName: string;
}): Promise<GapRemediationResult> {
  await postJiraComment(
    params.issueKey,
    `[Baton Documentation Request]\nHi ${params.outgoingDisplayName} — this high-priority commitment currently has no linked Confluence specification or runbook. Please link an existing doc or capture critical context before handoff so your backup owner can ship with confidence.`
  );
  return {
    success: true,
    action: 'nudge_owner',
    targetId: params.issueKey,
    message: `Posted a documentation nudge comment on ${params.issueKey}.`,
  };
}

export async function assignBackupDocReview(params: {
  projectKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
  assigneeAccountId: string;
  outgoingDisplayName: string;
  notes?: string;
}): Promise<GapRemediationResult> {
  const created = await createBackupDocReviewJiraTask(params);
  return {
    success: true,
    action: 'backup_review',
    targetId: params.pageId,
    createdIssueKey: created.key,
    pageId: params.pageId,
    pageTitle: params.pageTitle,
    pageUrl: params.pageUrl,
    message: `Created backup review task ${created.key} for "${params.pageTitle}".`,
  };
}

/**
 * Computes live continuity metadata for the Confluence Page Byline popover:
 * Bus Factor (unique contributor count), staleness (> 60 days), and visible
 * Jira projects for 1-click Backup Doc Reviewer task creation.
 */
export async function getConfluencePageContinuity(
  pageId: string
): Promise<ConfluencePageContinuity> {
  const [page, projects] = await Promise.all([
    fetchConfluencePageDetailsById(pageId),
    listJiraProjects().catch(() => []),
  ]);

  if (!page) {
    throw new Error(`Unable to inspect Confluence page ${pageId}.`);
  }

  const lastMs = page.lastUpdated ? new Date(page.lastUpdated).getTime() : NaN;
  const daysSinceUpdated = Number.isNaN(lastMs)
    ? 0
    : Math.max(0, Math.floor((Date.now() - lastMs) / (1000 * 60 * 60 * 24)));
  const busFactor = Math.max(1, page.contributors.length);

  return {
    pageId: page.pageId,
    title: page.title,
    spaceKey: page.spaceKey,
    url: page.url,
    lastUpdated: page.lastUpdated,
    daysSinceUpdated,
    isStale: daysSinceUpdated >= 60,
    busFactor,
    isSoloMaintained: busFactor <= 1,
    contributors: page.contributors,
    projects,
  };
}
