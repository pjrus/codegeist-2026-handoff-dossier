import api, { route } from '@forge/api';
import { assertSafeKey, escapeQueryLiteral, mapWithConcurrency } from '../queryUtils';
import { isHighOrActiveStatusPriority } from '../scoring';
import { IssueLinkSummary, JiraIssueSnapshot, RemoteConfluenceLink } from '../types';
import { mapJiraComment } from './comments';
import { extractTextFromAdf } from './adf';

const JIRA_ISSUE_FIELDS = [
  'summary',
  'status',
  'priority',
  'duedate',
  'updated',
  'assignee',
  'reporter',
  'project',
  'comment',
  'issuelinks',
  'watches',
];

function mapRawJiraIssue(
  raw: Record<string, unknown>,
  remoteLinks: RemoteConfluenceLink[],
  docsChecked: boolean
): JiraIssueSnapshot {
  const key = String(raw.key ?? '');
  const fields = (raw.fields ?? {}) as Record<string, unknown>;
  const statusObj = (fields.status ?? {}) as Record<string, unknown>;
  const statusCat = (statusObj.statusCategory ?? {}) as Record<string, unknown>;
  const priorityObj = (fields.priority ?? {}) as Record<string, unknown>;
  const projectObj = (fields.project ?? {}) as Record<string, unknown>;
  const assigneeObj = fields.assignee as Record<string, unknown> | undefined;
  const reporterObj = fields.reporter as Record<string, unknown> | undefined;
  const watchesObj = (fields.watches ?? {}) as Record<string, unknown>;

  const commentContainer = (fields.comment ?? {}) as {
    comments?: Array<Record<string, unknown>>;
    total?: number;
  };
  const comments = (commentContainer.comments ?? []).map(mapJiraComment);

  const rawLinks = (fields.issuelinks ?? []) as Array<Record<string, unknown>>;
  const links: IssueLinkSummary[] = [];
  for (const link of rawLinks) {
    const linkType = (link.type ?? {}) as Record<string, unknown>;
    const typeName = String(linkType.name ?? 'Relates');
    const isBlocker = /block|depend/i.test(typeName);
    if (link.outwardIssue) {
      const out = link.outwardIssue as Record<string, unknown>;
      const outFields = (out.fields ?? {}) as Record<string, unknown>;
      links.push({
        type: String(linkType.outward ?? typeName),
        direction: 'outward',
        linkedIssueKey: String(out.key ?? ''),
        linkedIssueSummary: String(outFields.summary ?? ''),
        isBlocker,
      });
    }
    if (link.inwardIssue) {
      const inn = link.inwardIssue as Record<string, unknown>;
      const innFields = (inn.fields ?? {}) as Record<string, unknown>;
      links.push({
        type: String(linkType.inward ?? typeName),
        direction: 'inward',
        linkedIssueKey: String(inn.key ?? ''),
        linkedIssueSummary: String(innFields.summary ?? ''),
        isBlocker,
      });
    }
  }

  const description = extractTextFromAdf(fields.description).replace(/\s+/g, ' ').trim();

  return {
    id: String(raw.id ?? ''),
    key,
    summary: String(fields.summary ?? ''),
    description: description ? description.slice(0, 1500) : undefined,
    projectKey: String(projectObj.key ?? ''),
    projectId: projectObj.id ? String(projectObj.id) : undefined,
    status: String(statusObj.name ?? 'To Do'),
    statusCategory: String(statusCat.key ?? 'new'),
    priority: String(priorityObj.name ?? 'Medium'),
    dueDate: typeof fields.duedate === 'string' ? fields.duedate : undefined,
    updated: String(fields.updated ?? ''),
    assignee: assigneeObj
      ? {
          accountId: String(assigneeObj.accountId ?? ''),
          displayName: String(assigneeObj.displayName ?? ''),
        }
      : undefined,
    reporter: reporterObj
      ? {
          accountId: String(reporterObj.accountId ?? ''),
          displayName: String(reporterObj.displayName ?? ''),
        }
      : undefined,
    comments,
    commentsTruncated: (commentContainer.total ?? comments.length) > comments.length || undefined,
    links,
    remoteConfluencePageIds: remoteLinks.map((l) => l.pageId),
    remoteConfluenceLinks: remoteLinks,
    docsChecked,
    watcherCount: Number(watchesObj.watchCount ?? 0),
  };
}

/**
 * Fetches Confluence remote links attached to a Jira issue, retrying once on HTTP 429.
 * Captures `{ pageId, title, url }` directly so linked pages resolve even when authored by teammates.
 */
