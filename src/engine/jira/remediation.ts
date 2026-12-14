import api, { route } from '@forge/api';
import { assertSafeKey, escapeQueryLiteral } from '../queryUtils';
import { resolveProjectIssueTypeName } from './directory';
import { buildAdfDoc } from './adf';
import { getSiteBaseUrl, resolveAbsoluteSiteUrl } from './urls';

function buildOwnerLabel(targetAccountId: string): string {
  const safe = targetAccountId.replace(/[^a-zA-Z0-9]/g, '').slice(-16) || 'unknown';
  return `baton-owner-${safe}`;
}

export async function findOpenContinuityGapTask(
  projectKey: string,
  targetAccountId: string,
  lastCreatedId?: number
): Promise<{ key: string; summary: string } | null> {
  const safeProject = assertSafeKey(projectKey, 'Jira project key');
  const ownerLabel = buildOwnerLabel(targetAccountId);
  const labels = `labels = "baton-continuity-gap" AND labels = "${ownerLabel}"`;
  const taskMatch = lastCreatedId === undefined ? labels : `((${labels}) OR id = ${lastCreatedId})`;
  const jql = `project = "${escapeQueryLiteral(safeProject)}" AND ${taskMatch} AND statusCategory != Done`;
  const match = await searchContinuityGapTask(jql, lastCreatedId);
  return match ? { key: match.key, summary: match.summary } : null;
}

export async function findContinuityGapTaskByRequest(requestLabel: string) {
  return searchContinuityGapTask(`labels = "${escapeQueryLiteral(requestLabel)}"`);
}

async function searchContinuityGapTask(jql: string, lastCreatedId?: number) {
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults: 1,
      fields: ['summary'],
      ...(lastCreatedId === undefined ? {} : { reconcileIssues: [lastCreatedId] }),
    }),
  });
  if (!res.ok) throw new Error(`Could not check for an existing continuity task (${res.status}). Try again.`);
  const data = (await res.json()) as { issues?: Array<Record<string, unknown>> };
  const first = data.issues?.[0];
  if (!first?.key) return null;
  const fields = (first.fields ?? {}) as Record<string, unknown>;
  return {
    id: Number(first.id),
    key: String(first.key),
    summary: String(fields.summary ?? ''),
  };
}

export async function createContinuityGapJiraTask(params: {
  projectKey: string;
  targetAccountId: string;
  assigneeAccountId: string;
  summary: string;
  descriptionLines: string[];
  requestLabel?: string;
}): Promise<{ id: number; key: string }> {
  const safeProject = assertSafeKey(params.projectKey, 'Jira project key');
  const issueTypeName = await resolveProjectIssueTypeName(safeProject);
  const ownerLabel = buildOwnerLabel(params.targetAccountId);
  const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: safeProject },
        issuetype: { name: issueTypeName },
        summary: params.summary,
        assignee: params.assigneeAccountId ? { accountId: params.assigneeAccountId } : undefined,
        labels: ['baton-continuity-gap', ownerLabel, ...(params.requestLabel ? [params.requestLabel] : [])],
        description: buildAdfDoc(params.descriptionLines),
      },
    }),
  });

  if (!res.ok) {
    if (res.status === 429) {
      const seconds = Number(res.headers?.get('Retry-After'));
      const when = seconds > 0 && Number.isFinite(seconds) ? `in ${Math.ceil(seconds)} seconds` : 'later';
      throw Object.assign(new Error(`Jira rate limit reached. Retry ${when}.`), { status: 429 });
    }
    const msg = await res.text().catch(() => '');
    throw Object.assign(new Error(`Failed to create Continuity Gap Task (${res.status}): ${msg.slice(0, 180)}`), {
      status: res.status,
    });
  }

  const data = (await res.json()) as { id?: string; key?: string };
  const id = Number(data.id);
  if (!Number.isSafeInteger(id) || id <= 0 || !data.key) {
    throw new Error('Jira did not return the new continuity task ID. Check Jira before trying again.');
  }
  return { id, key: data.key };
}

