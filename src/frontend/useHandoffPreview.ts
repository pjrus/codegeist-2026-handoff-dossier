import { Dispatch, SetStateAction, useCallback, useMemo, useRef, useState } from 'react';
import { invoke } from './invoke';
import {
  autoBalanceAssignments,
  computeProjectedWorkloads,
  selectDefaultReplacement,
} from '../engine/scoring';
import { normalizeProjectKey } from '../engine/queryUtils';
import {
  AnalyzedTicket,
  ExecutedHandoffPlan,
  HandoffPreview,
  TicketAssignmentSelection,
} from '../engine/types';
import { PreviewFilterMode } from './HandoffPreviewTab';

/**
 * Returns true when switching analysis to a different teammate or project so stale
 * manager notes and leave dates never leak into another employee's handoff.
 */
export function shouldClearHandoffMetadata(
  previousUserId: string | null,
  nextUserId: string,
  previousProject?: string,
  nextProject?: string
): boolean {
  return Boolean(previousUserId && nextUserId && (previousUserId !== nextUserId ||
    normalizeProjectKey(previousProject) !== normalizeProjectKey(nextProject)));
}

export function matchesAnalysisScope(
  preview: Pick<HandoffPreview, 'outgoingUser' | 'projectKey'> | null,
  selectedUserId: string,
  selectedProjectKey: string
): boolean {
  return preview?.outgoingUser.accountId === selectedUserId &&
    normalizeProjectKey(preview?.projectKey) === normalizeProjectKey(selectedProjectKey);
}

/**
 * Builds the assignment selection payload sent to `executeHandoff`.
 */
export function buildBatchHandoffAssignments(
  selectedTickets: AnalyzedTicket[],
  assignments: Record<string, string>
): TicketAssignmentSelection[] {
  return selectedTickets.map((t) => ({
    issueKey: t.issue.key,
    expectedAssigneeAccountId: t.issue.assignee?.accountId ?? null,
    newAssigneeAccountId: assignments[t.issue.key],
  }));
}

interface UseHandoffPreviewOptions {
  selectedUserId: string;
  selectedProjectKey: string;
  selectedSpaceId: string;
  refreshHistory: () => Promise<void>;
  setHistory: Dispatch<SetStateAction<ExecutedHandoffPlan[]>>;
  setErrorMessage: (message: string | null) => void;
}

