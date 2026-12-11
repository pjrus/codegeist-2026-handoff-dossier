import {
  Button,
  ButtonGroup,
  Checkbox,
  DynamicTable,
  Inline,
  Link,
  Lozenge,
  Pressable,
  ProgressBar,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
} from '@forge/react';
import { TribalKnowledgeGap } from '../../engine/types';
import { flushPressableStyle } from '../styles';
import type { Dispatch, SetStateAction } from 'react';

interface GapRemediationTableProps {
  filteredGaps: TribalKnowledgeGap[];
  selectedTicketKeys: Record<string, boolean>;
  setSelectedTicketKeys: Dispatch<SetStateAction<Record<string, boolean>>>;
  busyRows: Record<string, boolean>;
  bulkBusy: boolean;
  effectiveSpaceId: string;
  confluenceAvailable: boolean;
  hasAnyProject: boolean;
  onSelectIssue: (issueKey: string) => void;
  handleDraftAndLink: (gap: TribalKnowledgeGap) => Promise<void>;
  handleNudgeOwner: (gap: TribalKnowledgeGap) => Promise<void>;
  setLinkModalGap: (gap: TribalKnowledgeGap) => void;
  setReviewModalGap: (gap: TribalKnowledgeGap) => void;
}

export function GapRemediationTable({
  filteredGaps, selectedTicketKeys, setSelectedTicketKeys, busyRows, bulkBusy, effectiveSpaceId,
  confluenceAvailable, hasAnyProject, onSelectIssue, handleDraftAndLink, handleNudgeOwner,
  setLinkModalGap, setReviewModalGap,
}: GapRemediationTableProps) {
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
                isDisabled={isRowBusy || bulkBusy || !confluenceAvailable}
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
    <DynamicTable
      head={tableHead}
      rows={tableRows}
      rowsPerPage={12}
      emptyView={<Text>No knowledge gaps match this filter.</Text>}
    />
  );
}
