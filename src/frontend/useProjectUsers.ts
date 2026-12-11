import { useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import { JiraUser } from '../engine/types';

/**
 * Loads assignable Jira users for a target project whenever `enabled` and `projectKey` are set,
 * guarding against stale responses, clearing invalid assignees on failure, and picking a default.
 */
export function useProjectUsers(
  enabled: boolean,
  projectKey: string,
  pickDefault: (users: JiraUser[]) => string,
  resetKey?: string
) {
  const [users, setUsers] = useState<JiraUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assigneeId, setAssigneeId] = useState('');
  const pickDefaultRef = useRef(pickDefault);
  pickDefaultRef.current = pickDefault;

  useEffect(() => {
    setAssigneeId('');
  }, [resetKey]);

  useEffect(() => {
    if (!enabled || !projectKey) {
      setUsers([]);
      setAssigneeId('');
      setLoading(false);
      setError(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        const fetched = await invoke<JiraUser[]>('listUsers', { projectKey });
        if (!active) return;
        setUsers(fetched);
        const fallbackId = pickDefaultRef.current(fetched);
        setAssigneeId((prev) =>
          fetched.some((u) => u.accountId === prev) ? prev : fallbackId
        );
      } catch (err) {
        if (!active) return;
        setUsers([]);
        setAssigneeId('');
        setError(
          err instanceof Error
            ? err.message
            : `Could not load assignable users for project ${projectKey}.`
        );
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [enabled, projectKey, resetKey]);

  return { users, loading, error, assigneeId, setAssigneeId };
}