export function useHandoffPreview({
  selectedUserId,
  selectedProjectKey,
  selectedSpaceId,
  refreshHistory,
  setHistory,
  setErrorMessage,
}: UseHandoffPreviewOptions) {
  const [handoffNotes, setHandoffNotes] = useState<string>('');
  const [leaveStartDate, setLeaveStartDate] = useState<string>('');
  const [returnDate, setReturnDate] = useState<string>('');

  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisReady, setAnalysisReady] = useState(false);
  const canApply = analysisReady && !analyzing && matchesAnalysisScope(preview, selectedUserId, selectedProjectKey);

  const [filterMode, setFilterMode] = useState<PreviewFilterMode>('all');
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [excludedAccountIds, setExcludedAccountIds] = useState<string[]>([]);
  const [autoBalanceMessage, setAutoBalanceMessage] = useState<string | null>(null);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutedHandoffPlan | null>(null);

  const analysisRequestIdRef = useRef(0);
  const lastAnalysis = useRef<{ user: string; project?: string } | null>(null);

  const clearHandoffMetadata = useCallback(() => {
    setHandoffNotes('');
    setLeaveStartDate('');
    setReturnDate('');
    setExcludedAccountIds([]);
  }, []);

  const runAnalysis = useCallback(
    async (
      accountIdOverride?: string,
      projectKeyOverride?: string,
      preserveExecutionBanner = false,
      reconcileIssues?: number[]
    ) => {
      const targetUser = accountIdOverride ?? selectedUserId;
      const targetProject = projectKeyOverride ?? selectedProjectKey;
      if (!targetUser) return;

      if (shouldClearHandoffMetadata(lastAnalysis.current?.user ?? null, targetUser,
        lastAnalysis.current?.project, targetProject)) {
        clearHandoffMetadata();
      }

      const reqId = ++analysisRequestIdRef.current;
      setAnalyzing(true);
      setAnalysisReady(false);
      setErrorMessage(null);
      if (!preserveExecutionBanner) {
        setExecutionResult(null);
      }
      try {
        const result = await invoke<HandoffPreview>('analyzeHandoff', {
          accountId: targetUser,
          projectKey: targetProject || undefined,
          reconcileIssues,
        });
        if (reqId !== analysisRequestIdRef.current) return;
        lastAnalysis.current = { user: result.outgoingUser.accountId, project: result.projectKey };
        setPreview(result);
        setAnalysisReady(true);

        const initialAssignments: Record<string, string> = {};
        const initialSelected: Record<string, boolean> = {};
        for (const ticket of result.tickets) {
          initialSelected[ticket.issue.key] = true;
          if (ticket.defaultReplacementAccountId) {
            initialAssignments[ticket.issue.key] = ticket.defaultReplacementAccountId;
          }
        }
        setAssignments(initialAssignments);
        setSelectedKeys(initialSelected);
        if (!preserveExecutionBanner) {
          setExcludedAccountIds([]);
        }
        setAutoBalanceMessage(null);
        setFilterMode('all');
      } catch (err) {
        if (reqId !== analysisRequestIdRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze handoff context.');
      } finally {
        if (reqId === analysisRequestIdRef.current) {
          setAnalyzing(false);
        }
      }
    },
    [selectedUserId, selectedProjectKey, setErrorMessage, clearHandoffMetadata]
  );

  const activeLeaveAccountIdSet = useMemo(
    () => new Set((preview?.activeLeaveTeammates ?? []).map((t) => t.accountId)),
    [preview]
  );

  const unavailableAccountIdSet = useMemo(
    () => new Set([...activeLeaveAccountIdSet, ...excludedAccountIds]),
    [activeLeaveAccountIdSet, excludedAccountIds]
  );

  const selectedTickets = useMemo(() => {
    if (!preview) return [];
    return preview.tickets.filter(
      (t) => selectedKeys[t.issue.key] && Boolean(assignments[t.issue.key])
    );
  }, [preview, selectedKeys, assignments]);

  const selectedKeyList = useMemo(
    () =>
      preview
        ? preview.tickets.filter((t) => selectedKeys[t.issue.key]).map((t) => t.issue.key)
        : [],
    [preview, selectedKeys]
  );

  const unavailableAssignedCount = useMemo(
    () =>
      selectedTickets.filter((t) => unavailableAccountIdSet.has(assignments[t.issue.key])).length,
    [selectedTickets, unavailableAccountIdSet, assignments]
  );

  const unassignedSelectedCount = useMemo(() => {
    if (!preview) return 0;
    return preview.tickets.filter(
      (t) => selectedKeys[t.issue.key] && !assignments[t.issue.key]
    ).length;
  }, [preview, selectedKeys, assignments]);

  const handleChangeExcludedTeammates = useCallback(
    (nextExcluded: string[]) => {
      const uniqueNext = Array.from(new Set(nextExcluded.filter(Boolean)));
      setExcludedAccountIds(uniqueNext);
      setAutoBalanceMessage(null);
      if (!preview) return;

      const excludedSet = new Set(uniqueNext);
      const nextUnavailable = new Set([...activeLeaveAccountIdSet, ...uniqueNext]);

      setAssignments((prev) => {
        const next: Record<string, string> = { ...prev };
        for (const ticket of preview.tickets) {
          const current = prev[ticket.issue.key] ?? '';
          if (!current || excludedSet.has(current)) {
            next[ticket.issue.key] =
              selectDefaultReplacement(ticket.recommendedReplacements, nextUnavailable) ?? '';
          }
        }
        return next;
      });
    },
    [preview, activeLeaveAccountIdSet]
  );

  const projectedWorkloadByAccountId = useMemo(() => {
    if (!preview || preview.wipPartial) return {};
    return computeProjectedWorkloads(
      preview.tickets,
      assignments,
      selectedKeyList,
      preview.availableTeammates,
      { wipByAccountId: preview.wipByAccountId, wipThreshold: preview.wipThreshold }
    );
  }, [preview, assignments, selectedKeyList]);

  const overloadedBackups = useMemo(
    () =>
      Object.values(projectedWorkloadByAccountId).filter(
        (entry) => entry.assignedCount > 0 && entry.isOverloaded
      ),
    [projectedWorkloadByAccountId]
  );

  const handleAutoBalanceWorkload = useCallback(() => {
    if (!preview || preview.wipPartial || selectedKeyList.length === 0) return;

    const balanced = autoBalanceAssignments(
      preview.tickets,
      selectedKeyList,
      preview.availableTeammates,
      preview.wipByAccountId,
      unavailableAccountIdSet
    );

    let reassignedDiffCount = 0;
    let skippedNoBackupCount = 0;
    const nextAssignments: Record<string, string> = { ...assignments };
    for (const issueKey of selectedKeyList) {
      const nextAssignee = balanced[issueKey] ?? '';
      if (!nextAssignee) {
        skippedNoBackupCount += 1;
      }
      if ((nextAssignments[issueKey] ?? '') !== nextAssignee) {
        reassignedDiffCount += 1;
      }
      nextAssignments[issueKey] = nextAssignee;
    }

    setAssignments(nextAssignments);
    const distinctOwners = new Set(Object.values(balanced).filter(Boolean));
    if (distinctOwners.size === 0) {
      setAutoBalanceMessage(
        'No available backup teammates remain after excluding teammates on leave or marked unavailable.'
      );
      return;
    }
    const skippedSuffix =
      skippedNoBackupCount > 0
        ? ` (${skippedNoBackupCount} ticket${skippedNoBackupCount === 1 ? '' : 's'} had no available backup)`
        : '';
    setAutoBalanceMessage(
      reassignedDiffCount > 0
        ? `Auto-balanced ${selectedKeyList.length - skippedNoBackupCount} selected ticket(s) across ${distinctOwners.size} available teammate(s) (${reassignedDiffCount} updated) to reduce peak WIP while preserving familiarity.${skippedSuffix}`
        : `Workload is already optimally balanced across ${distinctOwners.size} available teammate(s).${skippedSuffix}`
    );
  }, [preview, selectedKeyList, assignments, unavailableAccountIdSet]);

  const readinessRatio = useMemo(() => {
    if (!preview || preview.tickets.length === 0) return 0;
    return selectedTickets.length / preview.tickets.length;
  }, [preview, selectedTickets]);

  const filteredTickets = useMemo(() => {
    if (!preview) return [];
    if (filterMode === 'high_risk') {
      return preview.tickets.filter(
        (t) => t.riskLevel === 'Critical' || t.riskLevel === 'High'
      );
    }
    if (filterMode === 'tribal_gaps') {
      return preview.tickets.filter((t) => t.hasTribalKnowledgeGap);
    }
    return preview.tickets;
  }, [preview, filterMode]);

  const handleExecuteHandoff = useCallback(async () => {
    if (!preview || !canApply) return;
    setConfirmOpen(false);
    setExecuting(true);
    setErrorMessage(null);
    try {
      const chosen = buildBatchHandoffAssignments(
        selectedTickets,
        assignments
      );

      const plan = await invoke<ExecutedHandoffPlan>('executeHandoff', {
        outgoingAccountId: preview.outgoingUser.accountId,
        projectKey: preview.projectKey,
        spaceId: selectedSpaceId || undefined,
        handoffNotes: handoffNotes || undefined,
        leaveStartDate: leaveStartDate || undefined,
        returnDate: returnDate || undefined,
        assignments: chosen,
      });

      setExecutionResult(plan);
      setSelectedKeys({});
      if (plan.executionPending) {
        setAnalysisReady(false);
        setHistory((current) => [plan, ...current.filter((entry) => entry.id !== plan.id)]);
        return;
      }
      if (plan.reassignedCount > 0) {
        clearHandoffMetadata();
      }
      await Promise.all([
        refreshHistory(),
        runAnalysis(preview.outgoingUser.accountId, preview.projectKey ?? '', true),
      ]);
    } catch (err) {
      setAnalysisReady(false);
      setErrorMessage(err instanceof Error ? err.message : 'Failed to execute handoff.');
      await refreshHistory();
    } finally {
      setExecuting(false);
    }
  }, [
    preview,
    canApply,
    selectedTickets,
    assignments,
    selectedSpaceId,
    handoffNotes,
    leaveStartDate,
    returnDate,
    runAnalysis,
    clearHandoffMetadata,
    refreshHistory,
    setHistory,
    setErrorMessage,
  ]);

  const handleToggleTicket = useCallback((issueKey: string, checked: boolean) => {
    setSelectedKeys((prev) => ({ ...prev, [issueKey]: checked }));
  }, []);

  const handleChangeAssignment = useCallback((issueKey: string, accountId: string) => {
    setAssignments((prev) => ({ ...prev, [issueKey]: accountId }));
    setAutoBalanceMessage(null);
  }, []);

  return {
    preview,
    analyzing,
    canApply,
    filterMode,
    setFilterMode,
    filteredTickets,
    selectedTickets,
    selectedKeys,
    assignments,
    excludedAccountIds,
    unavailableAssignedCount,
    unassignedSelectedCount,
    projectedWorkloadByAccountId,
    overloadedBackups,
    readinessRatio,
    autoBalanceMessage,
    confirmOpen,
    setConfirmOpen,
    executing,
    executionResult,
    clearExecutionResult: (id: string) => setExecutionResult(current => current?.id === id ? null : current),
    handoffNotes,
    setHandoffNotes,
    leaveStartDate,
    setLeaveStartDate,
    returnDate,
    setReturnDate,
    runAnalysis,
    handleAutoBalanceWorkload,
    handleChangeExcludedTeammates,
    handleExecuteHandoff,
    handleToggleTicket,
    handleChangeAssignment,
  };
}
