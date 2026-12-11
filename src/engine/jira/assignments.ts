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
