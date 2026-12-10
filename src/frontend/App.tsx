import React, { useEffect, useMemo, useState } from 'react';
import { invoke, rovo } from '@forge/bridge';
import {
  Badge,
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
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tag,
  TagGroup,
  Text,
  TextArea,
  useProductContext,
  xcss,
} from '@forge/react';
import {
  ConfluenceSpaceSummary,
  ExecutedHandoffPlan,
  HandoffPreview,
  JiraProjectSummary,
  JiraUser,
  RiskLevel,
  SeedScenarioResult,
} from '../engine/types';

interface BootstrapData {
  currentUser: JiraUser;
  projects: JiraProjectSummary[];
  users: JiraUser[];
  confluenceAvailable: boolean;
  confluenceSpaces: ConfluenceSpaceSummary[];
  history: ExecutedHandoffPlan[];
}

interface SelectOption {
  label: string;
  value: string;
}

type FilterMode = 'all' | 'high_risk' | 'tribal_gaps';

const kpiNeutralStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

const kpiDangerStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.danger',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.danger',
});

const kpiWarningStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.warning',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.warning',
});

const kpiInfoStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.information',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.information',
});

const sectionBoxStyle = xcss({
  padding: 'space.200',
  backgroundColor: 'elevation.surface',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

const controlFieldStyle = xcss({
  width: '100%',
});

const cardRowStyle = xcss({
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

function riskAppearance(level: RiskLevel): 'removed' | 'moved' | 'inprogress' | 'success' {
  if (level === 'Critical') return 'removed';
  if (level === 'High') return 'moved';
  if (level === 'Medium') return 'inprogress';
  return 'success';
}

function compactFactorLabel(label: string): string {
  return label
    .replace('No linked Confluence spec (tribal knowledge risk)', 'No Confluence Doc')
    .replace('Cross-team stakeholder visibility', 'Cross-Team')
    .replace('blocker dependency link', 'Blocker')
    .replace('blocker dependency links', 'Blockers');
}

export const App: React.FC = () => {
  const productContext = useProductContext();
  const contextProjectKey =
    (productContext?.extension as { project?: { key?: string } } | undefined)?.project?.key;

  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  const [loadingBootstrap, setLoadingBootstrap] = useState(true);

  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');
  const [handoffNotes, setHandoffNotes] = useState<string>('');

  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [assignments, setAssignments] = useState<Record<string, string>>({});

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutedHandoffPlan | null>(null);

  const [seeding, setSeeding] = useState(false);
  const [seedMessage, setSeedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [history, setHistory] = useState<ExecutedHandoffPlan[]>([]);

  const loadBootstrap = async (projectScope?: string) => {
    setLoadingBootstrap(true);
    setErrorMessage(null);
    try {
      const data = await invoke<BootstrapData>('getBootstrap', {
        projectKey: projectScope || undefined,
      });
      setBootstrap(data);
      setHistory(data.history ?? []);
      setSelectedUserId((prev) => prev || data.currentUser.accountId);
      setSelectedProjectKey((prev) => prev || projectScope || '');
      if (data.confluenceSpaces.length > 0) {
        setSelectedSpaceId((prev) => prev || data.confluenceSpaces[0].id);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to initialize Baton Studio.');
    } finally {
      setLoadingBootstrap(false);
    }
  };

  useEffect(() => {
    void loadBootstrap(contextProjectKey);
  }, [contextProjectKey]);

  const runAnalysis = async (accountIdOverride?: string, projectKeyOverride?: string) => {
    const targetUser = accountIdOverride ?? selectedUserId;
    const targetProject = projectKeyOverride ?? selectedProjectKey;
    if (!targetUser) return;

    setAnalyzing(true);
    setErrorMessage(null);
    setExecutionResult(null);
    try {
      const result = await invoke<HandoffPreview>('analyzeHandoff', {
        accountId: targetUser,
        projectKey: targetProject || undefined,
      });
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
      setFilterMode('all');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze handoff context.');
    } finally {
      setAnalyzing(false);
    }
  };

  const selectedTickets = useMemo(() => {
    if (!preview) return [];
    return preview.tickets.filter((t) => selectedKeys[t.issue.key] && Boolean(assignments[t.issue.key]));
  }, [preview, selectedKeys, assignments]);

  const readinessRatio = useMemo(() => {
    if (!preview || preview.tickets.length === 0) return 0;
    const covered = preview.tickets.filter(
      (t) => selectedKeys[t.issue.key] && Boolean(assignments[t.issue.key])
    ).length;
    return covered / preview.tickets.length;
  }, [preview, selectedKeys, assignments]);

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

  const handleExecuteHandoff = async () => {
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
        projectKey: selectedProjectKey || undefined,
        spaceId: selectedSpaceId || undefined,
        handoffNotes: handoffNotes || undefined,
        assignments: chosen,
      });

      setExecutionResult(plan);
      const refreshedHistory = await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 });
      setHistory(refreshedHistory);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to execute handoff.');
    } finally {
      setExecuting(false);
    }
  };

  const handleSeedScenario = async () => {
    const projectForSeed = selectedProjectKey || bootstrap?.projects[0]?.key;
    if (!projectForSeed) {
      setErrorMessage('Create or select at least one Jira project before seeding sample data.');
      return;
    }

    setSeeding(true);
    setErrorMessage(null);
    setSeedMessage(null);
    try {
      const res = await invoke<SeedScenarioResult>('seedSampleScenario', {
        projectKey: projectForSeed,
        spaceId: selectedSpaceId || undefined,
      });
      setSeedMessage(res.message);
      setSelectedProjectKey(projectForSeed);
      await runAnalysis(bootstrap?.currentUser.accountId, projectForSeed);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to seed sample scenario.');
    } finally {
      setSeeding(false);
    }
  };

  const handleOpenRovoAgent = async () => {
    try {
      const prompt = preview
        ? `Summarize the highest-risk commitments and tribal knowledge gaps for ${preview.outgoingUser.displayName} (accountId: ${preview.outgoingUser.accountId}) and suggest who should take over first.`
        : 'Analyze handoff risks for my open Jira commitments and flag any tribal knowledge gaps.';
      await rovo.open({
        type: 'forge',
        agentName: 'Baton Handoff Concierge',
        agentKey: 'baton-handoff-agent',
        prompt,
      });
    } catch {
      setErrorMessage('Rovo chat sidebar is not enabled on this site.');
    }
  };

  if (loadingBootstrap) {
    return (
      <Box padding="space.400">
        <Inline space="space.200" alignBlock="center">
          <Spinner size="medium" />
          <Text>Loading Baton — Work Handoff &amp; Continuity Studio...</Text>
        </Inline>
      </Box>
    );
  }

  const userOptions: SelectOption[] = (bootstrap?.users ?? []).map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  const projectOptions: SelectOption[] = [
    { label: 'All Projects (Org-wide)', value: '' },
    ...(bootstrap?.projects ?? []).map((p) => ({
      label: `${p.name} (${p.key})`,
      value: p.key,
    })),
  ];

  const spaceOptions: SelectOption[] = (bootstrap?.confluenceSpaces ?? []).map((s) => ({
    label: `${s.name} (${s.key})`,
    value: s.id,
  }));

  const ticketTableHead = {
    cells: [
      { key: 'select', content: 'Include' },
      { key: 'issue', content: 'Issue & Commitment' },
      { key: 'risk', content: 'Handoff Risk & Signals' },
      { key: 'docs', content: 'Doc Coverage' },
      { key: 'owner', content: 'Backup Owner' },
    ],
  };

  const ticketTableRows = filteredTickets.map((t) => {
    const candidateOptions: SelectOption[] = (
      t.recommendedReplacements.length > 0
        ? t.recommendedReplacements.map((c, idx) => ({
            label: `${idx === 0 ? '★ ' : ''}${c.displayName} (Score ${c.score})`,
            value: c.accountId,
          }))
        : (preview?.availableTeammates ?? []).map((u) => ({
            label: u.displayName,
            value: u.accountId,
          }))
    );

    const selectedAssignee = assignments[t.issue.key] ?? '';
    const selectedOption = candidateOptions.find((o) => o.value === selectedAssignee);

    return {
      key: t.issue.key,
      cells: [
        {
          key: `${t.issue.key}-chk`,
          content: (
            <Checkbox
              isChecked={Boolean(selectedKeys[t.issue.key])}
              onChange={(e) =>
                setSelectedKeys((prev) => ({
                  ...prev,
                  [t.issue.key]: Boolean(e.target.checked),
                }))
              }
            />
          ),
        },
        {
          key: `${t.issue.key}-summary`,
          content: (
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center">
                <Link href={`/browse/${t.issue.key}`} openNewTab>
                  <Strong>{t.issue.key}</Strong>
                </Link>
                <Lozenge>{t.issue.status}</Lozenge>
              </Inline>
              <Text>{t.issue.summary}</Text>
            </Stack>
          ),
        },
        {
          key: `${t.issue.key}-risk`,
          content: (
            <Stack space="space.100">
              <Inline space="space.100" alignBlock="center">
                <Lozenge appearance={riskAppearance(t.riskLevel)} isBold>
                  {`${t.riskLevel} · ${t.riskScore}/100`}
                </Lozenge>
              </Inline>
              <ProgressBar
                value={t.riskScore / 100}
                appearance={t.riskScore >= 75 ? 'default' : t.riskScore >= 50 ? 'default' : 'success'}
                ariaLabel={`Risk score ${t.riskScore} out of 100`}
              />
              <TagGroup>
                {t.riskFactors.slice(0, 3).map((f) => (
                  <Tag
                    key={`${t.issue.key}-${f.label}`}
                    text={compactFactorLabel(f.label)}
                    color={t.riskScore >= 75 ? 'redLight' : t.riskScore >= 50 ? 'yellowLight' : 'standard'}
                  />
                ))}
              </TagGroup>
            </Stack>
          ),
        },
        {
          key: `${t.issue.key}-docs`,
          content: (
            <Stack space="space.050">
              {t.hasTribalKnowledgeGap ? (
                <Lozenge appearance="removed" isBold>
                  Tribal Knowledge Gap
                </Lozenge>
              ) : t.linkedPages.length > 0 ? (
                <Lozenge appearance="success" isBold>
                  {`${t.linkedPages.length} Linked Doc${t.linkedPages.length === 1 ? '' : 's'}`}
                </Lozenge>
              ) : (
                <Lozenge appearance="default">No Docs Linked</Lozenge>
              )}
              {t.issue.dueDate ? <Text>{`Due ${t.issue.dueDate}`}</Text> : null}
            </Stack>
          ),
        },
        {
          key: `${t.issue.key}-owner`,
          content: (
            <Select
              options={candidateOptions}
              value={selectedOption}
              placeholder="Select backup owner"
              onChange={(opt) => {
                if (opt && typeof opt.value === 'string') {
                  setAssignments((prev) => ({ ...prev, [t.issue.key]: opt.value }));
                }
              }}
            />
          ),
        },
      ],
    };
  });

  return (
    <Box padding="space.300">
      <Stack space="space.300">
        {/* Header Bar */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.050">
            <Heading as="h1">Baton — Work Handoff &amp; Continuity Studio</Heading>
            <Text>
              Deterministic handoff risk scoring, tribal knowledge gap detection, smart replacement
              ranking, and 1-click Confluence Dossier publishing.
            </Text>
          </Stack>
          <ButtonGroup>
            <Button appearance="subtle" isDisabled={seeding} onClick={handleSeedScenario}>
              {seeding ? 'Seeding Sample Data...' : 'Seed Sample Scenario'}
            </Button>
            <Button appearance="primary" onClick={handleOpenRovoAgent}>
              Ask Baton Rovo Agent
            </Button>
          </ButtonGroup>
        </Inline>

        {errorMessage ? (
          <SectionMessage appearance="error" title="Action could not be completed">
            <Text>{errorMessage}</Text>
          </SectionMessage>
        ) : null}

        {seedMessage ? (
          <SectionMessage appearance="success" title="Sample Handoff Scenario Ready">
            <Text>{seedMessage}</Text>
          </SectionMessage>
        ) : null}

        {/* Main Controls */}
        <Box xcss={sectionBoxStyle}>
          <Inline space="space.200" alignBlock="end" grow="fill">
            <Box xcss={controlFieldStyle}>
              <Label labelFor="outgoing-user">Outgoing Team Member</Label>
              <Select
                inputId="outgoing-user"
                options={userOptions}
                value={userOptions.find((o) => o.value === selectedUserId)}
                onChange={(opt) => {
                  if (opt && typeof opt.value === 'string') setSelectedUserId(opt.value);
                }}
              />
            </Box>
            <Box xcss={controlFieldStyle}>
              <Label labelFor="project-scope">Jira Project Scope</Label>
              <Select
                inputId="project-scope"
                options={projectOptions}
                value={projectOptions.find((o) => o.value === selectedProjectKey)}
                onChange={(opt) => {
                  if (opt && typeof opt.value === 'string') setSelectedProjectKey(opt.value);
                }}
              />
            </Box>
            {bootstrap?.confluenceAvailable && spaceOptions.length > 0 ? (
              <Box xcss={controlFieldStyle}>
                <Label labelFor="confluence-space">Confluence Dossier Space</Label>
                <Select
                  inputId="confluence-space"
                  options={spaceOptions}
                  value={spaceOptions.find((o) => o.value === selectedSpaceId)}
                  onChange={(opt) => {
                    if (opt && typeof opt.value === 'string') setSelectedSpaceId(opt.value);
                  }}
                />
              </Box>
            ) : null}
            <Button
              appearance="primary"
              isDisabled={analyzing || !selectedUserId}
              onClick={() => runAnalysis()}
            >
              {analyzing ? 'Analyzing Context...' : 'Analyze Handoff'}
            </Button>
          </Inline>
        </Box>

        {/* Tabs: Preview, Tribal Knowledge Gaps, History */}
        <Tabs id="baton-studio-tabs">
          <TabList>
            <Tab>
              Handoff Preview{' '}
              {preview ? <Badge appearance="primary">{preview.totalOpenTickets}</Badge> : null}
            </Tab>
            <Tab>
              Tribal Knowledge Gaps{' '}
              {preview ? <Badge appearance="important">{preview.gaps.length}</Badge> : null}
            </Tab>
            <Tab>
              Handoff History <Badge>{history.length}</Badge>
            </Tab>
          </TabList>

          {/* Tab 1: Preview-then-Apply */}
          <TabPanel>
            <Box paddingBlockStart="space.200">
              {analyzing ? (
                <Inline space="space.200" alignBlock="center">
                  <Spinner size="medium" />
                  <Text>
                    Scanning Jira commitments, Confluence docs, and Teamwork Graph signals...
                  </Text>
                </Inline>
              ) : !preview ? (
                <SectionMessage appearance="information" title="Ready to prepare a handoff">
                  <Text>
                    Select an outgoing team member and click <Strong>Analyze Handoff</Strong>—or
                    click <Strong>Seed Sample Scenario</Strong> above to generate realistic demo
                    data on a blank site in 30 seconds.
                  </Text>
                </SectionMessage>
              ) : (
                <Stack space="space.250">
                  {preview.singleUserMode ? (
                    <SectionMessage
                      appearance="discovery"
                      title="Single-User Sandbox Mode Active"
                    >
                      <Text>
                        This Jira site currently has only 1 assignable user. Baton enabled{' '}
                        <Strong>Self-Handoff Sandbox Mode</Strong> so you can test the full
                        Preview-then-Apply workflow, continuity brief comments, Confluence Dossier
                        publishing, and History logging immediately. Invite a teammate anytime to
                        enable multi-user Smart Replacement Ranking.
                      </Text>
                    </SectionMessage>
                  ) : null}

                  {/* Full-width 4-column KPI Cards */}
                  <Inline space="space.200" grow="fill">
                    <Box xcss={kpiNeutralStyle}>
                      <Stack space="space.050">
                        <Text>Open Commitments</Text>
                        <Heading as="h2">{String(preview.totalOpenTickets)}</Heading>
                      </Stack>
                    </Box>
                    <Box
                      xcss={preview.criticalOrHighRiskCount > 0 ? kpiDangerStyle : kpiNeutralStyle}
                    >
                      <Stack space="space.050">
                        <Text>Critical / High Risk</Text>
                        <Heading as="h2">{String(preview.criticalOrHighRiskCount)}</Heading>
                      </Stack>
                    </Box>
                    <Box
                      xcss={preview.tribalKnowledgeGapCount > 0 ? kpiWarningStyle : kpiNeutralStyle}
                    >
                      <Stack space="space.050">
                        <Text>Undocumented Tickets</Text>
                        <Heading as="h2">{String(preview.tribalKnowledgeGapCount)}</Heading>
                      </Stack>
                    </Box>
                    <Box xcss={kpiInfoStyle}>
                      <Stack space="space.050">
                        <Text>Solo-Maintained Docs</Text>
                        <Heading as="h2">{String(preview.soloMaintainedDocCount)}</Heading>
                      </Stack>
                    </Box>
                  </Inline>

                  {/* Handoff Readiness Gauge */}
                  {preview.tickets.length > 0 ? (
                    <Box xcss={sectionBoxStyle}>
                      <Stack space="space.100">
                        <Inline spread="space-between" alignBlock="center">
                          <Strong>
                            {`Handoff Readiness: ${Math.round(readinessRatio * 100)}% (${selectedTickets.length} of ${preview.tickets.length} commitments ready)`}
                          </Strong>
                          <ButtonGroup>
                            <Button
                              appearance={filterMode === 'all' ? 'primary' : 'subtle'}
                              onClick={() => setFilterMode('all')}
                            >
                              {`All (${preview.tickets.length})`}
                            </Button>
                            <Button
                              appearance={filterMode === 'high_risk' ? 'primary' : 'subtle'}
                              onClick={() => setFilterMode('high_risk')}
                            >
                              {`Critical & High (${preview.criticalOrHighRiskCount})`}
                            </Button>
                            <Button
                              appearance={filterMode === 'tribal_gaps' ? 'primary' : 'subtle'}
                              onClick={() => setFilterMode('tribal_gaps')}
                            >
                              {`Tribal Gaps (${preview.tribalKnowledgeGapCount})`}
                            </Button>
                          </ButtonGroup>
                        </Inline>
                        <ProgressBar
                          value={readinessRatio}
                          appearance={readinessRatio >= 1 ? 'success' : 'default'}
                          ariaLabel="Handoff readiness progress"
                        />
                      </Stack>
                    </Box>
                  ) : null}

                  {executionResult ? (
                    <SectionMessage
                      appearance="success"
                      title={`Handoff Executed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets updated`}
                    >
                      <Stack space="space.100">
                        <Text>
                          Continuity briefs were posted to each Jira issue, and the Handoff Plan was
                          recorded in Baton History &amp; Teamwork Graph metadata (
                          {executionResult.twgEntityId}).
                        </Text>
                        {executionResult.confluenceDossierUrl ? (
                          <Link href={executionResult.confluenceDossierUrl} openNewTab>
                            Open Published Confluence Handoff Dossier
                          </Link>
                        ) : null}
                      </Stack>
                    </SectionMessage>
                  ) : null}

                  {preview.tickets.length === 0 ? (
                    <SectionMessage appearance="information" title="No open commitments found">
                      <Text>
                        {preview.outgoingUser.displayName} has no open Jira issues in this scope.
                      </Text>
                    </SectionMessage>
                  ) : (
                    <Stack space="space.200">
                      <DynamicTable
                        head={ticketTableHead}
                        rows={ticketTableRows}
                        emptyView={<Text>No issues match the current filter.</Text>}
                      />

                      <Box xcss={sectionBoxStyle}>
                        <Stack space="space.150">
                          <Label labelFor="handoff-notes">
                            Manager / Outgoing Owner Notes (included in Jira briefs &amp; Confluence
                            Dossier)
                          </Label>
                          <TextArea
                            id="handoff-notes"
                            placeholder="Example: Alex is out Dec 14–28. Escalate Q4 renewal blockers directly to Legal."
                            value={handoffNotes}
                            onChange={(e) => setHandoffNotes(e.target.value)}
                          />
                          <Inline spread="space-between" alignBlock="center">
                            <Text>
                              {`${selectedTickets.length} ticket${selectedTickets.length === 1 ? '' : 's'} selected · Posts continuity briefs, publishes Confluence Dossier, and logs to Teamwork Graph.`}
                            </Text>
                            <Button
                              appearance="primary"
                              isDisabled={executing || selectedTickets.length === 0}
                              onClick={() => setConfirmOpen(true)}
                            >
                              {executing
                                ? 'Executing Handoff...'
                                : `Review & Execute Handoff (${selectedTickets.length})`}
                            </Button>
                          </Inline>
                        </Stack>
                      </Box>
                    </Stack>
                  )}
                </Stack>
              )}
            </Box>
          </TabPanel>

          {/* Tab 2: Tribal Knowledge Gaps */}
          <TabPanel>
            <Box paddingBlockStart="space.200">
              {!preview ? (
                <Text>Run an analysis first to inspect tribal knowledge gaps.</Text>
              ) : preview.gaps.length === 0 ? (
                <SectionMessage appearance="success" title="No tribal knowledge gaps detected">
                  <Text>
                    Every active high-priority ticket has linked documentation, and no
                    solo-maintained Confluence pages were flagged.
                  </Text>
                </SectionMessage>
              ) : (
                <Stack space="space.150">
                  {preview.gaps.map((gap) => (
                    <Box key={`${gap.kind}-${gap.id}`} xcss={cardRowStyle}>
                      <Stack space="space.050">
                        <Inline space="space.100" alignBlock="center">
                          <Lozenge appearance={gap.severity === 'High' ? 'removed' : 'moved'}>
                            {gap.kind === 'solo_maintained_doc'
                              ? 'Solo Confluence Doc'
                              : 'Undocumented Ticket'}
                          </Lozenge>
                          <Strong>{gap.title}</Strong>
                        </Inline>
                        <Text>{gap.reason}</Text>
                        {gap.url ? (
                          <Link href={gap.url} openNewTab>
                            Open Confluence Page
                          </Link>
                        ) : null}
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              )}
            </Box>
          </TabPanel>

          {/* Tab 3: Handoff History & Audit Log */}
          <TabPanel>
            <Box paddingBlockStart="space.200">
              {history.length === 0 ? (
                <SectionMessage appearance="information" title="No handoffs executed yet">
                  <Text>
                    Executed Handoff Plans are automatically persisted in Forge KVS so managers and
                    Rovo Agents can audit continuity history anytime.
                  </Text>
                </SectionMessage>
              ) : (
                <Stack space="space.150">
                  {history.map((plan) => (
                    <Box key={plan.id} xcss={cardRowStyle}>
                      <Stack space="space.050">
                        <Inline spread="space-between" alignBlock="center">
                          <Inline space="space.100" alignBlock="center">
                            <Strong>{plan.outgoingDisplayName}</Strong>
                            <Lozenge appearance="success">
                              {`${plan.reassignedCount}/${plan.totalTickets} reassigned`}
                            </Lozenge>
                            {plan.twgIngested ? (
                              <Lozenge appearance="inprogress">TWG Logged</Lozenge>
                            ) : null}
                          </Inline>
                          <Text>{plan.executedAt.slice(0, 16).replace('T', ' ')}</Text>
                        </Inline>
                        <Text>
                          {`Scope: ${plan.projectKey ?? 'All Projects'} · High/Critical Risk: ${plan.criticalOrHighRiskCount} · Tribal Gaps: ${plan.tribalKnowledgeGapCount}`}
                        </Text>
                        {plan.confluenceDossierUrl ? (
                          <Link href={plan.confluenceDossierUrl} openNewTab>
                            {plan.confluenceDossierTitle ?? 'Open Confluence Handoff Dossier'}
                          </Link>
                        ) : null}
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              )}
            </Box>
          </TabPanel>
        </Tabs>

        {/* Preview Confirmation Modal */}
        <ModalTransition>
          {confirmOpen && preview ? (
            <Modal onClose={() => setConfirmOpen(false)}>
              <ModalHeader>
                <ModalTitle>Confirm Work Handoff Execution</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Text>
                    You are about to execute a continuity handoff for{' '}
                    <Strong>{preview.outgoingUser.displayName}</Strong> covering{' '}
                    <Strong>{selectedTickets.length} selected Jira commitment(s)</Strong>.
                  </Text>
                  <Text>Baton will automatically:</Text>
                  <Text>• Reassign each selected issue to its confirmed backup owner</Text>
                  <Text>• Post a structured Continuity Brief comment on each issue</Text>
                  <Text>
                    •{' '}
                    {selectedSpaceId
                      ? 'Publish a living Confluence Handoff Dossier page'
                      : 'Record the Handoff Plan in Baton History (no Confluence space selected)'}
                  </Text>
                  <Text>• Log the Handoff Plan entity to Teamwork Graph &amp; Forge KVS</Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={() => setConfirmOpen(false)}>
                  Cancel
                </Button>
                <Button appearance="primary" onClick={handleExecuteHandoff}>
                  Execute Handoff Now
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
