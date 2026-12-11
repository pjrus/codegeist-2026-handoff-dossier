import api, { getAppContext, route } from '@forge/api';
import {
  assertSafeKey,
  escapeQueryLiteral,
  mapWithConcurrency,
} from './queryUtils';
import { isHighOrActiveStatusPriority } from './scoring';
import {
  IssueCommentSummary,
  IssueLinkSummary,
  JiraIssueSnapshot,
  JiraProjectSummary,
  JiraUser,
  RemoteConfluenceLink,
} from './types';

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

function extractTextFromAdf(node: unknown): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractTextFromAdf).join(' ');
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (Array.isArray(rec.content)) return extractTextFromAdf(rec.content);
  }
  return '';
}

export function buildAdfDoc(lines: string[]): Record<string, unknown> {
  const paragraphs = lines.filter((line) => line.trim().length > 0);
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    })),
  };
}

function buildAdfComment(text: string): Record<string, unknown> {
  return {
    body: buildAdfDoc(text.split('\n')),
  };
}

function readBatonPlanId(body: string): string | undefined {
  return body.startsWith('[Baton Work Handoff Brief]')
    ? body.match(/\[Baton plan ([a-zA-Z0-9-]+)\]$/)?.[1]
    : undefined;
}

function mapJiraComment(comment: Record<string, unknown>): IssueCommentSummary {
  const author = (comment.author ?? {}) as Record<string, unknown>;
  const body = extractTextFromAdf(comment.body);
  const batonPlanId = readBatonPlanId(body);
  return {
    authorAccountId: String(author.accountId ?? ''),
    authorDisplayName: String(author.displayName ?? 'Unknown'),
    created: String(comment.created ?? ''),
    ...(batonPlanId ? { batonPlanId } : {}),
    excerpt: body.replace(/\s+/g, ' ').trim().slice(0, 160),
  };
}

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

