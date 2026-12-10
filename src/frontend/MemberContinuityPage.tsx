import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke, rovo } from '@forge/bridge';
import {
  Box,
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
} from '@forge/react';
import {
  BusFactorMemberRow,
  BusFactorStatus,
  HandoffPreview,
  RiskLevel,
} from '../engine/types';
import {
  cardRowStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
} from './styles';

interface MemberContinuityPageProps {
  member: BusFactorMemberRow;
  projectKey: string;
  canCreateGapTask: boolean;
  onBack: () => void;
  onPrepHandoff: (accountId: string) => void;
  onOpenGapTask: (member: BusFactorMemberRow) => void;
  onSelectIssue: (issueKey: string) => void;
}

function statusAppearance(status: BusFactorStatus): 'removed' | 'moved' | 'success' {
  if (status === 'Critical SPOF') return 'removed';
  if (status === 'Elevated') return 'moved';
  return 'success';
}

function riskAppearance(level: RiskLevel): 'removed' | 'moved' | 'inprogress' | 'success' {
  if (level === 'Critical') return 'removed';
  if (level === 'High') return 'moved';
  if (level === 'Medium') return 'inprogress';
  return 'success';
}

export const MemberContinuityPage: React.FC<MemberContinuityPageProps> = ({
  member,
  projectKey,
  canCreateGapTask,
  onBack,
  onPrepHandoff,
  onOpenGapTask,
  onSelectIssue,
}) => {
  const [detail, setDetail] = useState<HandoffPreview | null>(null);
  const [loading, setLoading] = useState(!member.isUnassigned);
  const [error, setError] = useState<string | null>(null);
  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);
  const reqIdRef = useRef(0);

  useEffect(() => {
    if (member.isUnassigned) {
      setDetail(null);
      setLoading(false);
      return;
    }

    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        const res = await invoke<HandoffPreview>('analyzeHandoff', {
          accountId: member.accountId,
          projectKey: projectKey || undefined,
        });
        if (reqId !== reqIdRef.current) return;
        setDetail(res);
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        setError(
          err instanceof Error ? err.message : 'Unable to load detailed continuity dossier.'
        );
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    })();
  }, [member.accountId, member.isUnassigned, projectKey]);

  const rovoPrompt = `Review the Bus Factor & Continuity profile for ${member.displayName} (accountId: ${member.accountId}). Highlight their highest-risk Jira commitments, undocumented tribal knowledge, solo Confluence pages, and recommend who should shadow or back them up first.`;

  const handleAskRovo = async () => {
    try {
      const enabled = await rovo.isEnabled();
      if (!enabled) {
        setRovoFallbackOpen(true);
        return;
      }
      await rovo.open({
        type: 'forge',
        agentName: 'Baton Handoff Concierge',
        agentKey: 'baton-handoff-agent',
        prompt: rovoPrompt,
      });
    } catch {
      setRovoFallbackOpen(true);
    }
  };

  // Aggregate ranked backup owners across all of the teammate's analyzed tickets
  const rankedBackups = useMemo(() => {
    if (!detail || detail.singleUserMode) return [];
    const byId = new Map<
      string,
      {
        accountId: string;
        displayName: string;
        totalScore: number;
        ticketMatches: number;
        currentWip: number;
        reasons: Set<string>;
      }
    >();

    for (const ticket of detail.tickets) {
      for (const cand of ticket.recommendedReplacements) {
        const existing = byId.get(cand.accountId);
        if (existing) {
          existing.totalScore += cand.score;
          existing.ticketMatches += 1;
          for (const r of cand.reasons) existing.reasons.add(r);
        } else {
          byId.set(cand.accountId, {
            accountId: cand.accountId,
            displayName: cand.displayName,
            totalScore: cand.score,
            ticketMatches: 1,
            currentWip: cand.currentWip,
            reasons: new Set(cand.reasons),
          });
        }
      }
    }

    return Array.from(byId.values())
      .map((entry) => ({
        accountId: entry.accountId,
        displayName: entry.displayName,
        avgScore: Math.round(entry.totalScore / Math.max(1, entry.ticketMatches)),
        currentWip: entry.currentWip,
        reasons: Array.from(entry.reasons).slice(0, 4),
      }))
      .sort((a, b) => b.avgScore - a.avgScore || a.currentWip - b.currentWip)
      .slice(0, 5);
  }, [detail]);

  const hasGaps = member.undocumentedTicketCount > 0 || member.soloMaintainedDocCount > 0;

  const ticketsHead = {
    cells: [
      { key: 'issue', content: 'Commitment', isSortable: false },
      { key: 'status', content: 'Status & Priority', isSortable: false },
      { key: 'risk', content: 'Handoff Risk', isSortable: false },
      { key: 'docs', content: 'Documentation', isSortable: false },
    ],
  };

  const ticketsRows = (detail?.tickets ?? []).slice(0, 15).map((t) => ({
    key: t.issue.key,
    cells: [
      {
        key: `${t.issue.key}-title`,
        content: (
          <Stack space="space.050">
            <Button
              appearance="subtle"
              spacing="compact"
              onClick={() => onSelectIssue(t.issue.key)}
            >
              {t.issue.key}
            </Button>
            <Button
              appearance="subtle"
              spacing="compact"
              onClick={() => onSelectIssue(t.issue.key)}
            >
              {t.issue.summary}
            </Button>
          </Stack>
        ),
      },
      {
        key: `${t.issue.key}-meta`,
        content: (
          <Stack space="space.050">
            <Lozenge>{t.issue.status}</Lozenge>
            <Text>
              {`${t.issue.priority}${t.issue.dueDate ? ` · Due ${t.issue.dueDate}` : ''}`}
            </Text>
          </Stack>
        ),
      },
      {
        key: `${t.issue.key}-risk`,
        content: (
          <Stack space="space.050">
            <Lozenge appearance={riskAppearance(t.riskLevel)} isBold>
              {`${t.riskLevel} · ${t.riskScore}/100`}
            </Lozenge>
            <ProgressBar
              value={t.riskScore / 100}
              appearance={t.riskScore >= 50 ? 'default' : 'success'}
            />
          </Stack>
        ),
      },
      {
        key: `${t.issue.key}-docs`,
        content: t.hasTribalKnowledgeGap ? (
          <Lozenge appearance="removed" isBold>
            Tribal Gap
          </Lozenge>
        ) : t.linkedPages.length > 0 ? (
          <Stack space="space.050">
            <Lozenge appearance="success" isBold>
              {`${t.linkedPages.length} Linked Doc${t.linkedPages.length === 1 ? '' : 's'}`}
            </Lozenge>
            {t.linkedPages.slice(0, 2).map((p) => (
              <Link key={p.id} href={p.url} openNewTab>
                {p.title}
              </Link>
            ))}
          </Stack>
        ) : (
          <Lozenge appearance="default">No Docs Linked</Lozenge>
        ),
      },
    ],
  }));

  const soloDocsHead = {
    cells: [
      { key: 'title', content: 'Solo-Maintained Confluence Page', isSortable: false },
      { key: 'space', content: 'Space', isSortable: false },
      { key: 'updated', content: 'Last Updated', isSortable: false },
      { key: 'status', content: 'Exposure', isSortable: false },
    ],
  };

  const soloDocsRows = (detail?.soloDocs ?? []).map((doc) => ({
    key: doc.id,
    cells: [
      {
        key: `${doc.id}-title`,
        content: doc.url ? (
          <Link href={doc.url} openNewTab>
            <Strong>{doc.title}</Strong>
          </Link>
        ) : (
          <Strong>{doc.title}</Strong>
        ),
      },
      {
        key: `${doc.id}-space`,
        content: <Lozenge>{doc.spaceKey ?? 'Confluence'}</Lozenge>,
      },
      {
        key: `${doc.id}-updated`,
        content: <Text>{doc.lastUpdated ? doc.lastUpdated.slice(0, 10) : '—'}</Text>,
      },
      {
        key: `${doc.id}-status`,
        content: (
          <Lozenge appearance="removed" isBold>
            Bus Factor: 1
          </Lozenge>
        ),
      },
    ],
  }));

  const backupsHead = {
    cells: [
      { key: 'name', content: 'Backup Candidate', isSortable: false },
      { key: 'score', content: 'Readiness Score', isSortable: false },
      { key: 'wip', content: 'Current WIP', isSortable: false },
      { key: 'reasons', content: 'Collaboration Signals', isSortable: false },
    ],
  };

  const backupsRows = rankedBackups.map((b, idx) => ({
    key: b.accountId,
    cells: [
      {
        key: `${b.accountId}-name`,
        content: (
          <Inline space="space.100" alignBlock="center">
            <Strong>{b.displayName}</Strong>
            {idx === 0 && b.avgScore > 0 ? (
              <Lozenge appearance="success" isBold>
                Top Match
              </Lozenge>
            ) : null}
          </Inline>
        ),
      },
      {
        key: `${b.accountId}-score`,
        content: <Strong>{`${b.avgScore} pts`}</Strong>,
      },
      {
        key: `${b.accountId}-wip`,
        content: <Text>{`${b.currentWip} open`}</Text>,
      },
      {
        key: `${b.accountId}-reasons`,
        content: (
          <TagGroup>
            {b.reasons.map((r) => (
              <Tag key={`${b.accountId}-${r}`} text={r} />
            ))}
          </TagGroup>
        ),
      },
    ],
  }));

  return (
    <Box paddingBlockStart="space.200">
      <Stack space="space.250">
        {/* Top Breadcrumb + Action Bar */}
        <Inline spread="space-between" alignBlock="center">
          <Button appearance="subtle" onClick={onBack}>
            ← Back to Bus Factor Radar
          </Button>
          <ButtonGroup>
            {!member.isUnassigned ? (
              <Button appearance="primary" onClick={() => onPrepHandoff(member.accountId)}>
                Prep Handoff
              </Button>
            ) : null}
            <Button
              appearance="default"
              isDisabled={!hasGaps || !canCreateGapTask}
              onClick={() => onOpenGapTask(member)}
            >
              Create Gap Task
            </Button>
            {!member.isUnassigned ? (
              <Button appearance="subtle" onClick={handleAskRovo}>
                {`Ask Rovo About ${member.displayName.split(' ')[0]}`}
              </Button>
            ) : null}
          </ButtonGroup>
        </Inline>

        {/* Hero Profile Card */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.150">
            <Inline spread="space-between" alignBlock="center">
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <Heading as="h2">{member.displayName}</Heading>
                  <Lozenge appearance={statusAppearance(member.status)} isBold>
                    {member.status}
                  </Lozenge>
                </Inline>
                <Text>
                  {`Continuity & Bus Factor Profile · Scope: ${projectKey || 'All Projects'}`}
                </Text>
              </Stack>
              <Stack space="space.050">
                <Text>Walk-Away Risk</Text>
                <Heading as="h2">{`${member.walkAwayRiskScore}/100`}</Heading>
              </Stack>
            </Inline>
            <ProgressBar
              value={member.walkAwayRiskScore / 100}
              appearance={member.walkAwayRiskScore >= 70 ? 'default' : 'success'}
            />
          </Stack>
        </Box>

        {/* 4-Column KPI Row */}
        <Inline space="space.200" grow="fill">
          <Box xcss={kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Open Commitments</Text>
              <Heading as="h2">{String(member.openTicketCount)}</Heading>
            </Stack>
          </Box>
          <Box xcss={member.criticalOrHighCount > 0 ? kpiDangerStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Critical / High Risk</Text>
              <Heading as="h2">{String(member.criticalOrHighCount)}</Heading>
            </Stack>
          </Box>
          <Box xcss={member.undocumentedTicketCount > 0 ? kpiWarningStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Undocumented Tickets</Text>
              <Heading as="h2">{String(member.undocumentedTicketCount)}</Heading>
            </Stack>
          </Box>
          <Box xcss={member.soloMaintainedDocCount > 0 ? kpiWarningStyle : kpiSuccessStyle}>
            <Stack space="space.050">
              <Text>Solo-Maintained Docs</Text>
              <Heading as="h2">{String(member.soloMaintainedDocCount)}</Heading>
            </Stack>
          </Box>
        </Inline>

        {/* Section 1: Walk-Away Risk Breakdown */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.150">
            <Heading as="h3">Walk-Away Risk Score Breakdown</Heading>
            {member.riskBreakdown.length === 0 ? (
              <Text>No elevated continuity risk factors detected for this teammate.</Text>
            ) : (
              <TagGroup>
                {member.riskBreakdown.map((factor) => (
                  <Tag
                    key={factor.label}
                    text={
                      factor.points > 0
                        ? `${factor.label} (+${factor.points} pts)`
                        : factor.label
                    }
                    color={
                      member.walkAwayRiskScore >= 70
                        ? 'redLight'
                        : member.walkAwayRiskScore >= 40
                          ? 'yellowLight'
                          : 'standard'
                    }
                  />
                ))}
              </TagGroup>
            )}
          </Stack>
        </Box>

        {error ? (
          <SectionMessage appearance="error" title="Could Not Load Live Profile Details">
            <Text>{error}</Text>
          </SectionMessage>
        ) : null}

        {loading ? (
          <Inline space="space.200" alignBlock="center">
            <Spinner size="medium" />
            <Text>
              Loading live Jira commitments, Confluence solo pages, and backup collaborator
              rankings...
            </Text>
          </Inline>
        ) : member.isUnassigned ? (
          <SectionMessage appearance="warning" title="Unassigned Queue">
            <Text>
              These {member.openTicketCount} open tickets currently have no owner assigned. Assign
              owners in Jira or create a Continuity Gap Task above to triage undocumented blockers.
            </Text>
          </SectionMessage>
        ) : detail ? (
          <Stack space="space.250">
            {/* Section 2: Top At-Risk Jira Commitments */}
            <Stack space="space.100">
              <Inline spread="space-between" alignBlock="center">
                <Heading as="h3">
                  {`Top At-Risk Jira Commitments (${detail.tickets.length})`}
                </Heading>
                <Button appearance="subtle" onClick={() => onPrepHandoff(member.accountId)}>
                  Open Full Handoff Matrix →
                </Button>
              </Inline>
              {detail.tickets.length === 0 ? (
                <SectionMessage appearance="information" title="No open Jira tickets">
                  <Text>{member.displayName} has no open Jira issues in this scope.</Text>
                </SectionMessage>
              ) : (
                <DynamicTable
                  head={ticketsHead}
                  rows={ticketsRows}
                  rowsPerPage={10}
                  emptyView={<Text>No open tickets found.</Text>}
                />
              )}
            </Stack>

            {/* Section 3: Solo-Maintained Confluence Pages */}
            <Stack space="space.100">
              <Heading as="h3">
                {`Solo-Maintained Confluence Pages (${detail.soloDocs.length})`}
              </Heading>
              {detail.soloDocs.length === 0 ? (
                <SectionMessage
                  appearance="success"
                  title="No solo-maintained Confluence pages"
                >
                  <Text>
                    Every Confluence page authored by {member.displayName} has at least one other
                    contributor.
                  </Text>
                </SectionMessage>
              ) : (
                <DynamicTable
                  head={soloDocsHead}
                  rows={soloDocsRows}
                  rowsPerPage={8}
                  emptyView={<Text>No solo-maintained pages found.</Text>}
                />
              )}
            </Stack>

            {/* Section 4: Ranked Backup Owners & Collaboration Signals */}
            <Stack space="space.100">
              <Heading as="h3">Ranked Backup Owners &amp; Collaboration Readiness</Heading>
              {detail.singleUserMode || rankedBackups.length === 0 ? (
                <SectionMessage
                  appearance="warning"
                  title="No Multi-User Backup Candidates Available"
                >
                  <Text>
                    No eligible backup teammates with collaboration history were found in this
                    scope. Invite teammates or pair on active tickets and Confluence docs to build
                    redundancy.
                  </Text>
                </SectionMessage>
              ) : (
                <DynamicTable
                  head={backupsHead}
                  rows={backupsRows}
                  rowsPerPage={5}
                  emptyView={<Text>No backup candidates found.</Text>}
                />
              )}
            </Stack>
          </Stack>
        ) : null}

        {/* Rovo Fallback Modal */}
        <ModalTransition>
          {rovoFallbackOpen ? (
            <Modal onClose={() => setRovoFallbackOpen(false)}>
              <ModalHeader>
                <ModalTitle>Baton Handoff Concierge — {member.displayName}</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <SectionMessage
                    appearance="information"
                    title="Rovo Chat Sidebar Not Active on This Site"
                  >
                    <Text>
                      Copy the prompt below into Rovo Chat once enabled in Atlassian Admin:
                    </Text>
                  </SectionMessage>
                  <Text>{rovoPrompt}</Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="primary" onClick={() => setRovoFallbackOpen(false)}>
                  Got It
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
