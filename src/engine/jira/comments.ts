import api, { route } from '@forge/api';
import { assertSafeKey } from '../queryUtils';
import { IssueCommentSummary } from '../types';
import { extractTextFromAdf, buildAdfComment } from './adf';

function readBatonPlanId(body: string): string | undefined {
  return body.startsWith('[Baton Work Handoff Brief]')
    ? body.match(/\[Baton plan ([a-zA-Z0-9-]+)\]$/)?.[1]
    : undefined;
}

export function mapJiraComment(comment: Record<string, unknown>): IssueCommentSummary {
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

export async function fetchLatestJiraComment(issueKey: string) {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=1`
  );
  if (!res.ok) throw new Error('Could not verify the latest Jira comment.');
  const page = await res.json() as { comments: Array<Record<string, unknown>> };
  return page.comments[0] ? mapJiraComment(page.comments[0]) : undefined;
}

export async function hasHandoffComment(
  issueKey: string,
  planId: string,
  since: string,
  executorAccountId: string,
  canContinue: () => boolean
): Promise<boolean> {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const sinceMs = Date.parse(since);
  let startAt = 0;
  while (true) {
    if (!canContinue()) throw new Error('Paused before verifying the previous Jira comment.');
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

export async function fetchJiraCommentsSince(issueKey: string, sinceMs: number, canContinue: () => boolean) {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  const comments: IssueCommentSummary[] = [];
  let startAt = 0;
  while (true) {
    if (!canContinue()) return { comments, partial: true };
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${key}/comment?orderBy=-created&startAt=${startAt}&maxResults=50`
    );
    if (!res.ok) throw new Error(`Could not read Jira comments for ${key} (${res.status}).`);
    const page = await res.json() as { total: number; comments: Array<Record<string, unknown>> };
    comments.push(...page.comments.map(mapJiraComment).filter((comment) => Date.parse(comment.created) > sinceMs));
    startAt += page.comments.length;
    const oldest = page.comments.at(-1);
    if (!oldest || startAt >= page.total || Date.parse(String(oldest.created)) <= sinceMs) return { comments, partial: false };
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
