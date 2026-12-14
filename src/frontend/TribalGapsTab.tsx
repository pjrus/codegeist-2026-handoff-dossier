import { ConfluenceCoverageWarning } from './ConfluenceCoverageWarning';
import { ReviewLinkRetry } from './ReviewLinkRetry';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Link,
  SectionMessage,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import {
  ConfluenceSpaceSummary,
  HandoffPreview,
  JiraProjectSummary,
  TribalKnowledgeGap,
} from '../engine/types';
import { tabPanelContentStyle } from './styles';
import {
  AssignBackupReviewModal,
  LinkExistingDocModal,
  RemediationBanner,
} from './TribalGapsModals';
import { GapCoverageSummary } from './tribalGaps/GapCoverageSummary';
import { GapRemediationTable } from './tribalGaps/GapRemediationTable';
import { useGapRemediation } from './tribalGaps/useGapRemediation';

interface TribalGapsTabProps {
  preview: HandoffPreview | null;
  ready: boolean;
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
  ready,
  selectedSpaceId,
  confluenceSpaces,
  projectKey,
  projects,
  onRemediated,
  onSelectIssue,
}) => {
  const [filter, setFilter] = useState<GapFilter>('all');
  const [selectedTicketKeys, setSelectedTicketKeys] = useState<Record<string, boolean>>({});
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

  const { busyRows, bulkBusy, handleDraftAndLink, handleBulkDraft, handleNudgeOwner } = useGapRemediation({
    effectiveSpaceId,
    selectedKeysList,
    outgoingDisplayName: preview?.outgoingUser.displayName,
    setSelectedTicketKeys,
    setBanner,
    onRemediated,
  });

  if (!preview || !ready) {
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

  const inferredReviewProject =
    projectKey || preview.tickets[0]?.issue.projectKey || projects[0]?.key || '';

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
              {banner.retryLink && <ReviewLinkRetry key={banner.retryLink.issueKey} {...banner.retryLink}
                onLinked={() => setBanner({ ...banner, appearance: 'success', title: 'Review task linked',
                  message: 'The Confluence page is now linked.', retryLink: undefined })} />}
              {banner.linkUrl ? (
                <Link href={banner.linkUrl} openNewTab>
                  {banner.linkLabel ?? banner.linkUrl}
                </Link>
              ) : null}
            </Stack>
          </SectionMessage>
        ) : null}

        {preview.confluencePartial ? <ConfluenceCoverageWarning /> : null}
        <GapCoverageSummary
          preview={preview}
          gapCount={gaps.length}
          undocumentedCount={undocumentedGaps.length}
          soloDocCount={soloDocGaps.length}
        />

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
          <SectionMessage appearance={preview.confluencePartial || preview.truncated || preview.uncheckedTicketCount ? 'information' : 'success'}
            title="No gaps found in the scanned work">
            <Text>Baton found no undocumented active or high-priority tickets or solo-maintained pages in the data it could check.</Text>
          </SectionMessage>
        ) : (
          <GapRemediationTable
            filteredGaps={filteredGaps}
            selectedTicketKeys={selectedTicketKeys}
            setSelectedTicketKeys={setSelectedTicketKeys}
            busyRows={busyRows}
            bulkBusy={bulkBusy}
            effectiveSpaceId={effectiveSpaceId}
            confluenceAvailable={preview.confluenceAvailable}
            hasAnyProject={hasAnyProject}
            onSelectIssue={onSelectIssue}
            handleDraftAndLink={handleDraftAndLink}
            handleNudgeOwner={handleNudgeOwner}
            setLinkModalGap={setLinkModalGap}
            setReviewModalGap={setReviewModalGap}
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