async function fetchRemoteConfluenceLinks(
  issueKey: string
): Promise<{ links: RemoteConfluenceLink[]; checked: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);

      if (res.status === 429 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
      if (!res.ok) return { links: [], checked: false };

      const rawLinks = (await res.json()) as Array<Record<string, unknown>>;
      const byPageId = new Map<string, RemoteConfluenceLink>();

      for (const link of rawLinks) {
        const globalId = String(link.globalId ?? '');
        const obj = (link.object ?? {}) as Record<string, unknown>;
        const url = String(obj.url ?? '');
        const title = String(obj.title ?? 'Linked Confluence Page');

        const application = link.application as { type?: string } | undefined;
        const isConfluenceUrl = /^https:\/\/[^/]+\/wiki\/(?:spaces\/[^/]+\/)?pages\/\d+(?:[/?#]|$)/i.test(url);
        if (application?.type !== 'com.atlassian.confluence' && !isConfluenceUrl) continue;

        const matchGlobal = globalId.match(/pageId=(\d+)/);
        const matchUrl = url.match(/\/pages\/(\d+)/);
        const pageId = matchGlobal?.[1] ?? matchUrl?.[1];

        if (pageId && !byPageId.has(pageId)) {
          byPageId.set(pageId, { pageId, title, url });
        }
      }

      return { links: Array.from(byPageId.values()), checked: true };
    } catch {
      return { links: [], checked: false };
    }
  }
  return { links: [], checked: false };
}

export async function fetchOpenIssuesForUser(
  accountId: string,
  projectKey?: string,
  maxResults = 40,
  reconcileIssues?: number[]
): Promise<{ issues: JiraIssueSnapshot[]; truncated: boolean }> {
  const safeAccountId = escapeQueryLiteral(accountId);
  const jqlParts = [`assignee = "${safeAccountId}"`, `statusCategory != Done`];
  if (projectKey) {
    const safeProject = assertSafeKey(projectKey, 'Jira project key');
    jqlParts.unshift(`project = "${escapeQueryLiteral(safeProject)}"`);
  }
  const jql = `${jqlParts.join(' AND ')} ORDER BY priority DESC, updated DESC`;

  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults,
      fields: JIRA_ISSUE_FIELDS,
      ...(reconcileIssues?.length ? { reconcileIssues } : {}),
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira search failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    issues?: Array<Record<string, unknown>>;
    nextPageToken?: string;
    isLast?: boolean;
  };
  const rawIssues = data.issues ?? [];
  const truncated = Boolean(data.nextPageToken) || data.isLast === false;

  // Bounded concurrency (6 in-flight) prevents HTTP 429 rate-limit spikes
  const issues = await mapWithConcurrency(rawIssues, 6, async (raw) => {
    const key = String(raw.key ?? '');
    const remote = await fetchRemoteConfluenceLinks(key);
    return mapRawJiraIssue(raw, remote.links, remote.checked);
  });
  return { issues, truncated };
}

/**
 * Batch-fetches a specific list of Jira issue keys in a single JQL query (instead of N
 * individual issue requests), optionally skipping `/remotelink` calls when not needed.
 */
