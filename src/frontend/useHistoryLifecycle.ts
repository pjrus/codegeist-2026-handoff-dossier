import { isActiveHandoff, remainingRollbackKeys } from '../engine/scoring';
import { Dispatch, SetStateAction, useMemo, useState } from 'react';
import { invoke } from './invoke';
import {
  ExecutedHandoffPlan,
  ReclaimResult,
  RollbackResult,
  WelcomeBackDiff,
} from '../engine/types';
import { StatusBanner } from './HandoffHistoryTab';

export interface ActiveHandoffBannerEntry {
  plan: ExecutedHandoffPlan;
  daysUntilReturn: number | null;
  isReturningSoon: boolean;
}

interface UseHistoryLifecycleOptions {
  history: ExecutedHandoffPlan[];
  setHistory: Dispatch<SetStateAction<ExecutedHandoffPlan[]>>;
  setErrorMessage: (message: string | null) => void;
  onAfterPlanMutation?: (targetPlan: ExecutedHandoffPlan) => void;
}

export function getDaysUntilIsoDate(isoDate?: string, now: Date = new Date()): number | null {
  if (!isoDate) return null;
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const targetLocal = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const todayLocal = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((targetLocal - todayLocal) / (1000 * 60 * 60 * 24));
}

export function buildActiveHandoffBannerEntries(
  history: ExecutedHandoffPlan[],
  now: Date = new Date()
): ActiveHandoffBannerEntry[] {
  const active = history.filter(isActiveHandoff);
  const enriched = active.map((plan) => {
    const daysUntilReturn = getDaysUntilIsoDate(plan.returnDate, now);
    const isReturningSoon = daysUntilReturn !== null && daysUntilReturn <= 7;
    return { plan, daysUntilReturn, isReturningSoon };
  });
  enriched.sort((a, b) => {
    if (a.isReturningSoon !== b.isReturningSoon) return a.isReturningSoon ? -1 : 1;
    if (a.daysUntilReturn !== null && b.daysUntilReturn !== null) {
      return a.daysUntilReturn - b.daysUntilReturn;
    }
    if (a.daysUntilReturn !== null) return -1;
    if (b.daysUntilReturn !== null) return 1;
    return b.plan.executedAt.localeCompare(a.plan.executedAt);
  });
  return enriched;
}

export function useHistoryLifecycle({
  history,
  setHistory,
  setErrorMessage,
  onAfterPlanMutation,
}: UseHistoryLifecycleOptions) {
  const [welcomeBackLoading, setWelcomeBackLoading] = useState(false);
  const [welcomeBackDiff, setWelcomeBackDiff] = useState<WelcomeBackDiff | null>(null);
  const [reclaiming, setReclaiming] = useState(false);
  const [reclaimBanner, setReclaimBanner] = useState<StatusBanner | null>(null);
  const [rollbackTargetPlan, setRollbackTargetPlan] = useState<ExecutedHandoffPlan | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackBanner, setRollbackBanner] = useState<StatusBanner | null>(null);

  const welcomeBackPlan = useMemo(
    () =>
      welcomeBackDiff
        ? (history.find((plan) => plan.id === welcomeBackDiff.planId) ?? null)
        : null,
    [history, welcomeBackDiff]
  );

  const activeHandoffBannerPlans = useMemo<ActiveHandoffBannerEntry[]>(
    () => buildActiveHandoffBannerEntries(history),
    [history]
  );

  const returningSoonCount = useMemo(
    () => activeHandoffBannerPlans.filter((entry) => entry.isReturningSoon).length,
    [activeHandoffBannerPlans]
  );

  const handleOpenWelcomeBack = async (planId: string) => {
    setWelcomeBackLoading(true);
    setErrorMessage(null);
    setReclaimBanner(null);
    try {
      const diff = await invoke<WelcomeBackDiff>('getWelcomeBackDiff', { planId });
      setWelcomeBackDiff(diff);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to load Welcome Back diff for this plan.'
      );
    } finally {
      setWelcomeBackLoading(false);
    }
  };

  const handleReclaimOpenTickets = async () => {
    if (!welcomeBackDiff) return;
    const targetPlan = welcomeBackPlan;
    setReclaiming(true);
    setErrorMessage(null);
    try {
      const res = await invoke<ReclaimResult>('reclaimTickets', {
        planId: welcomeBackDiff.planId,
        issueKeys: welcomeBackDiff.tickets.filter((ticket) => ticket.canReclaim).map((ticket) => ticket.issueKey),
      });
      if (res.failedKeys.length > 0) {
        setReclaimBanner({
          appearance: 'warning',
          message: `Reclaimed ${res.reclaimedKeys.length} ticket(s) (${res.reclaimedKeys.join(', ') || 'none'}), but ${res.failedKeys.length} ticket(s) failed (${res.failedKeys.join(', ')}). Review the remaining tickets and retry.`,
        });
      } else {
        setReclaimBanner({
          appearance: 'success',
          message: welcomeBackDiff.canComplete
            ? 'Marked the handoff complete.'
            : `Reclaimed ${res.reclaimedKeys.length} open ticket(s) (${res.reclaimedKeys.join(', ') || 'none'}).`,
        });
      }
      setWelcomeBackDiff(null);
      const refreshedHistory = await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 });
      setHistory(refreshedHistory);
      if (targetPlan) {
        onAfterPlanMutation?.(targetPlan);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to reclaim tickets.');
    } finally {
      setReclaiming(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTargetPlan) return;
    const targetPlan = rollbackTargetPlan;
    setRollingBack(true);
    setErrorMessage(null);
    setRollbackBanner(null);
    try {
      const res = await invoke<RollbackResult>('rollbackHandoff', {
        planId: targetPlan.id,
        issueKeys: remainingRollbackKeys(targetPlan),
      });
      if (res.partial && !res.failedKeys.length) {
        setRollbackBanner({
          appearance: 'warning',
          message: `Restored ${res.revertedKeys.length} confirmed ticket(s). Other tickets remain on this plan.`,
        });
      } else if (res.failedKeys.length > 0) {
        setRollbackBanner({
          appearance: 'warning',
          message: `Restored the previous Jira assignee for ${res.revertedKeys.length} ticket(s) (${res.revertedKeys.join(', ') || 'none'}). Failed to restore ${res.failedKeys.length} (${res.failedKeys.map((f) => f.issueKey).join(', ')}).`,
        });
      } else {
        setRollbackBanner({
          appearance: 'success',
          message: `Restored the previous Jira assignee for ${res.revertedKeys.length} ticket(s) (${res.revertedKeys.join(', ') || 'none'}).`,
        });
      }
      setRollbackTargetPlan(null);
      const refreshedHistory = await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 });
      setHistory(refreshedHistory);
      onAfterPlanMutation?.(targetPlan);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to roll back handoff plan.');
    } finally {
      setRollingBack(false);
    }
  };

  return {
    welcomeBackLoading,
    welcomeBackDiff,
    welcomeBackPlan,
    reclaiming,
    reclaimBanner,
    rollbackTargetPlan,
    rollingBack,
    rollbackBanner,
    activeHandoffBannerPlans,
    returningSoonCount,
    handleOpenWelcomeBack,
    handleReclaimOpenTickets,
    handleConfirmRollback,
    closeWelcomeBack: () => setWelcomeBackDiff(null),
    setRollbackTargetPlan,
    closeRollback: () => setRollbackTargetPlan(null),
  };
}
