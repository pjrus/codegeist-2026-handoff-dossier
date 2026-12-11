import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  Pressable,
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
  TextArea,
} from '@forge/react';
import {
  BulkDraftRunbooksResult,
  ConfluenceSpaceSummary,
  GapRemediationResult,
  HandoffPreview,
  JiraProjectSummary,
  JiraUser,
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

interface TribalGapsTabProps {
  preview: HandoffPreview | null;
  selectedSpaceId: string;
  confluenceSpaces: ConfluenceSpaceSummary[];
  projectKey: string;
  projects: JiraProjectSummary[];
  users: JiraUser[];
  onRemediated: () => void;
  onSelectIssue: (issueKey: string) => void;
}

type GapFilter = 'all' | 'undocumented' | 'solo_docs' | 'high_severity';

interface SpacePageOption {
  id: string;
  title: string;
  url: string;
  spaceKey?: string;
}

export const TribalGapsTab: React.FC<TribalGapsTabProps> = ({
  preview,
  selectedSpaceId,
  confluenceSpaces,
  projectKey,
  projects,
  users,
  onRemediated,
  onSelectIssue,
}) => {
  const [filter, setFilter] = useState<GapFilter>('all');
  const [selectedTicketKeys, setSelectedTicketKeys] = useState<Record<string, boolean>>({});
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [banner, setBanner] = useState<{
    appearance: 'success' | 'information' | 'error';
    title: string;
    message: string;
    linkUrl?: string;
    linkLabel?: string;
  } | null>(null);

  // Link Existing Confluence Page Modal
  const [linkModalGap, setLinkModalGap] = useState<TribalKnowledgeGap | null>(null);
  const [spacePages, setSpacePages] = useState<SpacePageOption[]>([]);
  const [loadingPages, setLoadingPages] = useState(false);
  const [chosenPageId, setChosenPageId] = useState<string>('');
  const [linkingDoc, setLinkingDoc] = useState(false);
  const [linkModalError, setLinkModalError] = useState<string | null>(null);

  // Assign Backup Doc Review Modal (for Solo Confluence Docs)
  const [reviewModalGap, setReviewModalGap] = useState<TribalKnowledgeGap | null>(null);
  const [reviewProjectKey, setReviewProjectKey] = useState<string>('');
  const [reviewProjectUsers, setReviewProjectUsers] = useState<JiraUser[]>([]);
  const [loadingReviewUsers, setLoadingReviewUsers] = useState(false);
  const [reviewAssigneeId, setReviewAssigneeId] = useState<string>('');
  const [reviewNotes, setReviewNotes] = useState<string>('');
  const [creatingReview, setCreatingReview] = useState(false);
  const [reviewModalError, setReviewModalError] = useState<string | null>(null);

  // Reset selections and stale remediation banner when switching outgoing user or project scope
  useEffect(() => {
    setSelectedTicketKeys({});
    setBanner(null);
  }, [preview?.outgoingUser.accountId, preview?.projectKey]);

  // Load assignable users for the selected project whenever the Backup Doc Review modal is open
  useEffect(() => {
    if (!reviewModalGap || !reviewProjectKey) {
      setReviewProjectUsers([]);
      setLoadingReviewUsers(false);
      return;
    }
    let active = true;
    setLoadingReviewUsers(true);
    setReviewModalError(null);
    void (async () => {
      try {
        const fetched = await invoke<JiraUser[]>('listUsers', {
          projectKey: reviewProjectKey,
        });
        if (!active) return;
        setReviewProjectUsers(fetched);
        const outgoingId = preview?.outgoingUser.accountId;
        const backup = fetched.find((u) => u.accountId !== outgoingId) ?? fetched[0];
        setReviewAssigneeId((prev) =>
          fetched.some((u) => u.accountId === prev) ? prev : (backup?.accountId ?? '')
        );
      } catch (err) {
        if (active) {
          setReviewProjectUsers([]);
          setReviewAssigneeId('');
          setReviewModalError(
            err instanceof Error
              ? err.message
              : `Could not load assignable users for project ${reviewProjectKey}.`
          );
        }
      } finally {
        if (active) setLoadingReviewUsers(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [reviewModalGap, reviewProjectKey, preview?.outgoingUser.accountId]);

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

    setBusyRowId(gap.id);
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
      setBusyRowId(null);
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
        appearance: res.succeeded.length > 0 ? 'success' : 'error',
        title: 'Bulk Runbook Remediation Complete',
        message: res.message,
      });
      setSelectedTicketKeys({});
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

  const closeLinkModal = () => {
    setLinkModalGap(null);
    setLinkModalError(null);
  };

  const openLinkExistingModal = async (gap: TribalKnowledgeGap) => {
    setLinkModalGap(gap);
    setLinkModalError(null);
    setChosenPageId('');
    setLoadingPages(true);
    try {
      const pages = await invoke<SpacePageOption[]>('listSpacePages', {
        spaceKey: selectedSpace?.key || undefined,
      });
      setSpacePages(pages);
      if (pages[0]) setChosenPageId(pages[0].id);
    } catch (err) {
      setSpacePages([]);
      setLinkModalError(err instanceof Error ? err.message : 'Could not load Confluence pages.');
    } finally {
      setLoadingPages(false);
    }
  };

  const handleConfirmLinkExisting = async () => {
    if (!linkModalGap || !chosenPageId) return;
    const page = spacePages.find((p) => p.id === chosenPageId);
    if (!page) return;
    const issueKey = linkModalGap.issueKey ?? linkModalGap.id;

    setLinkingDoc(true);
    setLinkModalError(null);
    try {
      const res = await invoke<GapRemediationResult>('linkExistingDoc', {
        issueKey,
        pageId: page.id,
        pageTitle: page.title,
        pageUrl: page.url,
      });
      setBanner({
        appearance: 'success',
        title: 'Existing Confluence Page Linked',
        message: res.message,
        linkUrl: page.url,
        linkLabel: page.title,
      });
      closeLinkModal();
      onRemediated();
    } catch (err) {
      setLinkModalError(err instanceof Error ? err.message : 'Could not attach Confluence page.');
    } finally {
      setLinkingDoc(false);
    }
  };

  const handleNudgeOwner = async (gap: TribalKnowledgeGap) => {
    const issueKey = gap.issueKey ?? gap.id;
    setBusyRowId(gap.id);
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
      setBusyRowId(null);
    }
  };

  const closeReviewModal = () => {
    setReviewModalGap(null);
    setReviewModalError(null);
  };

  const openBackupReviewModal = (gap: TribalKnowledgeGap) => {
    setReviewModalGap(gap);
    setReviewModalError(null);
    const inferredProject =
      projectKey || preview.tickets[0]?.issue.projectKey || projects[0]?.key || '';
    setReviewProjectKey(inferredProject);
    const backup =
      users.find((u) => u.accountId !== preview.outgoingUser.accountId) ?? users[0];
    setReviewAssigneeId(backup?.accountId ?? '');
    setReviewNotes('');
  };

  const handleCreateBackupReview = async () => {
    if (!reviewModalGap || !reviewProjectKey) return;
    setCreatingReview(true);
    setReviewModalError(null);
    try {
      const res = await invoke<GapRemediationResult>('assignBackupDocReview', {
        projectKey: reviewProjectKey,
        pageId: reviewModalGap.id,
        pageTitle: reviewModalGap.title,
        pageUrl: reviewModalGap.url ?? '',
        assigneeAccountId: reviewAssigneeId,
        outgoingDisplayName: preview.outgoingUser.displayName,
        notes: reviewNotes,
      });
      setBanner({
        appearance: 'success',
        title: 'Backup Doc Review Assigned',
        message: res.message,
        linkUrl: res.createdIssueKey ? `/browse/${res.createdIssueKey}` : undefined,
        linkLabel: res.createdIssueKey ? `Open ${res.createdIssueKey}` : undefined,
      });
      closeReviewModal();
    } catch (err) {
      setReviewModalError(err instanceof Error ? err.message : 'Task creation failed.');
    } finally {
      setCreatingReview(false);
    }
  };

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
    const isRowBusy = busyRowId === gap.id;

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
                onClick={() => openLinkExistingModal(gap)}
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
                onClick={() => openBackupReviewModal(gap)}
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

  const pageSelectOptions = spacePages.map((p) => ({
    label: p.spaceKey ? `[${p.spaceKey}] ${p.title}` : p.title,
    value: p.id,
  }));

  const userSelectOptions = reviewProjectUsers.map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  const projectSelectOptions = projects.map((p) => ({
    label: `${p.name} (${p.key})`,
    value: p.key,
  }));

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

        {/* Modal 1: Link Existing Confluence Page */}
        <ModalTransition>
          {linkModalGap ? (
            <Modal onClose={closeLinkModal}>
              <ModalHeader>
                <ModalTitle>
                  Link Existing Confluence Doc to {linkModalGap.issueKey ?? linkModalGap.id}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  {linkModalError ? (
                    <SectionMessage appearance="error" title="Link Failed">
                      <Text>{linkModalError}</Text>
                    </SectionMessage>
                  ) : null}
                  <Text>
                    Choose an existing Confluence page to attach as a Remote Link on{' '}
                    <Strong>{linkModalGap.issueKey ?? linkModalGap.id}</Strong>. This immediately
                    closes the documentation gap and reduces the ticket&apos;s risk score.
                  </Text>
                  {loadingPages ? (
                    <Inline space="space.100" alignBlock="center">
                      <Spinner size="small" />
                      <Text>Loading Confluence pages...</Text>
                    </Inline>
                  ) : pageSelectOptions.length === 0 ? (
                    <SectionMessage appearance="warning" title="No Confluence pages found">
                      <Text>
                        No pages were found in the selected space. Use{' '}
                        <Strong>Draft &amp; Link Runbook</Strong> instead to generate a fresh page.
                      </Text>
                    </SectionMessage>
                  ) : (
                    <Stack space="space.050">
                      <Label labelFor="existing-doc-select">Confluence Page</Label>
                      <Select
                        inputId="existing-doc-select"
                        options={pageSelectOptions}
                        value={pageSelectOptions.find((o) => o.value === chosenPageId)}
                        onChange={(opt) => {
                          if (opt && typeof opt.value === 'string') setChosenPageId(opt.value);
                        }}
                      />
                    </Stack>
                  )}
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={closeLinkModal}>
                  Cancel
                </Button>
                <Button
                  appearance="primary"
                  isDisabled={linkingDoc || !chosenPageId}
                  onClick={handleConfirmLinkExisting}
                >
                  {linkingDoc ? 'Linking...' : 'Link Confluence Page'}
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>

        {/* Modal 2: Assign Backup Doc Review Task */}
        <ModalTransition>
          {reviewModalGap ? (
            <Modal onClose={closeReviewModal}>
              <ModalHeader>
                <ModalTitle>Assign Backup Confluence Doc Reviewer</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  {reviewModalError ? (
                    <SectionMessage appearance="error" title="Backup Review Task Error">
                      <Text>{reviewModalError}</Text>
                    </SectionMessage>
                  ) : null}
                  <SectionMessage appearance="information" title={reviewModalGap.title}>
                    <Text>
                      Creates a Jira review task with this solo-maintained Confluence page
                      remote-linked, so a second teammate co-owns the runbook before handoff.
                    </Text>
                  </SectionMessage>
                  <Stack space="space.050">
                    <Label labelFor="doc-reviewer-project">Target Jira Project</Label>
                    <Select
                      inputId="doc-reviewer-project"
                      options={projectSelectOptions}
                      value={projectSelectOptions.find((o) => o.value === reviewProjectKey)}
                      onChange={(opt) => {
                        if (opt && typeof opt.value === 'string') setReviewProjectKey(opt.value);
                      }}
                    />
                  </Stack>
                  <Stack space="space.050">
                    <Label labelFor="doc-reviewer-select">Backup Reviewer</Label>
                    {loadingReviewUsers ? (
                      <Inline space="space.100" alignBlock="center">
                        <Spinner size="small" />
                        <Text>Loading project teammates...</Text>
                      </Inline>
                    ) : userSelectOptions.length === 0 ? (
                      !reviewModalError ? (
                        <SectionMessage
                          appearance="warning"
                          title="No assignable teammates found"
                        >
                          <Text>
                            {`No assignable users were returned for project ${reviewProjectKey}. Select a different Jira project to assign a backup reviewer.`}
                          </Text>
                        </SectionMessage>
                      ) : null
                    ) : (
                      <Select
                        inputId="doc-reviewer-select"
                        options={userSelectOptions}
                        value={userSelectOptions.find((o) => o.value === reviewAssigneeId)}
                        onChange={(opt) => {
                          if (opt && typeof opt.value === 'string') setReviewAssigneeId(opt.value);
                        }}
                      />
                    )}
                  </Stack>
                  <Stack space="space.050">
                    <Label labelFor="doc-reviewer-notes">Optional Review Notes</Label>
                    <TextArea
                      id="doc-reviewer-notes"
                      placeholder="e.g., Verify failover commands and add your on-call contact info."
                      value={reviewNotes}
                      onChange={(e) => setReviewNotes(e.target.value)}
                    />
                  </Stack>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={closeReviewModal}>
                  Cancel
                </Button>
                <Button
                  appearance="primary"
                  isDisabled={
                    creatingReview || loadingReviewUsers || !reviewAssigneeId || !reviewProjectKey
                  }
                  onClick={handleCreateBackupReview}
                >
                  {creatingReview ? 'Creating Task...' : 'Create Backup Review Task'}
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
