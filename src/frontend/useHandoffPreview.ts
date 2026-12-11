import { Dispatch, SetStateAction, useCallback, useMemo, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import { autoBalanceAssignments, computeProjectedWorkloads } from '../engine/scoring';
import { ExecutedHandoffPlan, HandoffPreview } from '../engine/types';
import { PreviewFilterMode } from './HandoffPreviewTab';

interface UseHandoffPreviewOptions {
  selectedUserId: string;
  selectedProjectKey: string;
  selectedSpaceId: string;
  setHistory: Dispatch<SetStateAction<ExecutedHandoffPlan[]>>;
  setErrorMessage: (message: string | null) => void;
}

export function useHandoffPreview({
  selectedUserId,
  selectedProjectKey,
  selectedSpaceId,
  setHistory,
  setErrorMessage,
}: UseHandoffPreviewOptions) {
  const [handoffNotes, setHandoffNotes] = useState<string>('');
  const [leaveStartDate, setLeaveStartDate] = useState<string>('');
  const [returnDate, setReturnDate] = useState<string>('');

  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  const [filterMode, setFilterMode] = useState<PreviewFilterMode>('all');
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [autoBalanceMessage, setAutoBalanceMessage] = useState<string | null>(null);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutedHandoffPlan | null>(null);

  const analysisRequestIdRef = useRef(0);

  const runAnalysis = useCallback(
    async (
      accountIdOverride?: string,
      projectKeyOverride?: string,
      preserveExecutionBanner = false
    ) => {
      const targetUser = accountIdOverride ?? selectedUserId;
      const targetProject = projectKeyOverride ?? selectedProjectKey;
      if (!targetUser) return;

      const reqId = ++analysisRequestIdRef.current;
      setAnalyzing(true);
      setErrorMessage(null);
      if (!preserveExecutionBanner) {
        setExecutionResult(null);
      }
      try {
        const result = await invoke<HandoffPreview>('analyzeHandoff', {
          accountId: targetUser,
          projectKey: targetProject || undefined,
        });
        if (reqId !== analysisRequestIdRef.current) return;
        setPreview(result);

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
    [selectedUserId, selectedProjectKey, setErrorMessage]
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

  const projectedWorkloadByAccountId = useMemo(() => {
    if (!preview) return {};
    return computeProjectedWorkloads(
      preview.tickets,
      assignments,
      selectedKeyList,
      preview.availableTeammates,
      { wipByAccountId: preview.wipByAccountId }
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
    if (!preview || selectedKeyList.length === 0) return;

    const balanced = autoBalanceAssignments(
      preview.tickets,
      selectedKeyList,
      preview.availableTeammates,
      preview.wipByAccountId
    );

    let reassignedDiffCount = 0;
    const nextAssignments: Record<string, string> = { ...assignments };
    for (const [issueKey, accountId] of Object.entries(balanced)) {
      if (nextAssignments[issueKey] !== accountId) {
        reassignedDiffCount += 1;
      }
      nextAssignments[issueKey] = accountId;
    }

    setAssignments(nextAssignments);
    const distinctOwners = new Set(Object.values(balanced).filter(Boolean));
    setAutoBalanceMessage(
      reassignedDiffCount > 0
        ? `Auto-balanced ${selectedKeyList.length} selected ticket(s) across ${distinctOwners.size} teammate(s) (${reassignedDiffCount} updated) to reduce peak WIP while preserving familiarity.`
        : `Workload is already optimally balanced across ${distinctOwners.size} qualified teammate(s).`
    );
  }, [preview, selectedKeyList, assignments]);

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
    if (!preview) return;
    setConfirmOpen(false);
    setExecuting(true);
    setErrorMessage(null);
    try {
      const teammateNameById = new Map(
        preview.availableTeammates.map((u) => [u.accountId, u.displayName])
      );
      const chosen = selectedTickets.map((t) => ({
        issueKey: t.issue.key,
        newAssigneeAccountId: assignments[t.issue.key],
        newAssigneeDisplayName: teammateNameById.get(assignments[t.issue.key]),
      }));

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
      const [refreshedHistory] = await Promise.all([
        invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 }),
        runAnalysis(preview.outgoingUser.accountId, preview.projectKey ?? '', true),
      ]);
      setHistory(refreshedHistory);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to execute handoff.');
    } finally {
      setExecuting(false);
    }
  }, [
    preview,
    selectedTickets,
    assignments,
    selectedSpaceId,
    handoffNotes,
    leaveStartDate,
    returnDate,
    runAnalysis,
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
    filterMode,
    setFilterMode,
    filteredTickets,
    selectedTickets,
    selectedKeys,
    assignments,
    projectedWorkloadByAccountId,
    overloadedBackups,
    readinessRatio,
    autoBalanceMessage,
    confirmOpen,
    setConfirmOpen,
    executing,
    executionResult,
    handoffNotes,
    setHandoffNotes,
    leaveStartDate,
    setLeaveStartDate,
    returnDate,
    setReturnDate,
    runAnalysis,
    handleAutoBalanceWorkload,
    handleExecuteHandoff,
    handleToggleTicket,
    handleChangeAssignment,
  };
}
