import React, { useState } from 'react';
import {
  Box,
  Button,
  ButtonGroup,
  Inline,
  Link,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import { JiraUser, RovoHandoffDraft } from '../engine/types';
import { openBatonRovoAgent } from './rovoHelper';
import { RovoFallbackModal } from './RovoFallbackModal';
import { studioContainerStyle } from './styles';
import { IssueContext } from './issueDetail/IssueContext';
import { IssueHandoffForm } from './issueDetail/IssueHandoffForm';
import { IssueReferences } from './issueDetail/IssueReferences';
import { useIssueDetail } from './issueDetail/useIssueDetail';

interface IssueDetailPageProps {
  issueKey: string;
  selectedSpaceId: string;
  users: JiraUser[];
  rovoDraft?: RovoHandoffDraft;
  onBack: () => void;
  onSelectIssue: (issueKey: string) => void;
  onMutated: () => void;
}

export const IssueDetailPage: React.FC<IssueDetailPageProps> = ({
  issueKey,
  selectedSpaceId,
  users,
  rovoDraft,
  onBack,
  onSelectIssue,
  onMutated,
}) => {
  const {
    data, loading, error, selectedBackupId, setSelectedBackupId, handoffNotes, setHandoffNotes,
    handingOff, draftingRunbook, banner, handleDraftRunbook, handleSingleHandoff, liveBriefText,
  } = useIssueDetail({ issueKey, selectedSpaceId, users, rovoDraft, onMutated });
  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);

  const rovoPrompt = `Give me a complete handoff continuity brief for ${issueKey}, highlighting blockers, tribal knowledge gaps, recent discussion, and who should take over first.`;

  const handleAskRovo = async () => {
    const opened = await openBatonRovoAgent(rovoPrompt);
    if (!opened) setRovoFallbackOpen(true);
  };

  if (!error && (loading || !data)) {
    return (
      <Box xcss={studioContainerStyle}>
        <Stack space="space.200">
          <Button appearance="subtle" onClick={onBack}>
            ← Back to Studio
          </Button>
          <Inline space="space.200" alignBlock="center">
            <Spinner size="medium" />
            <Text>Loading full continuity dossier for {issueKey}...</Text>
          </Inline>
        </Stack>
      </Box>
    );
  }

  if (error || !data) {
    return (
      <Box xcss={studioContainerStyle}>
        <Stack space="space.200">
          <Button appearance="subtle" onClick={onBack}>
            ← Back to Studio
          </Button>
          <SectionMessage appearance="error" title={`Unable to load ${issueKey}`}>
            <Text>{error ?? 'No continuity data found.'}</Text>
          </SectionMessage>
        </Stack>
      </Box>
    );
  }

  const { analyzed } = data;
  const { issue } = analyzed;
  const blockerLinks = issue.links.filter((l) => l.isBlocker);

  return (
    <Box xcss={studioContainerStyle}>
      <Stack space="space.250">
        {/* Top Breadcrumb + Action Bar */}
        <Inline spread="space-between" alignBlock="center">
          <Button appearance="subtle" onClick={onBack}>
            ← Back to Studio
          </Button>
          <ButtonGroup>
            {analyzed.hasTribalKnowledgeGap && selectedSpaceId ? (
              <Button
                appearance="primary"
                isDisabled={draftingRunbook}
                onClick={handleDraftRunbook}
              >
                {draftingRunbook ? 'Drafting Runbook...' : 'Draft & Link Runbook'}
              </Button>
            ) : null}
            <Button appearance="default" onClick={handleAskRovo}>
              {`Ask Baton Rovo`}
            </Button>
            <Link href={`/browse/${issue.key}`} openNewTab>
              Open in Jira ↗
            </Link>
          </ButtonGroup>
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

        <IssueContext analyzed={analyzed} blockerCount={blockerLinks.length} />
        <IssueReferences analyzed={analyzed} blockerLinks={blockerLinks} onSelectIssue={onSelectIssue} />
        <IssueHandoffForm
          analyzed={analyzed}
          users={users}
          selectedBackupId={selectedBackupId}
          setSelectedBackupId={setSelectedBackupId}
          handoffNotes={handoffNotes}
          setHandoffNotes={setHandoffNotes}
          handingOff={handingOff}
          handleSingleHandoff={handleSingleHandoff}
          liveBriefText={liveBriefText}
        />

        <RovoFallbackModal
          isOpen={rovoFallbackOpen}
          title={`Baton Handoff Concierge — ${issue.key}`}
          onClose={() => setRovoFallbackOpen(false)}
          content={rovoPrompt}
        />
      </Stack>
    </Box>
  );
};
