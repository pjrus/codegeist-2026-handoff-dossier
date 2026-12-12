import { setTimeout as delay } from 'node:timers/promises';
import { kvs } from '@forge/kvs';
import { graph } from '@forge/teamwork-graph';
import { markPlanTwgIngested, withHandoffLock } from '../historyStore';
import { mapWithConcurrency } from '../queryUtils';
import { ExecutedHandoffPlan } from '../types';
import { listTwgConnectionIds } from './connections';
import { buildHandoffPlanGraphObject } from './planDocument';
import { ensureSyncTask } from './schedule';
import { type TwgObjectState, twgObjectStateKey, queueTwgPlan } from './syncState';

const TWG_INGEST_BATCH_SIZE = 100;

export interface TwgIngestionResult {
  ingested: boolean;
  acceptedCount: number;
  rejectedCount: number;
  connectionCount: number;
  entityIds: string[];
  reason?: 'no_active_connection' | 'empty_input' | 'partial_failure' | 'error';
  errors: string[];
}

function extractAcceptedObjectId(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const rec = item as { id?: unknown; entityId?: Record<string, unknown> };
  if (typeof rec.id === 'string' && rec.id) return rec.id;
  const entityId = rec.entityId;
  if (entityId && typeof entityId === 'object') {
    const candidate = entityId.id ?? entityId.externalId ?? Object.values(entityId)[0];
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

/**
 * Ingests one or more ExecutedHandoffPlans into Atlassian Teamwork Graph via `@forge/teamwork-graph`.
 * Always inspects both `response.success` and `response.results?.rejected`, and degrades gracefully
 * when no `graph:connector` connection has been enabled yet on the tenant.
 */
export async function ingestHandoffPlansToTeamworkGraph(
  plans: ExecutedHandoffPlan[],
  options?: { connectionIds?: string[]; siteBaseUrl?: string }
): Promise<TwgIngestionResult> {
  if (plans.length === 0) {
    return {
      ingested: false,
      acceptedCount: 0,
      rejectedCount: 0,
      connectionCount: 0,
      entityIds: [],
      reason: 'empty_input',
      errors: [],
    };
  }

  const connectionIds = options?.connectionIds ?? (await listTwgConnectionIds());
  if (connectionIds.length === 0) {
    return {
      ingested: false,
      acceptedCount: 0,
      rejectedCount: 0,
      connectionCount: 0,
      entityIds: [],
      reason: 'no_active_connection',
      errors: [],
    };
  }

  const objects = plans
    .filter((plan) => !plan.pendingExecution && plan.reassignedCount > 0)
    .map(plan => ({ object: buildHandoffPlanGraphObject(plan, options?.siteBaseUrl), revision: plan.twgRevision ?? 0 }));
  let acceptedCount = 0;
  let rejectedCount = 0;
  let awaitingRetry = false;
  const errors: string[] = [];
  const entityIds: string[] = [];

  for (const connectionId of connectionIds) {
    if (!options?.connectionIds) await ensureSyncTask(connectionId).catch(() => undefined);
    const candidates = await mapWithConcurrency(objects, 6, async ({ object, revision }) => ({
      object, revision,
      state: await kvs.get<TwgObjectState>(twgObjectStateKey(connectionId, object.id)),
    }));
    awaitingRetry ||= candidates.some(({ object, state }) =>
      state?.version === object.updateSequenceNumber && (state.retryAt ?? 0) > Date.now());
    const due = candidates.filter(({ object, state }) =>
      !state || state.version < object.updateSequenceNumber ||
      (state.version === object.updateSequenceNumber && state.retryAt !== undefined && state.retryAt <= Date.now())
    );

    for (let i = 0; i < due.length; i += TWG_INGEST_BATCH_SIZE) {
      const batch = due.slice(i, i + TWG_INGEST_BATCH_SIZE);
      const acceptedIds = new Set<string>();
      try {
        const result = await graph.setObjects({ connectionId, objects: batch.map(({ object }) => object) });
        for (const item of result.results?.accepted ?? []) {
          const id = extractAcceptedObjectId(item);
          if (id) acceptedIds.add(id);
        }
        const rejected = result.results?.rejected ?? [];
        if (!result.success || rejected.length > 0 || acceptedIds.size !== batch.length) {
          console.warn('Baton: Teamwork Graph upload incomplete', {
            sentCount: batch.length,
            acceptedCount: acceptedIds.size,
            rejectedCount: rejected.length,
          });
          errors.push('Teamwork Graph did not accept every object in the batch.');
        }
      } catch {
        errors.push('Teamwork Graph upload failed. The connector will retry.');
      }

      const receiptErrors = await mapWithConcurrency(batch, 6, async ({ object, revision }) => {
        const key = twgObjectStateKey(connectionId, object.id);
        const version = object.updateSequenceNumber;
        // A scheduled sync and a Studio write can upload the same plan at once.
        // Guard the KVS comparison and write so a late response cannot undo a newer receipt.
        try {
          await withHandoffLock(key, async () => {
            const latest = await kvs.get<TwgObjectState>(key);
            if (latest && (latest.version > version || (latest.version === version && latest.retryAt === undefined))) return;
            if (acceptedIds.has(object.id)) {
              const entityId = `twg:${connectionId}:${object.id}`;
              await markPlanTwgIngested(object.id, entityId, revision, connectionId);
              await kvs.set(key, { version }, { ttl: { value: 90, unit: 'DAYS' } });
              acceptedCount += 1;
              entityIds.push(entityId);
              return;
            }
            // Keep the retry already recorded by another upload of this revision.
            if (latest?.version === version && latest.retryAt !== undefined && latest.retryAt > Date.now()) return;
            const attempts = latest?.version === version ? (latest.attempts ?? 0) + 1 : 1;
            const delay = Math.min(6 * 60 * 60_000, 60_000 * 2 ** Math.min(attempts, 9));
            const retryAt = Date.now() + delay;
            await queueTwgPlan(connectionId, object.id, retryAt, version);
            await kvs.set(key, { version, attempts, retryAt }, { ttl: { value: 90, unit: 'DAYS' } });
            rejectedCount += 1;
          });
        } catch (error) {
          return new Error('Could not record Teamwork Graph sync progress.', { cause: error });
        }
      });
      const failedReceipt = receiptErrors.find((error) => error !== undefined);
      if (failedReceipt) throw failedReceipt;
    }
  }

  const ingested = !awaitingRetry && acceptedCount > 0 && rejectedCount === 0 && errors.length === 0;
  return {
    ingested,
    acceptedCount,
    rejectedCount,
    connectionCount: connectionIds.length,
    entityIds,
    reason: awaitingRetry ? 'partial_failure' :
      ingested || (!errors.length && !rejectedCount) ? undefined : acceptedCount > 0 ? 'partial_failure' : 'error',
    errors,
  };
}
