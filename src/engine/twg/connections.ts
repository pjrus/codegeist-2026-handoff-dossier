import { setTimeout as delay } from 'node:timers/promises';
import { kvs, WhereConditions } from '@forge/kvs';
import { withHandoffLock } from '../historyStore';

const TWG_CONNECTION_PREFIX = 'baton:twg:conn:';

const LEGACY_TWG_CONNECTIONS_KEY = 'baton:twg:connections:v1';

const TWG_CONNECTIONS_KEY = 'baton:twg:connections:v2';

function buildTwgConnectionKey(connectionId: string): string {
  const safeId = connectionId.trim().replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 128);
  return `${TWG_CONNECTION_PREFIX}${safeId}`;
}

export async function listTwgConnectionIds(requireStorage = false): Promise<string[]> {
  try {
    const connections = await kvs.get<string[]>(TWG_CONNECTIONS_KEY);
    if (connections) return connections;
  } catch (error) {
    if (requireStorage) throw error;
    console.warn('Baton: unable to read active Teamwork Graph connections');
    return [];
  }
  return readLegacyTwgConnectionIds(requireStorage);
}

async function readLegacyTwgConnectionIds(requireStorage: boolean): Promise<string[]> {
  const ids = new Set<string>();
  try {
    let cursor: string | undefined;
    do {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(TWG_CONNECTION_PREFIX))
        .limit(50);
      if (cursor) {
        query = query.cursor(cursor);
      }
      const res = await query.getMany();
      for (const entry of res.results ?? []) {
        const val = entry.value;
        if (typeof val === 'string' && val.trim().length > 0) {
          ids.add(val.trim());
        }
      }
      cursor = res.nextCursor || undefined;
    } while (cursor);
  } catch (err) {
    if (requireStorage) throw err;
    console.warn('Baton: unable to query per-connection TWG keys from KVS');
  }

  // Backwards-compatible read of legacy single-key connection array
  try {
    const legacy = (await kvs.get(LEGACY_TWG_CONNECTIONS_KEY)) as string[] | undefined;
    if (Array.isArray(legacy)) {
      for (const id of legacy) {
        if (typeof id === 'string' && id.trim().length > 0) {
          ids.add(id.trim());
        }
      }
    }
  } catch (err) {
    if (requireStorage) throw err;
    console.warn('Baton: unable to read legacy TWG connector connections from KVS');
  }

  return Array.from(ids);
}

export function registerTwgConnection(connectionId: string): Promise<string[]> {
  return updateTwgConnection(connectionId, true);
}

export async function unregisterTwgConnection(connectionId: string): Promise<string[]> {
  const connections = await updateTwgConnection(connectionId, false);
  if (connectionId.trim()) await kvs.delete(buildTwgConnectionKey(connectionId));
  return connections;
}

async function updateTwgConnection(connectionId: string, connected: boolean): Promise<string[]> {
  const id = connectionId.trim();
  if (!id) return listTwgConnectionIds();

  // A direct KVS read sees a registration as soon as it commits. The old,
  // eventually consistent prefix query is only needed when migrating existing installs.
  for (let attempt = 0; ; attempt++) {
    let acquired = false;
    try {
      return await withHandoffLock(TWG_CONNECTIONS_KEY, async () => {
        acquired = true;
        const current = await kvs.get<string[]>(TWG_CONNECTIONS_KEY);
        const connections = new Set(current ?? await readLegacyTwgConnectionIds(true));
        if (connected) connections.add(id);
        else connections.delete(id);
        const updated = [...connections];
        if (!current || updated.length !== current.length) await kvs.set(TWG_CONNECTIONS_KEY, updated);
        return updated;
      });
    } catch (error) {
      if (acquired || attempt === 3) throw error;
      await delay(100 * 2 ** attempt);
    }
  }
}
