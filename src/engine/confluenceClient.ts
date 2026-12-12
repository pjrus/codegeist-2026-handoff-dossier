import api, { route } from '@forge/api';
import { assertSafeKey, buildConfluenceUrl, escapeQueryLiteral } from './queryUtils';
import {
  CONFLUENCE_PAGE_LIMIT,
  ConfluencePageContributor,
  ConfluencePageSnapshot,
  ConfluenceSpaceSummary,
} from './types';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractPageContributors(page: Record<string, unknown>): {
  authorAccountId?: string;
  contributors: ConfluencePageContributor[];
} {
  const history = (page.history ?? {}) as Record<string, unknown>;
  const createdBy = (history.createdBy ?? {}) as Record<string, unknown>;
  const contributorsObj = (history.contributors ?? {}) as Record<string, unknown>;
  const publishers = (contributorsObj.publishers ?? {}) as Record<string, unknown>;
  const pubUsers = (publishers.users ?? []) as Array<Record<string, unknown>>;
  const version = (page.version ?? {}) as Record<string, unknown>;
  const lastEditor = (version.by ?? {}) as Record<string, unknown>;

  const creatorId = typeof createdBy.accountId === 'string' ? createdBy.accountId : '';
  const contributorMap = new Map<string, ConfluencePageContributor>();

  if (creatorId) {
    contributorMap.set(creatorId, {
      accountId: creatorId,
      displayName: String(createdBy.displayName ?? createdBy.publicName ?? 'Page Author'),
      isCreator: true,
    });
  }

  for (const u of [...pubUsers, lastEditor]) {
    const id = typeof u.accountId === 'string' ? u.accountId : '';
    if (!id || contributorMap.has(id)) continue;
    contributorMap.set(id, {
      accountId: id,
      displayName: String(u.displayName ?? u.publicName ?? 'Contributor'),
      isCreator: false,
    });
  }

  return {
    authorAccountId: creatorId || undefined,
    contributors: Array.from(contributorMap.values()),
  };
}

function mapConfluenceSpaces(results?: Array<Record<string, unknown>>): ConfluenceSpaceSummary[] {
  return (results ?? []).map((s) => ({
    id: String(s.id ?? ''),
    key: String(s.key ?? ''),
    name: String(s.name ?? ''),
  }));
}

export async function listConfluenceSpaces(): Promise<{
  available: boolean;
  spaces: ConfluenceSpaceSummary[];
}> {
  try {
    // Prefer global team spaces so personal spaces (~user) do not crowd out team spaces on large sites
    const globalRes = await api
      .asUser()
      .requestConfluence(route`/wiki/api/v2/spaces?limit=100&status=current&type=global`);
    if (!globalRes.ok) return { available: false, spaces: [] };
    const globalData = (await globalRes.json()) as { results?: Array<Record<string, unknown>> };
    const globalSpaces = mapConfluenceSpaces(globalData.results);
    if (globalSpaces.length > 0) {
      return { available: true, spaces: globalSpaces };
    }

    // Fall back to all current spaces when a sandbox site only has personal spaces
    const allRes = await api
      .asUser()
      .requestConfluence(route`/wiki/api/v2/spaces?limit=100&status=current`);
    if (!allRes.ok) return { available: true, spaces: [] };
    const allData = (await allRes.json()) as { results?: Array<Record<string, unknown>> };
    return { available: true, spaces: mapConfluenceSpaces(allData.results) };
  } catch {
    return { available: false, spaces: [] };
  }
}

