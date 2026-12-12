import { createHash } from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';
import { graph, types as twgTypes } from '@forge/teamwork-graph';
import {
  getHandoffPlanById,
  hydratePlans,
  queryHandoffPlans,
  TWG_CHANGE_PREFIX,
} from '../historyStore';
import { mapWithConcurrency } from '../queryUtils';
import { ExecutedHandoffPlan } from '../types';
import {
  listTwgConnectionIds,
  unregisterTwgConnection,
  registerTwgConnection,
} from './connections';
import {
  queueTwgPlan,
  twgQueuePrefix,
  type QueuedTwgPlan,
  connectionSyncKey,
  type TwgSyncTask,
} from './syncState';
import { ingestHandoffPlansToTeamworkGraph } from './ingestion';
import { PLAN_GRAPH_SCHEMA } from './planDocument';
import { ensureSyncTask } from './schedule';

export interface TwgConnectionChangeRequest {
  action?: 'CREATED' | 'UPDATED' | 'DELETED' | string;
  connectionId?: string;
  configProperties?: Record<string, unknown>;
}

async function distributeGraphChanges(currentConnectionId: string) {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(TWG_CHANGE_PREFIX))
    .limit(50).getMany<string>();
  if (!page.results.length) return;
  const connections = new Set(await listTwgConnectionIds(true));
  connections.add(currentConnectionId);
  for (const connectionId of connections) {
    await mapWithConcurrency(page.results, 6, (entry) => {
      // Changes and due retries share a queue ordered by time. Giving new changes
      // priority zero lets a full page of fresh changes postpone retries indefinitely.
      const timestamp = Number(entry.key.slice(TWG_CHANGE_PREFIX.length).split(':', 1)[0]);
      const dueAt = Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : 0;
      return queueTwgPlan(connectionId, entry.value, dueAt, entry.key);
    });
  }
  await mapWithConcurrency(page.results, 6, (entry) => kvs.delete(entry.key));
}

async function syncQueuedPlans(connectionId: string) {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(twgQueuePrefix(connectionId)))
    .limit(50).getMany<QueuedTwgPlan>();
  const due = page.results.filter((entry) => entry.value.dueAt <= Date.now());
  const retries = new Map<string, number>();
  for (const { value } of due) {
    retries.set(value.planId, Math.max(retries.get(value.planId) ?? 0, value.readRetries ?? 0));
  }
  const ids = [...retries.keys()];
  const plans = await mapWithConcurrency(ids, 6, async (planId) => {
    const plan = await getHandoffPlanById(planId);
    if (plan) return plan;
    const attempts = retries.get(planId) ?? 0;
    if (attempts < 3) {
      const dueAt = Date.now() + 5 * 60_000 * 2 ** attempts;
      await queueTwgPlan(connectionId, planId, dueAt, 'read-retry', attempts + 1);
    } else {
      await kvs.set(`${connectionSyncKey(connectionId)}:missing:${planId}`, {
        planId, attempts, recordedAt: Date.now(),
      }, { ttl: { value: 30, unit: 'DAYS' } });
      console.warn('Baton: quarantined a missing Teamwork Graph plan after three retries');
    }
    return plan;
  });
  const result = await ingestHandoffPlansToTeamworkGraph(
    plans.filter((plan): plan is ExecutedHandoffPlan => Boolean(plan)),
    { connectionIds: [connectionId] }
  );
  await mapWithConcurrency(due, 6, (entry) => kvs.delete(entry.key));
  return plans.some((plan) => !plan) || result.errors.length > 0;
}

interface TwgTaskRequest {
  connectionId: string;
  taskId: string;
  scanId: string;
  taskExecutionId: string;
}

interface TwgBackfillPage {
  scanId: string;
  rootTaskId: string;
  cursor: string;
  completed?: boolean;
}

