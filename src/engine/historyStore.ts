import { kvs } from '@forge/kvs';
import { ExecutedHandoffPlan } from './types';

const HISTORY_KEY = 'baton:handoff-history:v1';
const MAX_STORED_PLANS = 50;

export async function listHandoffHistory(limit = 10): Promise<ExecutedHandoffPlan[]> {
  try {
    const stored = (await kvs.get(HISTORY_KEY)) as ExecutedHandoffPlan[] | undefined;
    if (!Array.isArray(stored)) return [];
    return stored.slice(0, Math.max(1, limit));
  } catch (err) {
    console.warn('Baton: unable to read handoff history from KVS', err);
    return [];
  }
}

export async function saveHandoffPlan(plan: ExecutedHandoffPlan): Promise<void> {
  const existing = await listHandoffHistory(MAX_STORED_PLANS);
  const updated = [plan, ...existing.filter((p) => p.id !== plan.id)].slice(0, MAX_STORED_PLANS);
  await kvs.set(HISTORY_KEY, updated);
}

export async function getHandoffPlanById(id: string): Promise<ExecutedHandoffPlan | undefined> {
  const existing = await listHandoffHistory(MAX_STORED_PLANS);
  return existing.find((p) => p.id === id);
}
