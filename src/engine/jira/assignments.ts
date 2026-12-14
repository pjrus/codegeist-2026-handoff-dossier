import api, { route } from '@forge/api';
import { assertSafeKey } from '../queryUtils';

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

// Jira returns changes oldest first. Inspect the last page and fail closed if
// the transition isn't visible, the page shifted, or another actor made it.
export async function verifyAssignmentChange(
  issueKey: string, from: string | null, to: string, executor: string, startedAt: string
): Promise<boolean> {
  const key = assertSafeKey(issueKey, 'Jira issue key');
  type Change = {
    created?: string;
    author?: { accountId?: string };
    items?: { fieldId?: string; field?: string; from?: string | null; to?: string }[];
  };
  async function readPage(startAt: number) {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${key}/changelog?startAt=${startAt}&maxResults=100`
    );
    if (!res.ok) throw new Error('Could not verify Jira assignment history.');
    return await res.json() as { total: number; values: Change[]; startAt: number };
  }
  const first = await readPage(0);
  if (!first.values.length) return false;
  const page = first.total > first.values.length ? await readPage(first.total - first.values.length) : first;
  if (page.startAt + page.values.length !== page.total) return false;
  for (const change of page.values.reverse()) {
    const item = change.items?.find(i => (i.fieldId ?? i.field) === 'assignee');
    if (!item) continue;
    const elapsed = Date.parse(change.created ?? '') - Date.parse(startedAt);
    return elapsed >= 0 && elapsed <= 60_000 && change.author?.accountId === executor &&
      item.from === from && item.to === to;
  }
  return false;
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
