import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '../invoke';
import {
  AnalyzedTicket,
  ExecutedTicketResult,
  GapRemediationResult,
  JiraUser,
  RovoHandoffDraft,
} from '../../engine/types';
import { buildContinuityBriefText } from '../../engine/scoring';

interface TicketBriefResponse {
  analyzed: AnalyzedTicket;
  briefText: string;
}

interface UseIssueDetailOptions {
  issueKey: string;
  selectedSpaceId: string;
  users: JiraUser[];
  rovoDraft?: RovoHandoffDraft;
  onMutated: () => void;
}

export function useIssueDetail({ issueKey, selectedSpaceId, users, rovoDraft, onMutated }: UseIssueDetailOptions) {
  const [data, setData] = useState<TicketBriefResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedBackupId, setSelectedBackupId] = useState('');
  const [handoffNotes, setHandoffNotes] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [draftingRunbook, setDraftingRunbook] = useState(false);
  const [banner, setBanner] = useState<{
    appearance: 'success' | 'warning' | 'error';
    title: string;
    message: string;
    linkUrl?: string;
    linkLabel?: string;
  } | null>(null);
  const reqIdRef = useRef(0);
  const draftApplied = useRef(false);

  const loadDetail = async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await invoke<TicketBriefResponse>('getTicketBrief', { issueKey });
      if (reqId !== reqIdRef.current) return;
      setData(res);
      setSelectedBackupId(
        (!draftApplied.current && rovoDraft?.newAssigneeAccountId) || res.analyzed.defaultReplacementAccountId ||
          users.find((u) => u.accountId !== res.analyzed.issue.assignee?.accountId)?.accountId ||
          users[0]?.accountId ||
          ''
      );
      if (!draftApplied.current && rovoDraft) {
        draftApplied.current = true;
        setHandoffNotes(rovoDraft.handoffNotes ?? '');
      }
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setError(err instanceof Error ? err.message : `Unable to load continuity details for ${issueKey}.`);
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    setData(null);
    draftApplied.current = false;
    setSelectedBackupId('');
    setBanner(null);
    setHandoffNotes('');
    void loadDetail();
  }, [issueKey]);

  const handleDraftRunbook = async () => {
    if (!selectedSpaceId) {
      setBanner({
        appearance: 'error',
        title: 'Confluence Space Required',
        message: 'Select a Confluence Dossier Space in the Studio control bar first.',
      });
      return;
    }
    setDraftingRunbook(true);
    setBanner(null);
    try {
      const res = await invoke<GapRemediationResult>('draftAndLinkRunbook', {
        issueKey,
        spaceId: selectedSpaceId,
      });
      setBanner({
        appearance: 'success',
        title: 'Confluence Runbook Drafted & Linked',
        message: res.message,
        linkUrl: res.pageUrl,
        linkLabel: res.pageTitle ?? 'Open Confluence Runbook',
      });
      onMutated();
      await loadDetail();
    } catch (err) {
      setBanner({
        appearance: 'error',
        title: 'Runbook Draft Failed',
        message: err instanceof Error ? err.message : 'Could not draft Confluence runbook.',
      });
    } finally {
      setDraftingRunbook(false);
    }
  };

  const handleSingleHandoff = async () => {
    if (!selectedBackupId) return;
    setHandingOff(true);
    setBanner(null);
    try {
      const res = await invoke<ExecutedTicketResult>('executeSingleHandoff', {
        issueKey,
        newAssigneeAccountId: selectedBackupId,
        expectedAssigneeAccountId: data?.analyzed.issue.assignee?.accountId ?? null,
        handoffNotes: handoffNotes || undefined,
      });
      if (!res.reassigned) {
        setBanner({
          appearance: res.assignmentUnverified ? 'warning' : 'error',
          title: res.assignmentUnverified ? `Verify ${issueKey} in Jira` : `Ticket Handoff Failed for ${issueKey}`,
          message: res.error ?? 'Unable to reassign this Jira ticket.',
        });
      } else if (res.error || !res.commentPosted) {
        setBanner({
          appearance: 'warning',
          title: `${issueKey} Reassigned to ${res.newAssigneeDisplayName}, but Brief Comment Failed`,
          message:
            res.error ??
            'The Jira assignee was updated, but posting the continuity brief comment failed.',
          linkUrl: `/browse/${issueKey}`,
          linkLabel: `View ${issueKey} in Jira`,
        });
        setHandoffNotes('');
        onMutated();
        await loadDetail();
      } else {
        setBanner({
          appearance: 'success',
          title: `${issueKey} Handed Off to ${res.newAssigneeDisplayName}`,
          message: 'Reassigned in Jira and posted the structured Baton Continuity Brief comment.',
          linkUrl: `/browse/${issueKey}`,
          linkLabel: `View ${issueKey} in Jira`,
        });
        setHandoffNotes('');
        onMutated();
        await loadDetail();
      }
    } catch (err) {
      setBanner({
        appearance: 'error',
        title: 'Ticket Handoff Failed',
        message: err instanceof Error ? err.message : 'Unable to reassign this Jira ticket.',
      });
    } finally {
      setHandingOff(false);
    }
  };

  const liveBriefText = useMemo(() => {
    if (!data) return '';
    const outgoingUser = data.analyzed.issue.assignee ?? {
      accountId: '',
      displayName: 'Unassigned',
    };
    const incomingName =
      data.analyzed.recommendedReplacements.find((c) => c.accountId === selectedBackupId)
        ?.displayName ??
      users.find((u) => u.accountId === selectedBackupId)?.displayName ??
      data.analyzed.recommendedReplacements[0]?.displayName ??
      'Incoming Owner';
    return buildContinuityBriefText(data.analyzed, outgoingUser, incomingName, handoffNotes, { forJiraComment: true });
  }, [data, selectedBackupId, handoffNotes, users]);

  return {
    data, loading, error, selectedBackupId, setSelectedBackupId, handoffNotes, setHandoffNotes,
    handingOff, draftingRunbook, banner, handleDraftRunbook, handleSingleHandoff, liveBriefText,
  };
}
