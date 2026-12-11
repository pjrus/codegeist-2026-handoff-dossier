import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/bridge', () => ({ invoke: vi.fn() }));

import { ExecutedHandoffPlan } from '../src/engine/types';
import {
  buildActiveHandoffBannerEntries,
  getDaysUntilIsoDate,
} from '../src/frontend/useHistoryLifecycle';

function makePlan(overrides: Partial<ExecutedHandoffPlan> = {}): ExecutedHandoffPlan {
  return {
    id: 'plan-1',
    executedAt: '2026-12-01T10:00:00.000Z',
    executedByAccountId: 'acc-mgr',
    outgoingAccountId: 'acc-alex',
    outgoingDisplayName: 'Alex Rivera',
    projectKey: 'REL',
    totalTickets: 2,
    reassignedCount: 2,
    criticalOrHighRiskCount: 1,
    tribalKnowledgeGapCount: 0,
    twgIngested: false,
    tickets: [],
    ...overrides,
  };
}

describe('useHistoryLifecycle pure date and active-banner helpers', () => {
  const today = new Date(2026, 11, 10, 14, 30, 0); // 2026-12-10 local

  it('computes calendar day offsets accurately for overdue, today, future, and invalid ISO dates', () => {
    expect(getDaysUntilIsoDate('2026-12-08', today)).toBe(-2);
    expect(getDaysUntilIsoDate('2026-12-10', today)).toBe(0);
    expect(getDaysUntilIsoDate('2026-12-15', today)).toBe(5);
    expect(getDaysUntilIsoDate(undefined, today)).toBeNull();
    expect(getDaysUntilIsoDate('not-a-date', today)).toBeNull();
  });

  it('filters out rolled-back, reclaimed, and zero-reassigned plans and sorts returning-soon first', () => {
    const history: ExecutedHandoffPlan[] = [
      makePlan({ id: 'plan-rolled-back', rolledBackAt: '2026-12-02T00:00:00Z', returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-reclaimed', reclaimedAt: '2026-12-02T00:00:00Z', returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-zero', reassignedCount: 0, returnDate: '2026-12-11' }),
      makePlan({ id: 'plan-no-date-old', executedAt: '2026-12-02T00:00:00Z', returnDate: undefined }),
      makePlan({ id: 'plan-no-date-new', executedAt: '2026-12-09T00:00:00Z', returnDate: undefined }),
      makePlan({ id: 'plan-far', returnDate: '2026-12-25' }),
      makePlan({ id: 'plan-soon', returnDate: '2026-12-14' }),
      makePlan({ id: 'plan-overdue', returnDate: '2026-12-09' }),
    ];

    const entries = buildActiveHandoffBannerEntries(history, today);
    expect(entries.map((e) => e.plan.id)).toEqual([
      'plan-overdue',
      'plan-soon',
      'plan-far',
      'plan-no-date-new',
      'plan-no-date-old',
    ]);
    expect(entries[0].isReturningSoon).toBe(true);
    expect(entries[0].daysUntilReturn).toBe(-1);
    expect(entries[1].isReturningSoon).toBe(true);
    expect(entries[2].isReturningSoon).toBe(false);
    expect(entries[3].daysUntilReturn).toBeNull();
  });
});