export async function fetchIssuesByKeys(
  issueKeys: string[],
  options?: { includeRemoteLinks?: boolean; fields?: string[]; strict?: boolean }
): Promise<JiraIssueSnapshot[]> {
  const uniqueSafeKeys = Array.from(
    new Set(issueKeys.map((k) => assertSafeKey(k, 'Jira issue key')))
  );
  if (uniqueSafeKeys.length === 0) return [];

  const fields = options?.fields ?? JIRA_ISSUE_FIELDS;
  const includeRemoteLinks = options?.includeRemoteLinks ?? false;
  const rawIssues: Array<Record<string, unknown>> = [];

  // Jira JQL `key in (...)` handles up to 50 keys cleanly per batch
  for (let i = 0; i < uniqueSafeKeys.length; i += 50) {
    const chunk = uniqueSafeKeys.slice(i, i + 50);
    const ids = chunk.filter(k => /^\d+$/.test(k));
    const keys = chunk.filter(k => !/^\d+$/.test(k));
    const jql = [
      ids.length ? `id in (${ids.join(', ')})` : '',
      keys.length ? `key in (${keys.map(k => `"${escapeQueryLiteral(k)}"`).join(', ')})` : '',
    ].filter(Boolean).join(' OR ');
    let nextPageToken: string | undefined;
    do {
      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jql,
          maxResults: chunk.length,
          fields,
          nextPageToken,
        }),
      });
      if (!res.ok) {
        if (res.status === 400) {
          // Jira Cloud rejects the entire `key in (...)` JQL when any single key is deleted
          // or hidden by permissions; fall back per key so surviving issues still load.
          const fieldsParam = fields.join(',');
          const individual = await mapWithConcurrency(chunk, 6, async (key) => {
            try {
              const singleRes = await api
                .asUser()
                .requestJira(route`/rest/api/3/issue/${key}?fields=${fieldsParam}`);
              if (!singleRes.ok) {
                if (options?.strict && ![403, 404].includes(singleRes.status)) {
                  throw new Error('Jira could not verify issue access.');
                }
                return null;
              }
              return (await singleRes.json()) as Record<string, unknown>;
            } catch (error) {
              if (options?.strict) throw error;
              return null;
            }
          });
          for (const item of individual) {
            if (item) rawIssues.push(item);
          }
          break;
        }
        const errText = await res.text();
        throw new Error(`Jira batch issue fetch failed (${res.status}): ${errText.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        issues?: Array<Record<string, unknown>>;
        nextPageToken?: string;
        isLast?: boolean;
      };
      rawIssues.push(...(data.issues ?? []));
      nextPageToken = data.isLast ? undefined : data.nextPageToken;
    } while (nextPageToken);
  }

  if (!includeRemoteLinks) {
    return rawIssues.map((raw) => mapRawJiraIssue(raw, [], false));
  }

  return mapWithConcurrency(rawIssues, 6, async (raw) => {
    const key = String(raw.key ?? '');
    const remote = await fetchRemoteConfluenceLinks(key);
    return mapRawJiraIssue(raw, remote.links, remote.checked);
  });
}

export async function fetchSingleIssue(issueKey: string): Promise<JiraIssueSnapshot> {
  const safeKey = assertSafeKey(issueKey, 'Jira issue key');
  const res = await api
    .asUser()
    .requestJira(
      route`/rest/api/3/issue/${safeKey}?fields=summary,description,status,priority,duedate,updated,assignee,reporter,project,comment,issuelinks,watches`
    );
  if (!res.ok) {
    throw new Error(`Failed to fetch issue ${safeKey} (${res.status})`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const remote = await fetchRemoteConfluenceLinks(safeKey);
  return mapRawJiraIssue(raw, remote.links, remote.checked);
}

export async function countOpenWipByAssignee(projectKey?: string): Promise<{
  counts: Record<string, number>;
  partial: boolean;
}> {
  const safeProject = projectKey ? assertSafeKey(projectKey, 'Jira project key') : undefined;
  const jql = safeProject
    ? `project = "${escapeQueryLiteral(safeProject)}" AND statusCategory != Done AND assignee is not EMPTY`
    : `statusCategory != Done AND assignee is not EMPTY`;

  const counts: Record<string, number> = {};
  try {
    let nextPageToken: string | undefined;

    // Paginate up to 500 open issues (lightweight `assignee`-only projection) so WIP counts stay accurate
    for (let page = 0; page < 5; page++) {
      const body: Record<string, unknown> = { jql, maxResults: 100, fields: ['assignee'] };
      if (nextPageToken) body.nextPageToken = nextPageToken;

      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return { counts, partial: true };
      const data = (await res.json()) as {
        issues?: Array<Record<string, unknown>>;
        nextPageToken?: string;
        isLast?: boolean;
      };
      for (const issue of data.issues ?? []) {
        const fields = (issue.fields ?? {}) as Record<string, unknown>;
        const assignee = fields.assignee as Record<string, unknown> | undefined;
        const id = typeof assignee?.accountId === 'string' ? assignee.accountId : '';
        if (id) counts[id] = (counts[id] ?? 0) + 1;
      }
      if (!data.nextPageToken || data.isLast) return { counts, partial: false };
      nextPageToken = data.nextPageToken;
    }
  } catch {
    return { counts, partial: true };
  }
  return { counts, partial: true };
}

export async function fetchOpenIssuesForProject(
  projectKey?: string,
  maxResults = 80
): Promise<{ issues: JiraIssueSnapshot[]; truncated: boolean; docsTruncated: boolean }> {
  const safeProject = projectKey ? assertSafeKey(projectKey, 'Jira project key') : undefined;
  const jql = safeProject
    ? `project = "${escapeQueryLiteral(safeProject)}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`
    : `statusCategory != Done ORDER BY priority DESC, updated DESC`;

  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults,
      fields: JIRA_ISSUE_FIELDS,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira project scan failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    issues?: Array<Record<string, unknown>>;
    nextPageToken?: string;
    isLast?: boolean;
  };
  const rawIssues = data.issues ?? [];
  const truncated = Boolean(data.nextPageToken) || data.isLast === false;

  // Select up to 35 high-priority or active issues to check Confluence remote links cleanly
  const keysToCheck = new Set<string>();
  let docsTruncated = false;
  for (const raw of rawIssues) {
    const fields = (raw.fields ?? {}) as Record<string, unknown>;
    const statusObj = (fields.status ?? {}) as Record<string, unknown>;
    const statusCat = (statusObj.statusCategory ?? {}) as Record<string, unknown>;
    const priorityObj = (fields.priority ?? {}) as Record<string, unknown>;
    const priorityName = String(priorityObj.name ?? 'Medium').toLowerCase();
    const statusCategoryKey = String(statusCat.key ?? 'new').toLowerCase();

    if (isHighOrActiveStatusPriority(statusCategoryKey, priorityName)) {
      if (keysToCheck.size < 35) {
        keysToCheck.add(String(raw.key ?? ''));
      } else {
        docsTruncated = true;
        break;
      }
    }
  }

  const issues = await mapWithConcurrency(rawIssues, 6, async (raw) => {
    const key = String(raw.key ?? '');
    if (keysToCheck.has(key)) {
      const remote = await fetchRemoteConfluenceLinks(key);
      return mapRawJiraIssue(raw, remote.links, remote.checked);
    }
    return mapRawJiraIssue(raw, [], false);
  });

  return {
    issues,
    truncated,
    docsTruncated: docsTruncated || issues.some((issue) => keysToCheck.has(issue.key) && !issue.docsChecked),
  };
}