export async function getCurrentUser(): Promise<JiraUser> {
  const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
  if (!res.ok) {
    throw new Error(`Failed to load current Jira user (${res.status})`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  return {
    accountId: String(data.accountId ?? ''),
    displayName: String(data.displayName ?? 'Current User'),
  };
}

const MAX_PROJECT_PAGES = 10;

export async function listJiraProjects(): Promise<JiraProjectSummary[]> {
  const projects: JiraProjectSummary[] = [];
  let startAt = 0;

  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const res = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/project/search?maxResults=50&startAt=${startAt}&orderBy=name`
      );
    if (!res.ok) break;
    const data = (await res.json()) as {
      values?: Array<Record<string, unknown>>;
      isLast?: boolean;
      total?: number;
    };
    const values = data.values ?? [];
    for (const p of values) {
      projects.push({
        id: String(p.id ?? ''),
        key: String(p.key ?? ''),
        name: String(p.name ?? ''),
      });
    }
    if (data.isLast === true || values.length < 50) break;
    startAt += values.length;
    if (typeof data.total === 'number' && startAt >= data.total) break;
  }

  return projects;
}

const SYSTEM_SERVICE_NAME_RE =
  /^(oneatlassian|automation for jira|jira service|bitbucket\d*|confluence\d*|atlassian\s+(bot|assist|service))/i;
const MAX_USER_PAGES = 5;
const ASSIGNABLE_SEARCH_MAX_RESULTS = 1000;

function addValidUsers(
  raw: Array<Record<string, unknown>>,
  usersById: Map<string, JiraUser>
): void {
  for (const u of raw) {
    const name = String(u.displayName ?? '');
    const accountId = String(u.accountId ?? '');
    if (
      accountId &&
      u.accountType === 'atlassian' &&
      u.active !== false &&
      !SYSTEM_SERVICE_NAME_RE.test(name.trim()) &&
      !usersById.has(accountId)
    ) {
      usersById.set(accountId, {
        accountId,
        displayName: name || 'Unknown User',
      });
    }
  }
}

export async function listAssignableUsers(projectKey?: string): Promise<JiraUser[]> {
  const safeProject = projectKey ? assertSafeKey(projectKey, 'Jira project key') : undefined;
  const usersById = new Map<string, JiraUser>();

  if (safeProject) {
    // Jira's /user/assignable/search slices [startAt, startAt + maxResults] before filtering
    // by project permission, so requesting up to 1000 in one call with `query=` avoids
    // short-page truncation and satisfies Jira's required query parameter.
    const res = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/user/assignable/search?project=${safeProject}&query=&maxResults=${ASSIGNABLE_SEARCH_MAX_RESULTS}&startAt=0`
      );
    if (res.ok) {
      const raw = (await res.json()) as Array<Record<string, unknown>>;
      if (Array.isArray(raw)) {
        addValidUsers(raw, usersById);
      }
    }
    return Array.from(usersById.values());
  }

  // Org-wide mode: Jira's /multiProjectSearch computes an intersection across projects
  // (returning only users assignable to EVERY project). Per Jira Cloud docs, paginate
  // /rest/api/3/users/search directly to collect all active org users.
  const pageSize = 100;
  let startAt = 0;
  for (let page = 0; page < MAX_USER_PAGES; page++) {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/users/search?maxResults=${pageSize}&startAt=${startAt}`);
    if (!res.ok) break;
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    if (!Array.isArray(raw) || raw.length === 0) break;
    addValidUsers(raw, usersById);
    if (raw.length < pageSize) break;
    startAt += raw.length;
  }

  return Array.from(usersById.values());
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
  options?: { includeRemoteLinks?: boolean; fields?: string[] }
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
    const jql = `key in (${chunk.map((k) => `"${escapeQueryLiteral(k)}"`).join(', ')})`;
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
              if (!singleRes.ok) return null;
              return (await singleRes.json()) as Record<string, unknown>;
            } catch {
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

export async function fetchIssueAssignment(issueKey: string): Promise<{
  accountId: string | null;
  done: boolean;
}> {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${key}?fields=assignee,status`);
  if (!res.ok) {
    throw Object.assign(new Error(`Could not verify the current assignment for ${key} (${res.status}).`), {
      status: res.status,
    });
  }
  const { fields } = (await res.json()) as {
    fields: { assignee?: { accountId?: string } | null; status?: { statusCategory?: { key?: string } } };
  };
  return {
    accountId: fields.assignee?.accountId ?? null,
    done: fields.status?.statusCategory?.key?.toLowerCase() === 'done',
  };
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

export async function reassignJiraIssue(
  issueKey: string,
  newAssigneeAccountId: string | null,
  guard?: { expectedAssigneeAccountId: string | null; requireOpen: boolean }
): Promise<void> {
  const safeKey = assertSafeKey(issueKey, 'Jira issue key');
  if (guard) {
    const live = await fetchIssueAssignment(safeKey);
    if (live.accountId !== guard.expectedAssigneeAccountId || (guard.requireOpen && live.done)) {
      throw Object.assign(new Error('Jira status or assignee changed before the write. Refresh the issue before retrying.'), {
        status: 409,
      });
    }
  }
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${safeKey}/assignee`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: newAssigneeAccountId }),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw Object.assign(new Error(`Failed to reassign ${safeKey} (${res.status}): ${msg.slice(0, 150)}`), {
      status: res.status,
    });
  }
  if (guard) {
    // The Jira write is unconditional. Verify the resulting assignee before callers record
    // a handoff or post a comment. Treat an unavailable confirmation as an uncertain write.
    const confirmed = await fetchIssueAssignment(safeKey).catch((cause: unknown) => {
      throw new Error(`Could not confirm the Jira assignment for ${safeKey}. Check the issue before retrying.`, { cause });
    });
    if (confirmed.accountId !== newAssigneeAccountId) {
      throw Object.assign(new Error('Jira changed during the assignment. Review the current issue in Jira.'), {
        status: 409,
      });
    }
  }
}

export async function hasHandoffComment(
  issueKey: string,
  planId: string,
  since: string,
  executorAccountId: string
): Promise<boolean> {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const sinceMs = Date.parse(since);
  let startAt = 0;
  while (true) {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${key}/comment?orderBy=-created&startAt=${startAt}&maxResults=50`
    );
    if (!res.ok) throw new Error(`Could not verify the previous Jira comment for ${key} (${res.status}).`);
    const page = await res.json() as { total: number; comments: Array<Record<string, unknown>> };
    const comments = page.comments.map(mapJiraComment);
    if (comments.some((comment) =>
      comment.batonPlanId === planId &&
      comment.authorAccountId === executorAccountId &&
      Date.parse(comment.created) >= sinceMs
    )) return true;
    startAt += comments.length;
    const oldest = comments.at(-1);
    if (!oldest || startAt >= page.total || Date.parse(oldest.created) < sinceMs) return false;
  }
}

