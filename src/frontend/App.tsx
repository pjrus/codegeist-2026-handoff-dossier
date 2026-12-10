import React, { useEffect, useState } from 'react';
import { invoke, rovo } from '@forge/bridge';
import {
  Badge,
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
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

const cardStyle = xcss({
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

const sectionBoxStyle = xcss({
  padding: 'space.200',
  backgroundColor: 'elevation.surface',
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

  const [assignments, setAssignments] = useState<Record<string, string>>({});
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
      for (const ticket of result.tickets) {
        if (ticket.defaultReplacementAccountId) {
          initialAssignments[ticket.issue.key] = ticket.defaultReplacementAccountId;
        }
      }
      setAssignments(initialAssignments);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze handoff context.');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleExecuteHandoff = async () => {
    if (!preview) return;
    setExecuting(true);
    setErrorMessage(null);
    try {
      const teammateNameById = new Map(
        preview.availableTeammates.map((u) => [u.accountId, u.displayName])
      );
      const selectedAssignments = preview.tickets
        .filter((t) => Boolean(assignments[t.issue.key]))
        .map((t) => ({
          issueKey: t.issue.key,
          newAssigneeAccountId: assignments[t.issue.key],
          newAssigneeDisplayName: teammateNameById.get(assignments[t.issue.key]),
        }));

      const plan = await invoke<ExecutedHandoffPlan>('executeHandoff', {
        outgoingAccountId: preview.outgoingUser.accountId,
        projectKey: selectedProjectKey || undefined,
        spaceId: selectedSpaceId || undefined,
        handoffNotes: handoffNotes || undefined,
        assignments: selectedAssignments,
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
      { key: 'issue', content: 'Issue & Commitment' },
      { key: 'risk', content: 'Handoff Risk' },
      { key: 'signals', content: 'Context & Doc Coverage' },
      { key: 'owner', content: 'Recommended Backup Owner' },
    ],
  };

  const ticketTableRows = (preview?.tickets ?? []).map((t) => {
    const candidateOptions: SelectOption[] = (
      t.recommendedReplacements.length > 0
        ? t.recommendedReplacements.map((c, idx) => ({
            label: `${idx === 0 ? '★ ' : ''}${c.displayName} (Score ${c.score} · ${c.reasons[0] ?? 'Available'})`,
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
          key: `${t.issue.key}-summary`,
          content: (
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center">
                <Strong>{t.issue.key}</Strong>
                <Lozenge>{t.issue.status}</Lozenge>
              </Inline>
              <Text>{t.issue.summary}</Text>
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
              <Text>{t.riskFactors.map((f) => f.label).join(' · ')}</Text>
            </Stack>
          ),
        },
        {
          key: `${t.issue.key}-docs`,
          content: (
            <Stack space="space.050">
              {t.hasTribalKnowledgeGap ? (
                <Lozenge appearance="removed">Tribal Knowledge Gap</Lozenge>
              ) : (
                <Lozenge appearance="success">
                  {`${t.linkedPages.length} Linked Doc${t.linkedPages.length === 1 ? '' : 's'}`}
                </Lozenge>
              )}
              {t.issue.dueDate ? <Text>{`Due: ${t.issue.dueDate}`}</Text> : null}
            </Stack>
          ),
        },
        {
          key: `${t.issue.key}-owner`,
          content:
            candidateOptions.length > 0 ? (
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
            ) : (
              <Text>No other assignable users found</Text>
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
          <Inline space="space.100">
            <Button appearance="subtle" isDisabled={seeding} onClick={handleSeedScenario}>
              {seeding ? 'Seeding Sample Data...' : 'Seed Sample Scenario'}
            </Button>
            <Button appearance="primary" onClick={handleOpenRovoAgent}>
              Ask Baton Rovo Agent
            </Button>
          </Inline>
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
          <Stack space="space.200">
            <Inline space="space.200" alignBlock="end">
              <Box>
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
              <Box>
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
                <Box>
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
          </Stack>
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
                <Stack space="space.300">
                  {/* KPI Cards */}
                  <Inline space="space.200" spread="space-between">
                    <Box xcss={cardStyle}>
                      <Stack space="space.050">
                        <Text>Open Commitments</Text>
                        <Heading as="h2">{String(preview.totalOpenTickets)}</Heading>
                      </Stack>
                    </Box>
                    <Box xcss={cardStyle}>
                      <Stack space="space.050">
                        <Text>Critical / High Risk</Text>
                        <Heading as="h2">{String(preview.criticalOrHighRiskCount)}</Heading>
                      </Stack>
                    </Box>
                    <Box xcss={cardStyle}>
                      <Stack space="space.050">
                        <Text>Undocumented Tickets</Text>
                        <Heading as="h2">{String(preview.tribalKnowledgeGapCount)}</Heading>
                      </Stack>
                    </Box>
                    <Box xcss={cardStyle}>
                      <Stack space="space.050">
                        <Text>Solo-Maintained Docs</Text>
                        <Heading as="h2">{String(preview.soloMaintainedDocCount)}</Heading>
                      </Stack>
                    </Box>
                  </Inline>

                  {executionResult ? (
                    <SectionMessage
                      appearance="success"
                      title={`Handoff Executed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets reassigned`}
                    >
                      <Stack space="space.100">
                        <Text>
                          Continuity briefs were posted to each reassigned Jira issue, and the
                          Handoff Plan was recorded in Baton History &amp; Teamwork Graph metadata
                          ({executionResult.twgEntityId}).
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
                        emptyView={<Text>No open issues to hand off.</Text>}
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
                          <Inline space="space.150" alignBlock="center">
                            <Button
                              appearance="primary"
                              isDisabled={executing}
                              onClick={handleExecuteHandoff}
                            >
                              {executing
                                ? 'Executing Handoff & Publishing Dossier...'
                                : 'Execute Handoff & Publish Confluence Dossier'}
                            </Button>
                            <Text>
                              Reassigns selected tickets, posts continuity briefs, publishes
                              Confluence Dossier, and logs to Teamwork Graph.
                            </Text>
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
                    <Box key={`${gap.kind}-${gap.id}`} xcss={cardStyle}>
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
                    <Box key={plan.id} xcss={cardStyle}>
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
      </Stack>
    </Box>
  );
};
