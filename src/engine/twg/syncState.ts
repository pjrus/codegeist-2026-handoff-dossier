import { createHash } from 'node:crypto';
import { kvs } from '@forge/kvs';

export interface TwgObjectState {
  version: number;
  attempts?: number;
  retryAt?: number;
}

export interface TwgSyncTask {
  taskId: string;
  scheduled?: boolean;
  completedScanId?: string;
  backfilledSchema?: number;
  indexesRepaired?: boolean;
}

export function connectionSyncKey(connectionId: string) {
  const hash = createHash('sha256').update(connectionId).digest('hex');
  return `baton:twg:sync:${hash}`;
}

export function twgObjectStateKey(connectionId: string, planId: string) {
  return `${connectionSyncKey(connectionId)}:plan:${planId}`;
}

export interface QueuedTwgPlan {
  planId: string;
  dueAt: number;
  readRetries?: number;
}

export function twgQueuePrefix(connectionId: string) {
  return `${connectionSyncKey(connectionId)}:queue:`;
}

export function queueTwgPlan(connectionId: string, planId: string, dueAt: number, revision: string | number, readRetries = 0) {
  const key = `${twgQueuePrefix(connectionId)}${String(dueAt).padStart(13, '0')}:${planId}:${revision}`;
  return kvs.set(key, { planId, dueAt, readRetries }, { ttl: { value: 90, unit: 'DAYS' } });
}
