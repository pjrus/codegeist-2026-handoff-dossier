import { createHash, randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { withHandoffLock } from './historyStore';
import {
  createConfluenceRunbookStub,
  fetchConfluencePageDetailsById,
} from './confluenceClient';
import {
  createBackupDocReviewJiraTask,
  findReviewByRequest,
  fetchSingleIssue,
  getSiteBaseUrl,
  linkConfluencePageToJiraIssue,
  listJiraProjects,
  postJiraComment,
  resolveAbsoluteSiteUrl,
} from './jiraClient';
import { assertSafeKey, jiraRejectedWrite, mapWithConcurrency, normalizeIssueKey } from './queryUtils';
import {
  BulkDraftRunbooksResult,
  ConfluencePageContinuity,
  GapRemediationResult,
} from './types';

/**
 * Creates a Confluence runbook checklist and links it from the source Jira issue.
 */
export async function draftAndLinkRunbookForTicket(params: {
  issueKey: string;
  spaceId: string;
  siteBaseUrl?: string;
}): Promise<GapRemediationResult> {
  const issue = await fetchSingleIssue(params.issueKey);
  const titleSuffix = createHash('sha256').update(`${params.spaceId}:${issue.id || issue.key}`).digest('hex').slice(0, 16);
  const page = await createConfluenceRunbookStub({ spaceId: params.spaceId, titleSuffix });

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
    skippedIssueKeys: uniqueKeys.slice(MAX_BULK_RUNBOOKS),
    message: `${parts.join(' · ')}.`,
  };
}

export async function linkExistingDocToTicket(params: {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
}): Promise<GapRemediationResult> {
  await linkConfluencePageToJiraIssue({
    issueKey: params.issueKey,
    pageId: params.pageId,
    pageTitle: 'Confluence documentation',
    pageUrl: '',
  });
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
  const project = assertSafeKey(params.projectKey.toUpperCase(), 'project');
  if (!/^\d{1,20}$/.test(params.pageId)) throw new Error('Invalid Confluence page ID.');
  const identity = JSON.stringify([project, params.pageId, params.assigneeAccountId]);
  const taskKey = `baton:review:${createHash('sha256').update(identity).digest('hex')}`;
  const created = await withHandoffLock(taskKey, async () => {
    const previous = await kvs.get<number | string | { requestLabel: string }>(taskKey);
    if (previous !== undefined) {
      const review = typeof previous === 'number'
        ? await findReviewByRequest(project, undefined, previous)
        : await findReviewByRequest(project, typeof previous === 'string' ? previous : previous.requestLabel);
      if (typeof previous !== 'number' && review.id) {
        await kvs.set(taskKey, review.id).catch(() => undefined);
      }
      if (!review.done) {
        // The remote link has a stable globalId. Repeating it repairs a lost
        // response without creating a second review or exposing the page title.
        const linkFailed = await linkConfluencePageToJiraIssue({
          issueKey: review.key, pageId: params.pageId, pageTitle: 'Confluence documentation', pageUrl: '',
        }).then(() => false, () => true);
        return { key: review.key, linkFailed, recovered: true };
      }
    }
    const requestLabel = `baton-request-${randomUUID()}`;
    await kvs.set(taskKey, { requestLabel });
    try {
      const result = await createBackupDocReviewJiraTask({ ...params, requestLabel });
      if (result.id) await kvs.set(taskKey, result.id).catch(() => undefined);
      return { ...result, recovered: false };
    } catch (error) {
      if (jiraRejectedWrite(error, true)) {
        if (typeof previous === 'number') await kvs.set(taskKey, previous);
        else await kvs.delete(taskKey);
        throw error;
      }
      throw new Error(`Review creation is unconfirmed. Check Jira for ${requestLabel}, then retry to recover the task.`, { cause: error });
    }
  });
  return {
    success: !created.linkFailed,
    action: 'backup_review',
    targetId: params.pageId,
    createdIssueKey: created.key,
    pageId: params.pageId,
    pageTitle: params.pageTitle,
    pageUrl: params.pageUrl,
    message: created.linkFailed
      ? `Review ${created.key} exists, but the Confluence link failed. Retry the link without creating another task.`
      : created.recovered ? `Reused open backup review ${created.key}.`
      : `Created backup review task ${created.key} for "${params.pageTitle}".`,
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
    ? null
    : Math.max(0, Math.floor((Date.now() - lastMs) / (1000 * 60 * 60 * 24)));
  const busFactor = page.contributors.length || null;

  return {
    pageId: page.pageId,
    title: page.title,
    spaceKey: page.spaceKey,
    url: page.url,
    lastUpdated: page.lastUpdated,
    daysSinceUpdated,
    isStale: daysSinceUpdated === null ? null : daysSinceUpdated >= 60,
    busFactor,
    isSoloMaintained: busFactor === null ? null : busFactor === 1,
    contributors: page.contributors,
    projects,
  };
}
