import { useState } from 'react';
import { invoke } from '../invoke';
import {
  BulkDraftRunbooksResult,
  GapRemediationResult,
  TribalKnowledgeGap,
} from '../../engine/types';
import { RemediationBanner } from '../TribalGapsModals';
import type { Dispatch, SetStateAction } from 'react';

interface GapRemediationOptions {
  effectiveSpaceId: string;
  selectedKeysList: string[];
  outgoingDisplayName?: string;
  setSelectedTicketKeys: Dispatch<SetStateAction<Record<string, boolean>>>;
  setBanner: (banner: RemediationBanner | null) => void;
  onRemediated: () => void;
}

export function useGapRemediation({
  effectiveSpaceId, selectedKeysList, outgoingDisplayName, setSelectedTicketKeys, setBanner, onRemediated,
}: GapRemediationOptions) {
  const [busyRows, setBusyRows] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);

  const setRowBusy = (rowId: string, busy: boolean) => {
    setBusyRows((prev) => {
      if (busy) return { ...prev, [rowId]: true };
      const { [rowId]: _, ...rest } = prev;
      return rest;
    });
  };

  const handleDraftAndLink = async (gap: TribalKnowledgeGap) => {
    const issueKey = gap.issueKey ?? gap.id;
    if (!effectiveSpaceId) {
      setBanner({
        appearance: 'error',
        title: 'Confluence Space Required',
        message: 'Select a Confluence Dossier Space in the top control bar to auto-draft runbooks.',
      });
      return;
    }

    setRowBusy(gap.id, true);
    setBanner(null);
    try {
      const res = await invoke<GapRemediationResult>('draftAndLinkRunbook', {
        issueKey,
        spaceId: effectiveSpaceId,
      });
      setBanner({
        appearance: 'success',
        title: 'Confluence Runbook Drafted & Linked',
        message: res.message,
        linkUrl: res.pageUrl,
        linkLabel: res.pageTitle ?? 'Open Confluence Runbook',
      });
      setSelectedTicketKeys((prev) => ({ ...prev, [issueKey]: false }));
      onRemediated();
    } catch (err) {
      setBanner({
        appearance: 'error',
        title: 'Could Not Draft Runbook',
        message: err instanceof Error ? err.message : 'Runbook creation failed.',
      });
    } finally {
      setRowBusy(gap.id, false);
    }
  };

  const handleBulkDraft = async () => {
    if (selectedKeysList.length === 0) return;
    if (!effectiveSpaceId) {
      setBanner({
        appearance: 'error',
        title: 'Confluence Space Required',
        message: 'Select a Confluence Dossier Space in the top control bar first.',
      });
      return;
    }

    setBulkBusy(true);
    setBanner(null);
    try {
      const res = await invoke<BulkDraftRunbooksResult>('bulkDraftRunbooks', {
        issueKeys: selectedKeysList,
        spaceId: effectiveSpaceId,
      });
      setBanner({
        appearance:
          res.succeeded.length === 0
            ? 'error'
            : res.failed.length > 0 || res.skippedIssueKeys.length > 0
              ? 'warning'
              : 'success',
        title:
          res.succeeded.length === 0
            ? 'Bulk Runbook Remediation Failed'
            : res.failed.length > 0 || res.skippedIssueKeys.length > 0
              ? 'Bulk Runbook Remediation Partially Completed'
              : 'Bulk Runbook Remediation Complete',
        message: res.message,
      });
      setSelectedTicketKeys(Object.fromEntries([
        ...res.skippedIssueKeys,
        ...res.failed.map((entry) => entry.issueKey),
      ].map((issueKey) => [issueKey, true])));
      onRemediated();
    } catch (err) {
      setBanner({
        appearance: 'error',
        title: 'Bulk Draft Failed',
        message: err instanceof Error ? err.message : 'Could not draft selected runbooks.',
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const handleNudgeOwner = async (gap: TribalKnowledgeGap) => {
    const issueKey = gap.issueKey ?? gap.id;
    setRowBusy(gap.id, true);
    setBanner(null);
    try {
      const res = await invoke<GapRemediationResult>('nudgeOwnerForDoc', {
        issueKey,
        outgoingDisplayName,
      });
      setBanner({
        appearance: 'information',
        title: 'Documentation Request Posted',
        message: res.message,
        linkUrl: `/browse/${issueKey}`,
        linkLabel: `View comment on ${issueKey}`,
      });
    } catch (err) {
      setBanner({
        appearance: 'error',
        title: 'Could Not Post Comment',
        message: err instanceof Error ? err.message : 'Comment request failed.',
      });
    } finally {
      setRowBusy(gap.id, false);
    }
  };

  return { busyRows, bulkBusy, handleDraftAndLink, handleBulkDraft, handleNudgeOwner };
}