export async function fetchConfluencePagesForUser(accountId: string): Promise<{
  available: boolean;
  pages: ConfluencePageSnapshot[];
  truncated?: boolean;
  accessDenied?: boolean;
}> {
  try {
    const safeId = escapeQueryLiteral(accountId);
    const cql = `type = page AND (creator = "${safeId}" OR contributor = "${safeId}") ORDER BY lastmodified DESC`;
    const res = await api
      .asUser()
      .requestConfluence(
        route`/wiki/rest/api/content/search?cql=${cql}&limit=${CONFLUENCE_PAGE_LIMIT}&expand=history,history.contributors.publishers.users,version,space`
      );
    if (!res.ok) return { available: false, pages: [], accessDenied: res.status === 401 || res.status === 403 };

    const data = (await res.json()) as {
      _links?: { base?: string; next?: string };
      results?: Array<Record<string, unknown>>;
    };
    const base = data._links?.base ?? '';

    const pages: ConfluencePageSnapshot[] = (data.results ?? []).map((p) => {
      const history = (p.history ?? {}) as Record<string, unknown>;
      const version = (p.version ?? {}) as Record<string, unknown>;
      const space = (p.space ?? {}) as Record<string, unknown>;
      const links = (p._links ?? {}) as Record<string, unknown>;
      const webui = String(links.webui ?? '');
      const { authorAccountId, contributors } = extractPageContributors(p);

      return {
        id: String(p.id ?? ''),
        title: String(p.title ?? 'Untitled Page'),
        spaceId: space.id ? String(space.id) : undefined,
        spaceKey: space.key ? String(space.key) : undefined,
        url: buildConfluenceUrl(base, webui),
        lastUpdated: String(version.when ?? history.createdDate ?? ''),
        authorAccountId,
        contributorAccountIds: contributors.map((c) => c.accountId),
      };
    });

    return { available: true, pages, truncated: Boolean(data._links?.next) };
  } catch {
    return { available: false, pages: [] };
  }
}

export async function publishConfluenceHandoffDossier(params: {
  spaceId: string;
  titleSuffix: string;
  studioUrl?: string;
  recoverExisting?: boolean;
}): Promise<{ id: string; title: string; url: string } | undefined> {
  const title = `Baton Handoff Dossier — ${params.titleSuffix}`;
  // A Confluence space can have a broader audience than any source issue or comment.
  const body = [
    '<p>Review assignments, risk scores, and handoff notes in Baton using your Jira access.</p>',
    params.studioUrl
      ? `<p><a href="${escapeHtml(params.studioUrl)}">Open Baton Handoff Studio</a></p>`
      : '<p>In Jira, open Apps → Baton Handoff Studio.</p>',
  ].join('');
  try {
    if (params.recoverExisting) {
      const existing = await findCurrentPageByTitle(params.spaceId, title);
      if (existing) return existing;
    }
    return await createContinuityPage(params.spaceId, title, body);
  } catch {
    return undefined;
  }
}

export async function listConfluencePagesBySpaceKey(
  spaceKey?: string
): Promise<Array<{ id: string; title: string; url: string; spaceKey?: string }>> {
  try {
    const safeSpace = spaceKey ? assertSafeKey(spaceKey, 'Confluence space key') : undefined;
    const cql = safeSpace
      ? `type = page AND space = "${escapeQueryLiteral(safeSpace)}" ORDER BY lastmodified DESC`
      : `type = page ORDER BY lastmodified DESC`;
    const res = await api
      .asUser()
      .requestConfluence(route`/wiki/rest/api/content/search?cql=${cql}&limit=25&expand=space`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      _links?: { base?: string };
      results?: Array<Record<string, unknown>>;
    };
    const base = data._links?.base ?? '';
    return (data.results ?? []).map((p) => {
      const space = (p.space ?? {}) as Record<string, unknown>;
      const links = (p._links ?? {}) as Record<string, unknown>;
      const webui = String(links.webui ?? '');
      return {
        id: String(p.id ?? ''),
        title: String(p.title ?? 'Untitled Page'),
        url: buildConfluenceUrl(base, webui),
        spaceKey: space.key ? String(space.key) : undefined,
      };
    });
  } catch {
    return [];
  }
}

