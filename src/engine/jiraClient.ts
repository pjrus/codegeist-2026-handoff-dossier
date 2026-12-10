import api, { route } from '@forge/api';
import {
  IssueCommentSummary,
  IssueLinkSummary,
  JiraIssueSnapshot,
  JiraProjectSummary,
  JiraUser,
} from './types';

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

function buildAdfComment(text: string): Record<string, unknown> {
  const paragraphs = text.split('\n').filter((line) => line.trim().length > 0);
  return {
    body: {
      type: 'doc',
      version: 1,
      content: paragraphs.map((line) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: line }],
      })),
    },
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
    emailAddress: typeof data.emailAddress === 'string' ? data.emailAddress : undefined,
  };
}

export async function listJiraProjects(): Promise<JiraProjectSummary[]> {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/project/search?maxResults=50&orderBy=name`);
  if (!res.ok) return [];
  const data = (await res.json()) as { values?: Array<Record<string, unknown>> };
  return (data.values ?? []).map((p) => ({
    id: String(p.id ?? ''),
    key: String(p.key ?? ''),
    name: String(p.name ?? ''),
  }));
}

export async function listAssignableUsers(projectKey?: string): Promise<JiraUser[]> {
  const res = projectKey
    ? await api
        .asUser()
        .requestJira(
          route`/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=50`
        )
    : await api.asUser().requestJira(route`/rest/api/3/users/search?maxResults=50`);

  if (!res.ok) return [];
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  return raw
    .filter((u) => u.accountType === 'atlassian' && u.active !== false)
    .map((u) => ({
      accountId: String(u.accountId ?? ''),
      displayName: String(u.displayName ?? 'Unknown User'),
      emailAddress: typeof u.emailAddress === 'string' ? u.emailAddress : undefined,
    }));
}

async function fetchRemoteConfluencePageIds(issueKey: string): Promise<string[]> {
  try {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);
    if (!res.ok) return [];
    const links = (await res.json()) as Array<Record<string, unknown>>;
    const pageIds: string[] = [];
    for (const link of links) {
      const globalId = String(link.globalId ?? '');
      const matchGlobal = globalId.match(/pageId=(\d+)/);
      if (matchGlobal?.[1]) {
        pageIds.push(matchGlobal[1]);
        continue;
      }
      const obj = link.object as Record<string, unknown> | undefined;
      const url = String(obj?.url ?? '');
      const matchUrl = url.match(/\/pages\/(\d+)/);
      if (matchUrl?.[1]) {
        pageIds.push(matchUrl[1]);
      }
    }
    return Array.from(new Set(pageIds));
  } catch {
    return [];
  }
}

export async function fetchOpenIssuesForUser(
  accountId: string,
  projectKey?: string
): Promise<JiraIssueSnapshot[]> {
  const jqlParts = [
    `assignee = "${accountId}"`,
    `statusCategory != Done`,
  ];
  if (projectKey) {
    jqlParts.unshift(`project = "${projectKey}"`);
  }
  const jql = `${jqlParts.join(' AND ')} ORDER BY priority DESC, updated DESC`;

  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults: 40,
      fields: [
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
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira search failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as { issues?: Array<Record<string, unknown>> };
  const issues = data.issues ?? [];

  const snapshots = await Promise.all(
    issues.map(async (raw) => {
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
      };
      const comments: IssueCommentSummary[] = (commentContainer.comments ?? []).map((c) => {
        const author = (c.author ?? {}) as Record<string, unknown>;
        const excerpt = extractTextFromAdf(c.body).replace(/\s+/g, ' ').trim().slice(0, 160);
        return {
          authorAccountId: String(author.accountId ?? ''),
          authorDisplayName: String(author.displayName ?? 'Unknown'),
          created: String(c.created ?? ''),
          excerpt,
        };
      });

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

      const remoteConfluencePageIds = await fetchRemoteConfluencePageIds(key);

      return {
        id: String(raw.id ?? ''),
        key,
        summary: String(fields.summary ?? ''),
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
        links,
        remoteConfluencePageIds,
        watcherCount: Number(watchesObj.watchCount ?? 0),
      } satisfies JiraIssueSnapshot;
    })
  );

  return snapshots;
}

export async function fetchSingleIssue(issueKey: string): Promise<JiraIssueSnapshot> {
  const res = await api
    .asUser()
    .requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,priority,duedate,updated,assignee,reporter,project,comment,issuelinks,watches`
    );
  if (!res.ok) {
    throw new Error(`Unable to fetch Jira issue ${issueKey} (${res.status})`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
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
  };
  const comments: IssueCommentSummary[] = (commentContainer.comments ?? []).map((c) => {
    const author = (c.author ?? {}) as Record<string, unknown>;
    return {
      authorAccountId: String(author.accountId ?? ''),
      authorDisplayName: String(author.displayName ?? 'Unknown'),
      created: String(c.created ?? ''),
      excerpt: extractTextFromAdf(c.body).replace(/\s+/g, ' ').trim().slice(0, 160),
    };
  });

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

  const remoteConfluencePageIds = await fetchRemoteConfluencePageIds(issueKey);

  return {
    id: String(raw.id ?? ''),
    key: String(raw.key ?? issueKey),
    summary: String(fields.summary ?? ''),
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
    links,
    remoteConfluencePageIds,
    watcherCount: Number(watchesObj.watchCount ?? 0),
  };
}

