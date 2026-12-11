import api, { route } from '@forge/api';
import { assertSafeKey, buildConfluenceUrl, escapeQueryLiteral } from './queryUtils';
import {
  ConfluencePageContributor,
  ConfluencePageSnapshot,
  ConfluenceSpaceSummary,
  ExecutedTicketResult,
  HandoffPreview,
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

  const creatorId = typeof createdBy.accountId === 'string' ? createdBy.accountId : '';
  const contributorMap = new Map<string, ConfluencePageContributor>();

  if (creatorId) {
    contributorMap.set(creatorId, {
      accountId: creatorId,
      displayName: String(createdBy.displayName ?? createdBy.publicName ?? 'Page Author'),
      isCreator: true,
    });
  }

  for (const u of pubUsers) {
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
}> {
  try {
    const safeId = escapeQueryLiteral(accountId);
    const cql = `type = page AND (creator = "${safeId}" OR contributor = "${safeId}") ORDER BY lastmodified DESC`;
    const res = await api
      .asUser()
      .requestConfluence(
        route`/wiki/rest/api/content/search?cql=${cql}&limit=50&expand=history,history.contributors.publishers.users,version,space`
      );
    if (!res.ok) return { available: false, pages: [] };

    const data = (await res.json()) as {
      _links?: { base?: string };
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

    return { available: true, pages };
  } catch {
    return { available: false, pages: [] };
  }
}

export async function publishConfluenceHandoffDossier(params: {
  spaceId: string;
  preview: HandoffPreview;
  executedTickets: ExecutedTicketResult[];
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
}): Promise<{ id: string; title: string; url: string } | undefined> {
  const { spaceId, preview, executedTickets, handoffNotes, leaveStartDate, returnDate } = params;
  const nowIso = new Date().toISOString();
  const dateTag = nowIso.slice(0, 10);
  const timeTag = `${nowIso.slice(11, 16).replace(':', '')}-${String(Date.now()).slice(-3)}`;
  const title = `Baton Handoff Dossier — ${preview.outgoingUser.displayName} (${dateTag} ${timeTag})`;

  const rowsHtml = executedTickets
    .map(
      (t) =>
        `<tr>` +
        `<td><strong>${escapeHtml(t.issueKey)}</strong></td>` +
        `<td>${escapeHtml(t.summary)}</td>` +
        `<td>${escapeHtml(t.riskLevel)} (${t.riskScore}/100)</td>` +
        `<td>${escapeHtml(t.newAssigneeDisplayName)}</td>` +
        `<td>${
          t.reassigned && t.commentPosted
            ? 'Reassigned &amp; Brief Posted'
            : t.reassigned
              ? 'Reassigned (Brief comment failed)'
              : escapeHtml(t.error ?? 'Skipped')
        }</td>` +
        `</tr>`
    )
    .join('');

  const gapsHtml =
    preview.gaps.length > 0
      ? `<ul>${preview.gaps
          .map(
            (g) =>
              `<li><strong>[${escapeHtml(g.severity)}] ${escapeHtml(g.title)}:</strong> ${escapeHtml(g.reason)}</li>`
          )
          .join('')}</ul>`
      : `<p>No tribal knowledge gaps or solo-maintained Confluence pages detected.</p>`;

  const notesHtml = handoffNotes?.trim()
    ? `<h2>Manager &amp; Handoff Notes</h2><p>${escapeHtml(handoffNotes.trim())}</p>`
    : '';

  const startStr = leaveStartDate?.trim();
  const returnStr = returnDate?.trim();
  let leaveWindowHtml = '';
  if (startStr && returnStr) {
    leaveWindowHtml = `<li><strong>Leave / Coverage Window:</strong> ${escapeHtml(startStr)} to ${escapeHtml(returnStr)}</li>`;
  } else if (startStr) {
    leaveWindowHtml = `<li><strong>Leave Start Date:</strong> ${escapeHtml(startStr)}</li>`;
  } else if (returnStr) {
    leaveWindowHtml = `<li><strong>Expected Return Date:</strong> ${escapeHtml(returnStr)}</li>`;
  }

  const storageBody = [
    `<p><strong>Generated by Baton — Work Handoff &amp; Continuity</strong> on ${escapeHtml(dateTag)}</p>`,
    `<h2>Executive Summary</h2>`,
    `<ul>`,
    `<li><strong>Outgoing Owner:</strong> ${escapeHtml(preview.outgoingUser.displayName)}</li>`,
    leaveWindowHtml,
    `<li><strong>Total Open Commitments:</strong> ${preview.totalOpenTickets}</li>`,
    `<li><strong>Critical / High Risk Items:</strong> ${preview.criticalOrHighRiskCount}</li>`,
    `<li><strong>Tribal Knowledge Gaps:</strong> ${preview.tribalKnowledgeGapCount}</li>`,
    `<li><strong>Solo-Maintained Confluence Docs:</strong> ${preview.soloMaintainedDocCount}</li>`,
    `</ul>`,
    notesHtml,
    `<h2>Reassigned Commitments Matrix</h2>`,
    `<table><thead><tr><th>Issue</th><th>Summary</th><th>Risk Score</th><th>New Owner</th><th>Status</th></tr></thead><tbody>${rowsHtml}</tbody></table>`,
    `<h2>Tribal Knowledge Gaps &amp; Solo Docs Action Items</h2>`,
    gapsHtml,
  ].join('');

  try {
    const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spaceId,
        status: 'current',
        title,
        body: {
          representation: 'storage',
          value: storageBody,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(
        `Baton: Confluence dossier creation returned ${res.status}: ${errText.slice(0, 200)}`
      );
      return undefined;
    }

    const created = (await res.json()) as {
      id?: string;
      title?: string;
      _links?: { base?: string; webui?: string };
    };
    return {
      id: String(created.id ?? ''),
      title: String(created.title ?? title),
      url: buildConfluenceUrl(created._links?.base, created._links?.webui),
    };
  } catch (err) {
    console.warn('Baton: failed to publish Confluence dossier', err);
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
  issueKey: string;
  summary: string;
  priority: string;
  status: string;
  dueDate?: string;
  ownerName: string;
  blockers: string[];
  comments: Array<{ author: string; excerpt: string }>;
}): Promise<{ id: string; title: string; url: string }> {
  const dateStamp = `${new Date().toISOString().slice(0, 10)}-${String(Date.now()).slice(-4)}`;
  const cleanSummary = params.summary.replace(/^\[Baton Sample\]\s*/i, '').slice(0, 72);
  const title = `Runbook: ${params.issueKey} — ${cleanSummary} (${dateStamp})`;

  const blockersHtml =
    params.blockers.length > 0
      ? `<ul>${params.blockers.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>`
      : `<p>No active Jira blocker links detected.</p>`;

  const commentsHtml =
    params.comments.length > 0
      ? `<ul>${params.comments
          .slice(-5)
          .map((c) => `<li><strong>${escapeHtml(c.author)}:</strong> ${escapeHtml(c.excerpt)}</li>`)
          .join('')}</ul>`
      : `<p>No recent Jira comments captured yet — add tribal context below before handoff.</p>`;

  const storageBody = [
    `<p><strong>Auto-drafted by Baton — Knowledge Gap Remediation Workbench</strong></p>`,
    `<h2>Commitment Overview</h2>`,
    `<ul>`,
    `<li><strong>Jira Issue:</strong> ${escapeHtml(params.issueKey)} — ${escapeHtml(params.summary)}</li>`,
    `<li><strong>Primary Owner:</strong> ${escapeHtml(params.ownerName)}</li>`,
    `<li><strong>Status / Priority:</strong> ${escapeHtml(params.status)} · ${escapeHtml(params.priority)}</li>`,
    params.dueDate ? `<li><strong>Target Due Date:</strong> ${escapeHtml(params.dueDate)}</li>` : '',
    `</ul>`,
    `<h2>Dependencies &amp; Blockers</h2>`,
    blockersHtml,
    `<h2>Captured Discussion &amp; Tribal Context</h2>`,
    commentsHtml,
    `<h2>Operational Checklist (Complete Before Leave)</h2>`,
    `<ul>`,
    `<li>Confirm key stakeholders &amp; escalation contacts.</li>`,
    `<li>Document rollback / failover steps or approval gates.</li>`,
    `<li>Verify backup owner has access to required tools and permissions.</li>`,
    `</ul>`,
  ].join('');

  const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spaceId: params.spaceId,
      status: 'current',
      title,
      body: {
        representation: 'storage',
        value: storageBody,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Confluence runbook creation failed (${res.status}): ${errText.slice(0, 160)}`);
  }

  const created = (await res.json()) as {
    id?: string;
    title?: string;
    _links?: { base?: string; webui?: string };
  };
  return {
    id: String(created.id ?? ''),
    title: String(created.title ?? title),
    url: buildConfluenceUrl(created._links?.base, created._links?.webui),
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