async function syncBackfillPage(request: TwgTaskRequest, rootTaskId: string, cursor?: string) {
  const { connectionId, scanId, taskId, taskExecutionId } = request;
  const page = await queryHandoffPlans({ limit: 50, cursor, requireStorage: true });
  const eligible = page.plans.filter((plan) => !plan.pendingExecution && plan.reassignedCount > 0);
  const plans = await hydratePlans(eligible, { includeRolledBack: true });
  const result = await ingestHandoffPlansToTeamworkGraph(plans, { connectionIds: [connectionId] });
  const key = connectionSyncKey(connectionId);
  if (page.nextCursor) {
    // Only resume a cursor inside the same connector scan.
    const hash = createHash('sha256').update(JSON.stringify([connectionId, scanId, page.nextCursor])).digest('hex');
    const childId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    await kvs.set(`${key}:backfill:${childId}`, { scanId, rootTaskId, cursor: page.nextCursor }, {
      keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'DAYS' },
    }).catch(async (error: unknown) => {
      if (!await kvs.get(`${key}:backfill:${childId}`)) throw error;
    });
    const child = await graph.scheduleChildTask({
      connectionId, scanId, taskExecutionId,
      task: { parentTaskId: taskId, taskId: childId, taskType: 'entity_ingestion_incremental' },
    });
    if (child.error) throw new Error('Could not schedule the next Teamwork Graph backfill page.');
  } else {
    const latest = await kvs.get<TwgSyncTask>(key);
    if (latest?.taskId === rootTaskId) await kvs.set(key, { ...latest, backfilledSchema: PLAN_GRAPH_SCHEMA });
  }
  return result.errors.length > 0;
}

async function reportTwgTaskStatus(request: twgTypes.TaskStatusUpdateRequest): Promise<{ success: boolean }> {
  try {
    const response = await graph.updateTaskStatus(request);
    if (!response.error) return { success: request.status === 'success' };
  } catch {
    // Report an unsuccessful invocation so a later delivery can retry the status update.
  }
  console.warn('Baton: Teamwork Graph did not record the sync task status');
  return { success: false };
}

export async function runTwgSyncTask(request: TwgTaskRequest): Promise<{ success: boolean }> {
  const { connectionId, taskId, scanId, taskExecutionId } = request;
  const key = connectionSyncKey(connectionId);
  const status = { connectionId, scanId, taskExecutionId, task: { taskId } };
  try {
    const task = await kvs.get<TwgSyncTask>(key);
    const childKey = `${key}:backfill:${taskId}`;
    const isRoot = task?.taskId === taskId;
    const child = isRoot ? undefined : await kvs.get<TwgBackfillPage>(childKey);
    if (!task || (!isRoot && (child?.rootTaskId !== task.taskId || child.scanId !== scanId))) {
      return reportTwgTaskStatus({ ...status, status: 'failure', failureReason: 'ENTITY_NOT_FOUND' });
    }
    let failed = false;
    if (isRoot) {
      const completionKey = `${key}:completed:${createHash('sha256').update(scanId).digest('hex')}`;
      if (task.completedScanId === scanId || await kvs.get<boolean>(completionKey)) {
        return reportTwgTaskStatus({ ...status, status: 'success' });
      }
      await distributeGraphChanges(connectionId);
      failed = await syncQueuedPlans(connectionId);
      if (task.backfilledSchema !== PLAN_GRAPH_SCHEMA) {
        failed = await syncBackfillPage(request, taskId) || failed;
      }
      if (!failed) await kvs.set(completionKey, true, { ttl: { value: 1, unit: 'DAYS' } });
    } else if (child && !child.completed) {
      failed = await syncBackfillPage(request, child.rootTaskId, child.cursor);
      if (!failed) await kvs.set(childKey, { ...child, completed: true }, { ttl: { value: 1, unit: 'DAYS' } });
    }
    if (failed) throw new Error('Teamwork Graph rejected an upload.');
  } catch {
    return reportTwgTaskStatus({ ...status, status: 'failure', failureReason: 'RETRYABLE_ERROR' });
  }
  return reportTwgTaskStatus({ ...status, status: 'success' });
}

export async function onTwgConnectionChangeHandler(
  request: TwgConnectionChangeRequest & { body?: TwgConnectionChangeRequest }
): Promise<{ success: boolean; message?: string }> {
  const payload = request?.body ?? request;
  const action = payload?.action?.toUpperCase();
  const connectionId = payload?.connectionId?.trim();
  if (!connectionId) return { success: false, message: 'Missing connectionId in connection change request.' };

  if (action === 'DELETED' || action === 'UNINSTALLED') {
    await unregisterTwgConnection(connectionId);
    const syncKey = connectionSyncKey(connectionId);
    await Promise.all([kvs.delete(syncKey), kvs.delete(`${syncKey}:scheduled`)]);
    // Disconnected connection IDs are never reused. Expiring markers need no bulk delete.
    return { success: true };
  }

  if (action !== 'CREATED' && action !== 'UPDATED') {
    return { success: false, message: 'Unsupported Teamwork Graph connection action.' };
  }

  await registerTwgConnection(connectionId);
  await ensureSyncTask(connectionId);
  return { success: true };
}