export async function countOpenWipByAssignee(projectKey?: string): Promise<Record<string, number>> {
  const jql = projectKey
    ? `project = "${projectKey}" AND statusCategory != Done AND assignee is not EMPTY`
    : `statusCategory != Done AND assignee is not EMPTY`;

  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql, maxResults: 100, fields: ['assignee'] }),
    });
    if (!res.ok) return {};
    const data = (await res.json()) as { issues?: Array<Record<string, unknown>> };
    const counts: Record<string, number> = {};
    for (const issue of data.issues ?? []) {
      const fields = (issue.fields ?? {}) as Record<string, unknown>;
      const assignee = fields.assignee as Record<string, unknown> | undefined;
      const id = typeof assignee?.accountId === 'string' ? assignee.accountId : '';
      if (id) counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  } catch {
    return {};
  }
}

export async function reassignJiraIssue(
  issueKey: string,
  newAssigneeAccountId: string
): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/assignee`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: newAssigneeAccountId }),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to reassign ${issueKey} (${res.status}): ${msg.slice(0, 150)}`);
  }
}

export async function postJiraComment(issueKey: string, text: string): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildAdfComment(text)),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to comment on ${issueKey} (${res.status}): ${msg.slice(0, 150)}`);
  }
}

export async function fetchOpenIssuesForProject(
  projectKey?: string,
  maxResults = 80
): Promise<JiraIssueSnapshot[]> {
  const jql = projectKey
    ? `project = "${projectKey}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`
    : `statusCategory != Done ORDER BY priority DESC, updated DESC`;

  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults,
      fields: [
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
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira project scan failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as { issues?: Array<Record<string, unknown>> };
  const issues = data.issues ?? [];

  // Only fetch remote links for high-priority or active issues (capped at 35) to keep Bus Factor scan fast
  let remoteLinkBudget = 35;

  const snapshots = await Promise.all(
    issues.map(async (raw) => {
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
      };
      const comments: IssueCommentSummary[] = (commentContainer.comments ?? []).map((c) => {
        const author = (c.author ?? {}) as Record<string, unknown>;
        const excerpt = extractTextFromAdf(c.body).replace(/\s+/g, ' ').trim().slice(0, 160);
        return {
          authorAccountId: String(author.accountId ?? ''),
          authorDisplayName: String(author.displayName ?? 'Unknown'),
          created: String(c.created ?? ''),
          excerpt,
        };
      });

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

      const priorityName = String(priorityObj.name ?? 'Medium');
      const statusCategoryKey = String(statusCat.key ?? 'new');
      const shouldCheckDocs =
        remoteLinkBudget > 0 &&
        (statusCategoryKey.toLowerCase() === 'indeterminate' ||
          ['highest', 'high', 'blocker', 'critical'].includes(priorityName.toLowerCase()));

      let remoteConfluencePageIds: string[] = [];
      if (shouldCheckDocs) {
        remoteLinkBudget -= 1;
        remoteConfluencePageIds = await fetchRemoteConfluencePageIds(key);
      }

      return {
        id: String(raw.id ?? ''),
        key,
        summary: String(fields.summary ?? ''),
        projectKey: String(projectObj.key ?? ''),
        status: String(statusObj.name ?? 'To Do'),
        statusCategory: statusCategoryKey,
        priority: priorityName,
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
        links,
        remoteConfluencePageIds,
        watcherCount: Number(watchesObj.watchCount ?? 0),
      } satisfies JiraIssueSnapshot;
    })
  );

  return snapshots;
}