export async function linkConfluencePageToJiraIssue(params: {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
  siteBaseUrl?: string;
}): Promise<void> {
  const safeKey = assertSafeKey(params.issueKey, 'Jira issue key');
  const safePageId = params.pageId.trim();
  if (!/^\d{1,20}$/.test(safePageId)) {
    throw new Error(`Invalid Confluence page ID: "${params.pageId}"`);
  }

  const base = params.siteBaseUrl?.replace(/\/+$/, '') || (await getSiteBaseUrl());
  const rawUrl = (params.pageUrl ?? '').trim();
  const isSameSiteWikiUrl =
    rawUrl.startsWith('/wiki/') ||
    (Boolean(base) && rawUrl.toLowerCase().startsWith(`${base!.toLowerCase()}/wiki/`));
  const targetUrl = isSameSiteWikiUrl ? rawUrl : `/wiki/pages/${safePageId}`;
  const absoluteUrl = await resolveAbsoluteSiteUrl(targetUrl, base);

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${safeKey}/remotelink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      globalId: `appId=baton&pageId=${safePageId}`,
      application: { type: 'com.atlassian.confluence', name: 'Confluence' },
      relationship: 'mentioned in',
      object: {
        url: absoluteUrl,
        title: params.pageTitle,
      },
    }),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to link Confluence page to ${safeKey} (${res.status}): ${msg.slice(0, 160)}`);
  }
}

export async function findReviewByRequest(project: string, requestLabel: string) {
  const jql = `project = "${assertSafeKey(project, 'project')}" AND labels = "baton-doc-backup-review" AND labels = "${escapeQueryLiteral(requestLabel)}"`;
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, fields: ['status'], maxResults: 2 }),
  });
  if (!res.ok) throw new Error('Could not check the earlier review request. Retry later.');
  const result = await res.json() as { issues?: { key: string; fields?: { status?: { statusCategory?: { key?: string } } } }[] };
  if (result.issues?.length !== 1 || !result.issues[0].key) {
    throw new Error(`Check Jira for the request label ${requestLabel}. Baton needs one matching review before it can continue.`);
  }
  const issue = result.issues[0];
  return { key: issue.key, done: issue.fields?.status?.statusCategory?.key === 'done' };
}

export async function createBackupDocReviewJiraTask(params: {
  projectKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
  assigneeAccountId: string;
  outgoingDisplayName: string;
  notes?: string;
  requestLabel?: string;
}): Promise<{ key: string; linkFailed?: boolean }> {
  const safeProject = assertSafeKey(params.projectKey, 'Jira project key');
  const issueTypeName = await resolveProjectIssueTypeName(safeProject);
  const descriptionLines = [
    `Backup documentation review requested via Baton — Knowledge Gap Remediation Workbench.`,
    `Review contact: ${params.outgoingDisplayName}`,
    'Open the linked Confluence page using your existing access.',
    '',
    `Action Items:`,
    `- Review the runbook/spec and verify steps are up to date.`,
    `- Make a small co-edit or add your backup contact info so Bus Factor increases from 1 to 2+.`,
    params.notes?.trim() ? `Manager Notes: ${params.notes.trim()}` : '',
  ].filter(Boolean);

  const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: safeProject },
        issuetype: { name: issueTypeName },
        summary: '[Baton Doc Review] Co-own a Confluence page',
        assignee: params.assigneeAccountId ? { accountId: params.assigneeAccountId } : undefined,
        labels: ['baton-doc-backup-review', ...(params.requestLabel ? [params.requestLabel] : [])],
        description: buildAdfDoc(descriptionLines),
      },
    }),
  });

  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw Object.assign(new Error(`Failed to create doc review task (${res.status}): ${msg.slice(0, 160)}`), { status: res.status });
  }

  const created = (await res.json()) as { key?: string };
  const key = String(created.key ?? '');
  if (!key) throw new Error('Jira did not return a task key. Check Jira before retrying.');
  if (params.pageId) {
    try {
      await linkConfluencePageToJiraIssue({
        issueKey: key,
        pageId: params.pageId,
        pageTitle: 'Confluence documentation',
        pageUrl: '',
      });
    } catch {
      return { key, linkFailed: true };
    }
  }
  return { key };
}