export async function createConfluenceRunbookStub(params: {
  spaceId: string;
  studioUrl?: string;
  titleSuffix?: string;
}): Promise<{ id: string; title: string; url: string }> {
  const title = `Baton Continuity Runbook — ${params.titleSuffix ?? new Date().toISOString()}`;
  const body = [
    '<p>Use your Jira access to review the source work in Baton before adding content to this space.</p>',
    params.studioUrl
      ? `<p><a href="${escapeHtml(params.studioUrl)}">Open Baton Handoff Studio</a></p>`
      : '',
    '<h2>Operational checklist</h2>',
    '<ul><li>Confirm stakeholders and escalation contacts.</li>',
    '<li>Document rollback, failover, and approval steps appropriate for this audience.</li>',
    '<li>Verify the backup owner can access the source tools.</li></ul>',
  ].join('');
  try {
    return await createContinuityPage(params.spaceId, title, body);
  } catch (error) {
    if (!params.titleSuffix) throw error;
    const existing = await findCurrentPageByTitle(params.spaceId, title).catch(() => undefined);
    if (existing) return existing;
    throw error;
  }
}

async function findCurrentPageByTitle(spaceId: string, title: string) {
  const res = await api.asUser().requestConfluence(
    route`/wiki/api/v2/spaces/${spaceId}/pages?title=${title}&status=current&limit=1`
  );
  if (!res.ok) throw new Error(`Confluence page lookup failed (${res.status}).`);
  const data = await res.json() as {
    results?: Array<{ id: string; title: string; _links?: { webui?: string } }>;
    _links?: { base?: string };
  };
  const existing = data.results?.find((page) => page.title === title);
  return existing && {
    id: existing.id,
    title,
    url: buildConfluenceUrl(data._links?.base, existing._links?.webui) || `/wiki/pages/${existing.id}`,
  };
}

async function createContinuityPage(
  spaceId: string,
  title: string,
  storageBody: string
): Promise<{ id: string; title: string; url: string }> {
  const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: { representation: 'storage', value: storageBody },
    }),
  });

  if (!res.ok) {
    throw new Error(`Confluence page creation failed (${res.status}). Check the space permissions.`);
  }

  const created = (await res.json()) as {
    id: string;
    title?: string;
    _links?: { base?: string; webui?: string };
  };
  return {
    id: String(created.id),
    title: created.title ?? title,
    url: buildConfluenceUrl(created._links?.base, created._links?.webui) || `/wiki/pages/${created.id}`,
  };
}

/**
 * Fetches contributor & freshness metadata for a single Confluence page by ID
 * using CQL (`search:confluence`, requiring zero additional manifest scopes).
 */
export async function fetchConfluencePageDetailsById(pageId: string): Promise<{
  pageId: string;
  title: string;
  spaceKey?: string;
  url: string;
  lastUpdated: string;
  contributors: ConfluencePageContributor[];
} | null> {
  const safeId = assertSafeKey(pageId, 'Confluence page ID');
  const cql = `id = ${safeId}`;
  const res = await api
    .asUser()
    .requestConfluence(
      route`/wiki/rest/api/content/search?cql=${cql}&limit=1&expand=history,history.contributors.publishers.users,version,space`
    );

  if (!res.ok) return null;

  const data = (await res.json()) as {
    _links?: { base?: string };
    results?: Array<Record<string, unknown>>;
  };
  const page = data.results?.[0];
  if (!page) return null;

  const base = data._links?.base ?? '';
  const history = (page.history ?? {}) as Record<string, unknown>;
  const version = (page.version ?? {}) as Record<string, unknown>;
  const space = (page.space ?? {}) as Record<string, unknown>;
  const links = (page._links ?? {}) as Record<string, unknown>;
  const { contributors } = extractPageContributors(page);

  return {
    pageId: String(page.id ?? safeId),
    title: String(page.title ?? 'Untitled Page'),
    spaceKey: space.key ? String(space.key) : undefined,
    url: buildConfluenceUrl(base, String(links.webui ?? '')),
    lastUpdated: String(version.when ?? history.createdDate ?? ''),
    contributors,
  };
}
