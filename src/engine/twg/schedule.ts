import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { graph } from '@forge/teamwork-graph';
import { connectionSyncKey, type TwgSyncTask } from './syncState';

export async function ensureSyncTask(connectionId: string) {
  const key = connectionSyncKey(connectionId);
  let task = await kvs.get<TwgSyncTask>(key);
  const scheduledKey = `${key}:scheduled`;
  if (task?.scheduled || await kvs.get<boolean>(scheduledKey)) return;
  if (!task) {
    const initial = { taskId: randomUUID() };
    try {
      await kvs.set(key, initial, { keyPolicy: 'FAIL_IF_EXISTS' });
      task = initial;
    } catch (error) {
      task = await kvs.get<TwgSyncTask>(key);
      if (!task) throw error;
    }
  }
  const result = await graph.scheduleOrUpdateTask({
    connectionId,
    scheduleInterval: { value: 5, timeUnit: 'minutes' },
    task: { taskId: task.taskId, taskType: 'entity_ingestion_incremental' },
  });
  if (result.error) throw new Error('Could not schedule Teamwork Graph sync.');
  // The first tick can record scan progress before scheduling returns.
  await kvs.set(scheduledKey, true, { ttl: { value: 90, unit: 'DAYS' } });
}
