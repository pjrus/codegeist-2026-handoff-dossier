import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from './invoke';
import {
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  Pressable,
  ProgressBar,
  SectionMessage,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
} from '@forge/react';
import {
  BulkDraftRunbooksResult,
  ConfluenceSpaceSummary,
  GapRemediationResult,
  HandoffPreview,
  JiraProjectSummary,
  TribalKnowledgeGap,
} from '../engine/types';
import {
  cardRowStyle as cardStyle,
  flushPressableStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
  tabPanelContentStyle,
} from './styles';
import {
  AssignBackupReviewModal,
  LinkExistingDocModal,
  RemediationBanner,
} from './TribalGapsModals';

interface TribalGapsTabProps {
  preview: HandoffPreview | null;
  selectedSpaceId: string;
  confluenceSpaces: ConfluenceSpaceSummary[];
  projectKey: string;
  projects: JiraProjectSummary[];
  onRemediated: () => void;
  onSelectIssue: (issueKey: string) => void;
}

type GapFilter = 'all' | 'undocumented' | 'solo_docs' | 'high_severity';

export const TribalGapsTab: React.FC<TribalGapsTabProps> = ({
  preview,
  selectedSpaceId,
  confluenceSpaces,
  projectKey,
  projects,
  onRemediated,
  onSelectIssue,
}) => {
  const [filter, setFilter] = useState<GapFilter>('all');
  const [selectedTicketKeys, setSelectedTicketKeys] = useState<Record<string, boolean>>({});
  const [busyRows, setBusyRows] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [banner, setBanner] = useState<RemediationBanner | null>(null);

  const [linkModalGap, setLinkModalGap] = useState<TribalKnowledgeGap | null>(null);
  const [reviewModalGap, setReviewModalGap] = useState<TribalKnowledgeGap | null>(null);

  // Reset selections and stale remediation banner when switching outgoing user or project scope
  useEffect(() => {
    setSelectedTicketKeys({});
    setBanner(null);
  }, [preview?.outgoingUser.accountId, preview?.projectKey]);

  const selectedSpace = useMemo(
    () => confluenceSpaces.find((s) => s.id === selectedSpaceId) ?? confluenceSpaces[0],
    [confluenceSpaces, selectedSpaceId]
  );

  const effectiveSpaceId = selectedSpace?.id ?? '';
  const hasAnyProject = Boolean(projectKey || projects.length > 0);

  const gaps = preview?.gaps ?? [];
  const undocumentedGaps = useMemo(
    () => gaps.filter((g) => g.kind === 'undocumented_ticket'),
    [gaps]
  );
  const soloDocGaps = useMemo(
    () => gaps.filter((g) => g.kind === 'solo_maintained_doc'),
    [gaps]
  );

  const filteredGaps = useMemo(() => {
    if (filter === 'undocumented') return undocumentedGaps;
    if (filter === 'solo_docs') return soloDocGaps;
    if (filter === 'high_severity') return gaps.filter((g) => g.severity === 'High');
    return gaps;
  }, [filter, gaps, undocumentedGaps, soloDocGaps]);

  const selectedKeysList = useMemo(
    () =>
      undocumentedGaps
        .map((g) => g.issueKey ?? g.id)
        .filter((key) => Boolean(selectedTicketKeys[key])),
    [undocumentedGaps, selectedTicketKeys]
  );

  const totalOpenTickets = preview?.totalOpenTickets ?? 0;
  const documentedTicketCount = preview
    ? preview.tickets.filter((t) => t.linkedPages.length > 0).length
    : 0;
  const docCoveragePct =
    totalOpenTickets > 0 ? Math.round((documentedTicketCount / totalOpenTickets) * 100) : 100;

  if (!preview) {
    return (
      <Box xcss={tabPanelContentStyle}>
        <SectionMessage appearance="information" title="Run a Handoff Analysis First">
          <Text>
            Select an outgoing team member and click <Strong>Analyze Handoff</Strong> to inspect
            undocumented commitments and solo-maintained Confluence pages.
          </Text>
        </SectionMessage>
      </Box>
    );
  }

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
        outgoingDisplayName: preview.outgoingUser.displayName,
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

  const inferredReviewProject =
    projectKey || preview.tickets[0]?.issue.projectKey || projects[0]?.key || '';

  const tableHead = {
    cells: [
      { key: 'select', content: 'Sel', isSortable: false },
      { key: 'type', content: 'Gap Type & Severity', isSortable: false },
      { key: 'item', content: 'Commitment / Confluence Page & Signals', isSortable: false },
      { key: 'risk', content: 'Continuity Exposure', isSortable: false },
      { key: 'actions', content: 'Remediation Actions', isSortable: false },
    ],
  };

  const tableRows = filteredGaps.map((gap) => {
    const isTicket = gap.kind === 'undocumented_ticket';
    const issueKey = gap.issueKey ?? gap.id;
    const isRowBusy = Boolean(busyRows[gap.id]);

    return {
      key: `${gap.kind}-${gap.id}`,
      cells: [
        {
          key: `${gap.id}-sel`,
          content: isTicket ? (
            <Checkbox
              label=""
              isChecked={Boolean(selectedTicketKeys[issueKey])}
              onChange={(e) => {
                const checked = Boolean((e.target as HTMLInputElement).checked);
                setSelectedTicketKeys((prev) => ({ ...prev, [issueKey]: checked }));
              }}
            />
          ) : (
            <Text>—</Text>
          ),
        },
        {
          key: `${gap.id}-type`,
          content: (
            <Stack space="space.050">
              <Lozenge appearance={isTicket ? 'removed' : 'moved'} isBold>
                {isTicket ? 'Undocumented Ticket' : 'Solo Confluence Doc'}
              </Lozenge>
              <Lozenge appearance={gap.severity === 'High' ? 'removed' : 'default'}>
                {`${gap.severity} Severity`}
              </Lozenge>
            </Stack>
          ),
        },
        {
          key: `${gap.id}-item`,
          content: (
            <Stack space="space.050">
              {isTicket ? (
                <Pressable
                  xcss={flushPressableStyle}
                  onClick={() => onSelectIssue(issueKey)}
                >
                  <Inline space="space.100" alignBlock="center">
                    <Strong>{issueKey}</Strong>
                    <Text>{gap.title}</Text>
                  </Inline>
                </Pressable>
              ) : gap.url ? (
                <Link href={gap.url} openNewTab>
                  <Strong>{gap.title}</Strong>
                </Link>
              ) : (
                <Strong>{gap.title}</Strong>
              )}
              <TagGroup>
                {gap.priority ? <Tag text={`Priority: ${gap.priority}`} /> : null}
                {gap.dueDate ? <Tag text={`Due ${gap.dueDate}`} /> : null}
                {gap.blockerCount && gap.blockerCount > 0 ? (
                  <Tag text={`${gap.blockerCount} blocker${gap.blockerCount === 1 ? '' : 's'}`} />
                ) : null}
                {gap.commentCount && gap.commentCount > 0 ? (
                  <Tag text={`${gap.commentCount} comment${gap.commentCount === 1 ? '' : 's'}`} />
                ) : null}
                {gap.spaceKey ? <Tag text={`Space: ${gap.spaceKey}`} /> : null}
                {!isTicket ? <Tag text="Sole Editor (Bus Factor = 1)" /> : null}
              </TagGroup>
            </Stack>
          ),
        },
        {
          key: `${gap.id}-risk`,
          content:
            isTicket && typeof gap.riskScore === 'number' ? (
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <Strong>{`${gap.riskScore}/100`}</Strong>
                  <Lozenge
                    appearance={
                      gap.riskLevel === 'Critical' || gap.riskLevel === 'High'
                        ? 'removed'
                        : 'moved'
                    }
                  >
                    {gap.riskLevel ?? 'High'}
                  </Lozenge>
                </Inline>
                <ProgressBar
                  value={gap.riskScore / 100}
                  appearance={gap.riskScore >= 70 ? 'default' : 'success'}
                />
              </Stack>
            ) : (
              <Stack space="space.050">
                <Lozenge appearance="removed" isBold>
                  Bus Factor: 1
                </Lozenge>
                <Text>Needs co-editor</Text>
              </Stack>
            ),
        },
        {
          key: `${gap.id}-actions`,
          content: isTicket ? (
            <ButtonGroup>
              <Button
                appearance="primary"
                isDisabled={isRowBusy || bulkBusy || !effectiveSpaceId}
                onClick={() => handleDraftAndLink(gap)}
              >
                {isRowBusy ? 'Working...' : 'Draft & Link Runbook'}
              </Button>
              <Button
                appearance="default"
                isDisabled={isRowBusy || bulkBusy || !preview.confluenceAvailable}
                onClick={() => setLinkModalGap(gap)}
              >
                Link Existing
              </Button>
              <Button
                appearance="subtle"
                isDisabled={isRowBusy || bulkBusy}
                onClick={() => handleNudgeOwner(gap)}
              >
                Nudge Owner
              </Button>
            </ButtonGroup>
          ) : (
            <ButtonGroup>
              <Button
                appearance="primary"
                isDisabled={!hasAnyProject}
                onClick={() => setReviewModalGap(gap)}
              >
                Assign Backup Review
              </Button>
              {gap.url ? (
                <Link href={gap.url} openNewTab>
                  Open Page
                </Link>
              ) : null}
            </ButtonGroup>
          ),
        },
      ],
    };
  });

  return (
    <Box xcss={tabPanelContentStyle}>
      <Stack space="space.250">
        {/* Header */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.050">
            <Heading as="h2">Knowledge Gap Remediation Workbench</Heading>
            <Text>
              Close tribal knowledge gaps directly from each row — auto-draft &amp; link Confluence
              runbooks from Jira context, attach existing docs, or assign backup co-editors.
            </Text>
          </Stack>
          <Button
            appearance="primary"
            isDisabled={selectedKeysList.length === 0 || bulkBusy || !effectiveSpaceId}
            onClick={handleBulkDraft}
          >
            {bulkBusy
              ? 'Drafting Runbooks...'
              : `Draft & Link Selected (${selectedKeysList.length}${selectedKeysList.length > 10 ? ' · first 10' : ''})`}
          </Button>
        </Inline>

        {banner ? (
          <SectionMessage appearance={banner.appearance} title={banner.title}>
            <Stack space="space.050">
              <Text>{banner.message}</Text>
              {banner.linkUrl ? (
                <Link href={banner.linkUrl} openNewTab>
                  {banner.linkLabel ?? banner.linkUrl}
                </Link>
              ) : null}
            </Stack>
          </SectionMessage>
        ) : null}

        {/* Full-Width 4-Column KPI Row */}
        <Inline space="space.200" grow="fill">
          <Box
            xcss={
              docCoveragePct >= 75
                ? kpiSuccessStyle
                : docCoveragePct >= 40
                  ? kpiWarningStyle
                  : kpiDangerStyle
            }
          >
            <Stack space="space.050">
              <Text>Documentation Coverage</Text>
              <Heading as="h2">{`${docCoveragePct}%`}</Heading>
            </Stack>
          </Box>
          <Box xcss={gaps.length > 0 ? kpiDangerStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Open Knowledge Gaps</Text>
              <Heading as="h2">{String(gaps.length)}</Heading>
            </Stack>
          </Box>
          <Box xcss={undocumentedGaps.length > 0 ? kpiWarningStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Undocumented Tickets</Text>
              <Heading as="h2">{String(undocumentedGaps.length)}</Heading>
            </Stack>
          </Box>
          <Box xcss={soloDocGaps.length > 0 ? kpiWarningStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Solo-Maintained Docs</Text>
              <Heading as="h2">{String(soloDocGaps.length)}</Heading>
            </Stack>
          </Box>
        </Inline>

        {/* Live Documentation Coverage Bar */}
        <Box xcss={cardStyle}>
          <Stack space="space.100">
            <Inline spread="space-between" alignBlock="center">
              <Strong>Handoff Documentation Readiness</Strong>
              <Text>
                {`${documentedTicketCount} of ${totalOpenTickets} open tickets documented · ${soloDocGaps.length} solo-maintained page${soloDocGaps.length === 1 ? '' : 's'}`}
              </Text>
            </Inline>
            <ProgressBar
              value={docCoveragePct / 100}
              appearance={docCoveragePct >= 75 ? 'success' : 'default'}
            />
          </Stack>
        </Box>

        {/* Filter Pills */}
        <Inline spread="space-between" alignBlock="center">
          <ButtonGroup>
            <Button
              appearance={filter === 'all' ? 'primary' : 'subtle'}
              onClick={() => setFilter('all')}
            >
              {`All Gaps (${gaps.length})`}
            </Button>
            <Button
              appearance={filter === 'undocumented' ? 'primary' : 'subtle'}
              onClick={() => setFilter('undocumented')}
            >
              {`Undocumented Tickets (${undocumentedGaps.length})`}
            </Button>
            <Button
              appearance={filter === 'solo_docs' ? 'primary' : 'subtle'}
              onClick={() => setFilter('solo_docs')}
            >
              {`Solo Confluence Docs (${soloDocGaps.length})`}
            </Button>
            <Button
              appearance={filter === 'high_severity' ? 'primary' : 'subtle'}
              onClick={() => setFilter('high_severity')}
            >
              {`High Severity (${gaps.filter((g) => g.severity === 'High').length})`}
            </Button>
          </ButtonGroup>
          {undocumentedGaps.length > 0 ? (
            <Button
              appearance="subtle"
              onClick={() => {
                const allSelected = selectedKeysList.length === undocumentedGaps.length;
                const next: Record<string, boolean> = {};
                if (!allSelected) {
                  for (const g of undocumentedGaps) {
                    next[g.issueKey ?? g.id] = true;
                  }
                }
                setSelectedTicketKeys(next);
              }}
            >
              {selectedKeysList.length === undocumentedGaps.length
                ? 'Deselect All Tickets'
                : 'Select All Tickets'}
            </Button>
          ) : null}
        </Inline>

        {/* Full-Width Remediation Table */}
        {gaps.length === 0 ? (
          <SectionMessage appearance="success" title="Zero Tribal Knowledge Gaps Detected">
            <Text>
              Every active high-priority commitment has linked Confluence documentation, and no
              solo-maintained Confluence pages were flagged for {preview.outgoingUser.displayName}.
            </Text>
          </SectionMessage>
        ) : (
          <DynamicTable
            head={tableHead}
            rows={tableRows}
            rowsPerPage={12}
            emptyView={<Text>No knowledge gaps match this filter.</Text>}
          />
        )}

        <LinkExistingDocModal
          gap={linkModalGap}
          spaceKey={selectedSpace?.key}
          onClose={() => setLinkModalGap(null)}
          onLinked={(nextBanner) => {
            setBanner(nextBanner);
            onRemediated();
          }}
        />

        <AssignBackupReviewModal
          gap={reviewModalGap}
          defaultProjectKey={inferredReviewProject}
          projects={projects}
          outgoingAccountId={preview.outgoingUser.accountId}
          outgoingDisplayName={preview.outgoingUser.displayName}
          onClose={() => setReviewModalGap(null)}
          onAssigned={(nextBanner) => setBanner(nextBanner)}
        />
      </Stack>
    </Box>
  );
};