export async function fetchJiraCommentsSince(issueKey: string, sinceMs: number): Promise<IssueCommentSummary[]> {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const comments: IssueCommentSummary[] = [];
  let startAt = 0;
  while (true) {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${key}/comment?orderBy=-created&startAt=${startAt}&maxResults=50`
    );
    if (!res.ok) throw new Error(`Could not read Jira comments for ${key} (${res.status}).`);
    const page = await res.json() as { total: number; comments: Array<Record<string, unknown>> };
    comments.push(...page.comments.map(mapJiraComment).filter((comment) => Date.parse(comment.created) > sinceMs));
    startAt += page.comments.length;
    const oldest = page.comments.at(-1);
    if (!oldest || startAt >= page.total || Date.parse(String(oldest.created)) <= sinceMs) return comments;
  }
}

export async function postJiraComment(issueKey: string, text: string): Promise<void> {
  const safeKey = assertSafeKey(issueKey, 'Jira issue key');
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${safeKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildAdfComment(text)),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw Object.assign(new Error(`Failed to comment on ${safeKey} (${res.status}): ${msg.slice(0, 150)}`), {
      status: res.status,
    });
  }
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

/**
 * Resolves a valid non-subtask issue type name for the given Jira project (prefers 'Task').
 */
export async function resolveProjectIssueTypeName(projectKey: string): Promise<string> {
  const safeProject = assertSafeKey(projectKey, 'Jira project key');
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/project/${safeProject}`);
    if (!res.ok) return 'Task';
    const data = (await res.json()) as {
      issueTypes?: Array<{ name?: string; subtask?: boolean }>;
    };
    const standard = (data.issueTypes ?? []).filter((t) => !t.subtask && Boolean(t.name));
    const exactTask = standard.find((t) => t.name?.toLowerCase() === 'task');
    return exactTask?.name ?? standard[0]?.name ?? 'Task';
  } catch {
    return 'Task';
  }
}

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

export async function getSiteBaseUrl(): Promise<string | undefined> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = (await res.json()) as { baseUrl?: string };
      if (typeof data.baseUrl === 'string' && /^https?:\/\//i.test(data.baseUrl)) {
        return data.baseUrl.replace(/\/+$/, '');
      }
    }
  } catch {
    // Fall through
  }
  return undefined;
}

export function getStudioUrl(siteBaseUrl?: string): string | undefined {
  if (!siteBaseUrl) return undefined;
  try {
    const { appAri, environmentAri } = getAppContext();
    return `${siteBaseUrl}/jira/apps/${appAri.appId}/${environmentAri.environmentId}`;
  } catch {
    return undefined;
  }
}

export async function resolveAbsoluteSiteUrl(
  url: string,
  knownBaseUrl?: string
): Promise<string> {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = knownBaseUrl?.replace(/\/+$/, '') || (await getSiteBaseUrl());
  if (base) {
    return `${base}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  }
  return trimmed;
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

export async function createBackupDocReviewJiraTask(params: {
  projectKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
  assigneeAccountId: string;
  outgoingDisplayName: string;
  notes?: string;
}): Promise<{ key: string }> {
  const safeProject = assertSafeKey(params.projectKey, 'Jira project key');
  const issueTypeName = await resolveProjectIssueTypeName(safeProject);
  const descriptionLines = [
    `Backup documentation review requested via Baton — Knowledge Gap Remediation Workbench.`,
    `Current sole editor: ${params.outgoingDisplayName}`,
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
        labels: ['baton-doc-backup-review'],
        description: buildAdfDoc(descriptionLines),
      },
    }),
  });

  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to create doc review task (${res.status}): ${msg.slice(0, 160)}`);
  }

  const created = (await res.json()) as { key?: string };
  const key = String(created.key ?? '');
  if (key && params.pageId) {
    try {
      await linkConfluencePageToJiraIssue({
        issueKey: key,
        pageId: params.pageId,
        pageTitle: 'Confluence documentation',
        pageUrl: '',
      });
    } catch {
      // Non-fatal if remote link fails
    }
  }
  return { key };
}