function buildOwnerLabel(targetAccountId: string): string {
  const safe = targetAccountId.replace(/[^a-zA-Z0-9]/g, '').slice(-16) || 'unknown';
  return `baton-owner-${safe}`;
}

export async function findOpenContinuityGapTask(
  projectKey: string,
  targetAccountId: string
): Promise<{ key: string; summary: string } | null> {
  const ownerLabel = buildOwnerLabel(targetAccountId);
  const jql = `project = "${projectKey}" AND labels = "baton-continuity-gap" AND labels = "${ownerLabel}" AND statusCategory != Done`;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql, maxResults: 1, fields: ['summary'] }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { issues?: Array<Record<string, unknown>> };
    const first = data.issues?.[0];
    if (!first?.key) return null;
    const fields = (first.fields ?? {}) as Record<string, unknown>;
    return {
      key: String(first.key),
      summary: String(fields.summary ?? ''),
    };
  } catch {
    return null;
  }
}

export async function createContinuityGapJiraTask(params: {
  projectKey: string;
  targetAccountId: string;
  assigneeAccountId: string;
  summary: string;
  descriptionLines: string[];
}): Promise<{ key: string }> {
  const ownerLabel = buildOwnerLabel(params.targetAccountId);
  const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: params.projectKey },
        issuetype: { name: 'Task' },
        summary: params.summary,
        priority: { name: 'High' },
        assignee: params.assigneeAccountId ? { accountId: params.assigneeAccountId } : undefined,
        labels: ['baton-continuity-gap', ownerLabel],
        description: {
          type: 'doc',
          version: 1,
          content: params.descriptionLines
            .filter((line) => line.trim().length > 0)
            .map((line) => ({
              type: 'paragraph',
              content: [{ type: 'text', text: line }],
            })),
        },
      },
    }),
  });

  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to create Continuity Gap Task (${res.status}): ${msg.slice(0, 180)}`);
  }

  const data = (await res.json()) as { key?: string };
  return { key: String(data.key ?? '') };
}

export async function linkConfluencePageToJiraIssue(params: {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
}): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${params.issueKey}/remotelink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      globalId: `appId=baton&pageId=${params.pageId}`,
      application: { type: 'com.atlassian.confluence', name: 'Confluence' },
      relationship: 'mentioned in',
      object: {
        url: params.pageUrl,
        title: params.pageTitle,
      },
    }),
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to link Confluence page to ${params.issueKey} (${res.status}): ${msg.slice(0, 160)}`);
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
  const descriptionLines = [
    `Backup documentation review requested via Baton — Knowledge Gap Remediation Workbench.`,
    `Solo-maintained Confluence page: "${params.pageTitle}"`,
    `Current sole editor: ${params.outgoingDisplayName}`,
    `Page URL: ${params.pageUrl}`,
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
        project: { key: params.projectKey },
        issuetype: { name: 'Task' },
        summary: `[Baton Doc Review] Co-own solo runbook: ${params.pageTitle.slice(0, 80)}`,
        priority: { name: 'High' },
        assignee: params.assigneeAccountId ? { accountId: params.assigneeAccountId } : undefined,
        labels: ['baton-doc-backup-review'],
        description: {
          type: 'doc',
          version: 1,
          content: descriptionLines.map((line) => ({
            type: 'paragraph',
            content: [{ type: 'text', text: line }],
          })),
        },
      },
    }),
  });

  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Failed to create doc review task (${res.status}): ${msg.slice(0, 160)}`);
  }

  const created = (await res.json()) as { key?: string };
  const key = String(created.key ?? '');
  if (key && params.pageId && params.pageUrl) {
    try {
      await linkConfluencePageToJiraIssue({
        issueKey: key,
        pageId: params.pageId,
        pageTitle: params.pageTitle,
        pageUrl: params.pageUrl,
      });
    } catch {
      // Non-fatal if remote link fails
    }
  }
  return { key };
}
