import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from './invoke';
import {
  Box,
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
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
  AnalyzedTicket,
  ExecutedTicketResult,
  GapRemediationResult,
  JiraUser,
  RovoHandoffDraft,
} from '../engine/types';
import { buildContinuityBriefText } from '../engine/scoring';
import { openBatonRovoAgent } from './rovoHelper';
import { RovoFallbackModal } from './RovoFallbackModal';
import {
  cardRowStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
  riskAppearance,
  studioContainerStyle,
} from './styles';

interface TicketBriefResponse {
  analyzed: AnalyzedTicket;
  briefText: string;
}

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
  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);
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

  const rovoPrompt = `Give me a complete handoff continuity brief for ${issueKey}, highlighting blockers, tribal knowledge gaps, recent discussion, and who should take over first.`;

  const handleAskRovo = async () => {
    const opened = await openBatonRovoAgent(rovoPrompt);
    if (!opened) setRovoFallbackOpen(true);
  };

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
  const issueClosed = issue.statusCategory.toLowerCase() === 'done';
  const blockerLinks = issue.links.filter((l) => l.isBlocker);
  const otherLinks = issue.links.filter((l) => !l.isBlocker);

  const backupOptions =
    analyzed.recommendedReplacements.length > 0
      ? analyzed.recommendedReplacements.map((c, idx) => ({
          label: `${idx === 0 ? '★ ' : ''}${c.displayName} (Score ${c.score}${c.currentWip === undefined ? '' : ` · ${c.currentWip} open`})`,
          value: c.accountId,
        }))
      : users.map((u) => ({
          label: u.displayName,
          value: u.accountId,
        }));

  const backupHead = {
    cells: [
      { key: 'candidate', content: 'Recommended Backup Owner', isSortable: false },
      { key: 'score', content: 'Match Score', isSortable: false },
      { key: 'wip', content: 'Current WIP', isSortable: false },
      { key: 'reasons', content: 'Collaboration & Graph Signals', isSortable: false },
    ],
  };

  const backupRows = analyzed.recommendedReplacements.slice(0, 5).map((c, idx) => ({
    key: c.accountId,
    cells: [
      {
        key: `${c.accountId}-name`,
        content: (
          <Inline space="space.100" alignBlock="center">
            <Strong>{c.displayName}</Strong>
            {idx === 0 ? (
              <Lozenge appearance="success" isBold>
                Top Match
              </Lozenge>
            ) : null}
          </Inline>
        ),
      },
      {
        key: `${c.accountId}-score`,
        content: <Strong>{`${c.score} pts`}</Strong>,
      },
      {
        key: `${c.accountId}-wip`,
        content: <Text>{c.currentWip === undefined ? 'Unavailable' : `${c.currentWip} open`}</Text>,
      },
      {
        key: `${c.accountId}-reasons`,
        content: (
          <TagGroup>
            {c.reasons.map((r) => (
              <Tag key={`${c.accountId}-${r}`} text={r} />
            ))}
          </TagGroup>
        ),
      },
    ],
  }));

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

        {/* Hero Issue Card */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.150">
            <Inline spread="space-between" alignBlock="center">
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <Lozenge appearance="inprogress" isBold>
                    {issue.key}
                  </Lozenge>
                  <Lozenge>{issue.status}</Lozenge>
                  <Lozenge appearance={riskAppearance(analyzed.riskLevel)} isBold>
                    {`${analyzed.riskLevel} Risk · ${analyzed.riskScore}/100`}
                  </Lozenge>
                </Inline>
                <Heading as="h2">{issue.summary}</Heading>
                <Text>
                  {`Owner: ${issue.assignee?.displayName ?? 'Unassigned'} · Priority: ${issue.priority}${issue.dueDate ? ` · Due ${issue.dueDate}` : ''} · Project: ${issue.projectKey}`}
                </Text>
              </Stack>
            </Inline>
            <ProgressBar
              value={analyzed.riskScore / 100}
              appearance={analyzed.riskScore >= 50 ? 'default' : 'success'}
            />
            {analyzed.riskFactors.length > 0 ? (
              <TagGroup>
                {analyzed.riskFactors.map((f) => (
                  <Tag
                    key={f.label}
                    text={`${f.label} (+${f.points} pts)`}
                    color={
                      analyzed.riskScore >= 75
                        ? 'redLight'
                        : analyzed.riskScore >= 50
                          ? 'yellowLight'
                          : 'standard'
                    }
                  />
                ))}
              </TagGroup>
            ) : null}
          </Stack>
        </Box>

        {/* 4-Column KPI Row */}
        <Inline space="space.200" grow="fill">
          <Box xcss={analyzed.riskScore >= 75 ? kpiDangerStyle : analyzed.riskScore >= 50 ? kpiWarningStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Handoff Risk Score</Text>
              <Heading as="h2">{`${analyzed.riskScore}/100`}</Heading>
            </Stack>
          </Box>
          <Box xcss={blockerLinks.length > 0 ? kpiDangerStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Blocker Links</Text>
              <Heading as="h2">{String(blockerLinks.length)}</Heading>
            </Stack>
          </Box>
          <Box xcss={analyzed.hasTribalKnowledgeGap ? kpiWarningStyle : kpiSuccessStyle}>
            <Stack space="space.050">
              <Text>Linked Confluence Docs</Text>
              <Heading as="h2">{String(analyzed.linkedPages.length)}</Heading>
            </Stack>
          </Box>
          <Box xcss={kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Discussion Comments</Text>
              <Heading as="h2">{String(issue.comments.length)}</Heading>
            </Stack>
          </Box>
        </Inline>

        {/* Description & Recent Comments */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.150">
            <Heading as="h3">Description &amp; Context</Heading>
            <Text>
              {issue.description
                ? issue.description
                : 'No Jira description recorded on this issue.'}
            </Text>

            <Heading as="h4">{`Recent Comments (${issue.comments.length})`}</Heading>
            {issue.comments.length === 0 ? (
              <Text>No comments posted on this issue yet.</Text>
            ) : (
              <Stack space="space.100">
                {issue.comments.slice(-6).map((c, idx) => (
                  <Box key={`${c.authorAccountId}-${idx}`} xcss={kpiNeutralStyle}>
                    <Stack space="space.050">
                      <Inline spread="space-between" alignBlock="center">
                        <Strong>{c.authorDisplayName}</Strong>
                        <Text>{c.created ? c.created.slice(0, 16).replace('T', ' ') : ''}</Text>
                      </Inline>
                      <Text>{c.excerpt}</Text>
                    </Stack>
                  </Box>
                ))}
              </Stack>
            )}
          </Stack>
        </Box>

        {/* Dependencies & Linked Confluence Docs */}
        <Inline space="space.200" grow="fill">
          <Box xcss={cardRowStyle}>
            <Stack space="space.100">
              <Heading as="h3">{`Dependencies & Links (${issue.links.length})`}</Heading>
              {issue.links.length === 0 ? (
                <Text>No Jira issue dependencies linked.</Text>
              ) : (
                <Stack space="space.100">
                  {[...blockerLinks, ...otherLinks].map((l, idx) => (
                    <Inline
                      key={`${l.linkedIssueKey}-${idx}`}
                      space="space.100"
                      alignBlock="center"
                    >
                      <Lozenge appearance={l.isBlocker ? 'removed' : 'default'}>
                        {l.type}
                      </Lozenge>
                      <Button
                        appearance="subtle"
                        spacing="compact"
                        onClick={() => onSelectIssue(l.linkedIssueKey)}
                      >
                        {l.linkedIssueKey}
                      </Button>
                      <Text>{l.linkedIssueSummary}</Text>
                    </Inline>
                  ))}
                </Stack>
              )}
            </Stack>
          </Box>

          <Box xcss={cardRowStyle}>
            <Stack space="space.100">
              <Heading as="h3">
                {`Linked Confluence Documentation (${analyzed.linkedPages.length})`}
              </Heading>
              {analyzed.linkedPages.length === 0 ? (
                <SectionMessage
                  appearance={analyzed.hasTribalKnowledgeGap ? 'warning' : 'information'}
                  title={
                    analyzed.hasTribalKnowledgeGap
                      ? 'Tribal Knowledge Gap Detected'
                      : 'No Linked Confluence Pages'
                  }
                >
                  <Text>
                    No Confluence spec or runbook is attached yet. Click{' '}
                    <Strong>Draft &amp; Link Runbook</Strong> above to generate one from this
                    ticket&apos;s context.
                  </Text>
                </SectionMessage>
              ) : (
                <Stack space="space.100">
                  {analyzed.linkedPages.map((p) => (
                    <Box key={p.id} xcss={kpiNeutralStyle}>
                      <Stack space="space.050">
                        <Link href={p.url} openNewTab>
                          <Strong>{p.title}</Strong>
                        </Link>
                        {p.spaceKey ? <Text>{`Space: ${p.spaceKey}`}</Text> : null}
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              )}
            </Stack>
          </Box>
        </Inline>

        {/* Backup Owner Comparison + Single-Ticket Handoff */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.200">
            <Heading as="h3">Ranked Backup Owners &amp; Quick Handoff</Heading>
            {backupRows.length > 0 ? (
              <DynamicTable
                head={backupHead}
                rows={backupRows}
                rowsPerPage={5}
                emptyView={<Text>No backup owners ranked.</Text>}
              />
            ) : (
              <Text>
                Single-user site or no teammate collaboration signals yet — select any user below
                to reassign.
              </Text>
            )}

            <DynamicTable
              head={{ cells: [{ key: 'issue', content: 'Issue' }, { key: 'backup', content: 'Backup owner' }] }}
              rows={[{
                key: issue.key,
                cells: [
                  { key: 'issue', content: <Text>{issue.key} · {issue.summary}</Text> },
                  { key: 'backup', content: (
                    <Stack space="space.050">
                      <Label labelFor="detail-backup-owner">Hand off {issue.key} to</Label>
                      <Select
                        inputId="detail-backup-owner"
                        options={backupOptions}
                        value={backupOptions.find((o) => o.value === selectedBackupId)}
                        onChange={(opt) => {
                          if (opt && typeof opt.value === 'string') setSelectedBackupId(opt.value);
                        }}
                      />
                    </Stack>
                  ) },
                ],
              }]}
            />
            <Stack space="space.050">
              <Label labelFor="detail-handoff-notes">Optional Handoff Notes</Label>
              <TextArea
                id="detail-handoff-notes"
                placeholder="e.g., Check the APAC gateway DLQ before restarting workers."
                value={handoffNotes}
                onChange={(e) => setHandoffNotes(e.target.value)}
              />
            </Stack>
            <Inline spread="space-between" alignBlock="center">
              <Text>
                {issueClosed
                  ? `${issue.key} is closed. Reopen it in Jira before handing it off.`
                  : `Reassigns ${issue.key} in Jira and posts the structured Baton Continuity Brief below.`}
              </Text>
              <Button
                appearance="primary"
                isDisabled={issueClosed || handingOff || !backupOptions.some((option) => option.value === selectedBackupId)}
                onClick={handleSingleHandoff}
              >
                {handingOff ? 'Handing Off...' : `Hand Off ${issue.key} Now`}
              </Button>
            </Inline>
          </Stack>
        </Box>

        {/* Live Continuity Brief Preview */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.100">
            <Heading as="h3">Live Continuity Brief Preview</Heading>
            <Text>
              Exact structured brief Baton posts as a Jira comment when handing off {issue.key}:
            </Text>
            <Box xcss={kpiNeutralStyle}>
              <Stack space="space.050">
                {liveBriefText.split('\n').map((line, i) => (
                  <Text key={`brief-${i}`}>{line}</Text>
                ))}
              </Stack>
            </Box>
          </Stack>
        </Box>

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
