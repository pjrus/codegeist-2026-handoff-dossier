import api, { route } from '@forge/api';
import { assertSafeKey, mapWithConcurrency } from '../queryUtils';
import { JiraProjectSummary, JiraUser } from '../types';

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

export async function assignableUsersByProject(projects: Set<string>, scope: string | undefined, teammates: JiraUser[]) {
  return new Map(await mapWithConcurrency([...projects].filter(Boolean), 4, async key => [
    key, key === scope ? teammates : await listAssignableUsers(key),
  ] as const));
}

const MAX_PROJECT_PAGES = 10;

export async function listJiraProjects(strict = false): Promise<JiraProjectSummary[]> {
  const projects: JiraProjectSummary[] = [];
  let startAt = 0;

  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const res = await api
      .asUser()
      .requestJira(
        route`/rest/api/3/project/search?maxResults=50&startAt=${startAt}&orderBy=name`
      );
    if (!res.ok && strict) throw new Error('Could not verify visible Jira projects.');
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
    if (!res.ok) {
      throw new Error(`Could not load assignable users for project ${safeProject} (${res.status}).`);
    }
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    if (Array.isArray(raw)) {
      addValidUsers(raw, usersById);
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
    if (!res.ok) {
      throw new Error(`Could not load assignable users (${res.status}).`);
    }
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    if (!Array.isArray(raw) || raw.length === 0) break;
    addValidUsers(raw, usersById);
    if (raw.length < pageSize) break;
    startAt += raw.length;
  }

  return Array.from(usersById.values());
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

export async function canAdministerProject(projectKey: string): Promise<boolean> {
  const response = await api.asUser().requestJira(
    route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=ADMINISTER_PROJECTS`
  );
  if (!response.ok) throw new Error('Could not verify Jira project permissions.');
  const data = await response.json() as { permissions?: { ADMINISTER_PROJECTS?: { havePermission?: boolean } } };
  return data.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
}

export async function getProjectId(projectKey: string): Promise<string> {
  const response = await api.asUser().requestJira(route`/rest/api/3/project/${projectKey}`);
  if (!response.ok) throw new Error('Could not resolve the Jira project.');
  const project = await response.json() as { id?: string };
  if (!project.id) throw new Error('Jira did not return a project ID.');
  return project.id;
}
