import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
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
  useProductContext,
} from '@forge/react';
import {
  BusFactorMemberRow,
  ConfluenceSpaceSummary,
  ExecutedHandoffPlan,
  HandoffPreview,
  JiraProjectSummary,
  JiraUser,
  ReclaimResult,
  RollbackResult,
  SeedScenarioResult,
  WelcomeBackDiff,
} from '../engine/types';
import { autoBalanceAssignments, computeProjectedWorkloads } from '../engine/scoring';
import { BusFactorTab } from './BusFactorTab';
import { ConfluenceBylinePanel } from './ConfluenceBylinePanel';
import {
  HandoffHistoryModals,
  HandoffHistoryTab,
  StatusBanner,
} from './HandoffHistoryTab';
import { HandoffPreviewTab, PreviewFilterMode } from './HandoffPreviewTab';
import { IssueContinuityPanel } from './IssueContinuityPanel';
import { IssueDetailPage } from './IssueDetailPage';
import { openBatonRovoAgent } from './rovoHelper';
import { RovoFallbackModal } from './RovoFallbackModal';
import {
  controlFieldStyle,
  sectionBoxStyle,
  studioContainerStyle,
} from './styles';
import { TribalGapsTab } from './TribalGapsTab';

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

function getDaysUntilIsoDate(isoDate?: string): number | null {
  if (!isoDate) return null;
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const targetLocal = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const now = new Date();
  const todayLocal = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((targetLocal - todayLocal) / (1000 * 60 * 60 * 24));
}

export const App: React.FC = () => {
  const productContext = useProductContext();
  if (!productContext) {
    return (
      <Box padding="space.200">
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" />
          <Text>Loading Baton...</Text>
        </Inline>
      </Box>
    );
  }

  const extension = productContext.extension as
    | {
        project?: { key?: string };
        issue?: { key?: string };
        content?: { id?: string | number };
      }
    | undefined;
  const contextIssueKey = extension?.issue?.key;
  const contextContentId = extension?.content?.id ? String(extension.content.id) : undefined;
  const contextProjectKey = extension?.project?.key;

  if (contextIssueKey) {
    return <IssueContinuityPanel issueKey={contextIssueKey} />;
  }

  if (contextContentId) {
    return <ConfluenceBylinePanel pageId={contextContentId} />;
  }

  return <HandoffStudio contextProjectKey={contextProjectKey} />;
};

const HandoffStudio: React.FC<{ contextProjectKey?: string }> = ({ contextProjectKey }) => {

  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  const [loadingBootstrap, setLoadingBootstrap] = useState(true);

  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');
  const [handoffNotes, setHandoffNotes] = useState<string>('');
  const [leaveStartDate, setLeaveStartDate] = useState<string>('');
  const [returnDate, setReturnDate] = useState<string>('');

  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  const [filterMode, setFilterMode] = useState<PreviewFilterMode>('all');
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [autoBalanceMessage, setAutoBalanceMessage] = useState<string | null>(null);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutedHandoffPlan | null>(null);

  const [seeding, setSeeding] = useState(false);
  const [seedMessage, setSeedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [history, setHistory] = useState<ExecutedHandoffPlan[]>([]);

  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);
  const [rovoFallbackPrompt, setRovoFallbackPrompt] = useState('');

  const [welcomeBackLoading, setWelcomeBackLoading] = useState(false);
  const [welcomeBackDiff, setWelcomeBackDiff] = useState<WelcomeBackDiff | null>(null);
  const [reclaiming, setReclaiming] = useState(false);
  const [reclaimBanner, setReclaimBanner] = useState<StatusBanner | null>(null);
  const [rollbackTargetPlan, setRollbackTargetPlan] = useState<ExecutedHandoffPlan | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackBanner, setRollbackBanner] = useState<StatusBanner | null>(null);
  const [activeTab, setActiveTab] = useState<number>(0);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedBusFactorMember, setSelectedBusFactorMember] =
    useState<BusFactorMemberRow | null>(null);
  const bootstrapRequestIdRef = useRef(0);
  const analysisRequestIdRef = useRef(0);
  const usersRequestIdRef = useRef(0);

  const refreshProjectUsers = async (projectScope: string) => {
    const reqId = ++usersRequestIdRef.current;
    try {
      const fetched = await invoke<JiraUser[]>('listUsers', {
        projectKey: projectScope || undefined,
      });
      if (reqId !== usersRequestIdRef.current) return;
      setBootstrap((prev) => {
        if (!prev) return prev;
        const uniqueUsers = new Map<string, JiraUser>();
        uniqueUsers.set(prev.currentUser.accountId, prev.currentUser);
        for (const u of fetched) {
          if (u.accountId) uniqueUsers.set(u.accountId, u);
        }
        return { ...prev, users: Array.from(uniqueUsers.values()) };
      });
    } catch {
      // Keep existing user list if refresh fails
    }
  };

  const loadBootstrap = async (projectScope?: string) => {
    const reqId = ++bootstrapRequestIdRef.current;
    setLoadingBootstrap(true);
    setErrorMessage(null);
    try {
      const data = await invoke<BootstrapData>('getBootstrap', {
        projectKey: projectScope || undefined,
      });
      if (reqId !== bootstrapRequestIdRef.current) return;
      setBootstrap(data);
      setHistory(data.history ?? []);
      setSelectedUserId((prev) => prev || data.currentUser.accountId);
      setSelectedProjectKey((prev) => prev || projectScope || '');
      if (data.confluenceSpaces.length > 0) {
        setSelectedSpaceId((prev) => prev || data.confluenceSpaces[0].id);
      }
    } catch (err) {
      if (reqId !== bootstrapRequestIdRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : 'Failed to initialize Baton Studio.');
    } finally {
      if (reqId === bootstrapRequestIdRef.current) {
        setLoadingBootstrap(false);
      }
    }
  };

  useEffect(() => {
    void loadBootstrap(contextProjectKey);
  }, [contextProjectKey]);

  const runAnalysis = async (
    accountIdOverride?: string,
    projectKeyOverride?: string,
    preserveExecutionBanner = false
  ) => {
    const targetUser = accountIdOverride ?? selectedUserId;
    const targetProject = projectKeyOverride ?? selectedProjectKey;
    if (!targetUser) return;

    const reqId = ++analysisRequestIdRef.current;
    setAnalyzing(true);
    setErrorMessage(null);
    if (!preserveExecutionBanner) {
      setExecutionResult(null);
    }
    try {
      const result = await invoke<HandoffPreview>('analyzeHandoff', {
        accountId: targetUser,
        projectKey: targetProject || undefined,
      });
      if (reqId !== analysisRequestIdRef.current) return;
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
      setAutoBalanceMessage(null);
      setFilterMode('all');
    } catch (err) {
      if (reqId !== analysisRequestIdRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze handoff context.');
    } finally {
      if (reqId === analysisRequestIdRef.current) {
        setAnalyzing(false);
      }
    }
  };

  const selectedTickets = useMemo(() => {
    if (!preview) return [];
    return preview.tickets.filter((t) => selectedKeys[t.issue.key] && Boolean(assignments[t.issue.key]));
  }, [preview, selectedKeys, assignments]);

  const selectedKeyList = useMemo(
    () =>
      preview
        ? preview.tickets.filter((t) => selectedKeys[t.issue.key]).map((t) => t.issue.key)
        : [],
    [preview, selectedKeys]
  );

  const projectedWorkloadByAccountId = useMemo(() => {
    if (!preview) return {};
    return computeProjectedWorkloads(
      preview.tickets,
      assignments,
      selectedKeyList,
      preview.availableTeammates
    );
  }, [preview, assignments, selectedKeyList]);

  const overloadedBackups = useMemo(
    () =>
      Object.values(projectedWorkloadByAccountId).filter(
        (entry) => entry.assignedCount > 0 && entry.isOverloaded
      ),
    [projectedWorkloadByAccountId]
  );

  const handleAutoBalanceWorkload = () => {
    if (!preview || selectedKeyList.length === 0) return;

    const balanced = autoBalanceAssignments(
      preview.tickets,
      selectedKeyList,
      preview.availableTeammates
    );

    let reassignedDiffCount = 0;
    const nextAssignments: Record<string, string> = { ...assignments };
    for (const [issueKey, accountId] of Object.entries(balanced)) {
      if (nextAssignments[issueKey] !== accountId) {
        reassignedDiffCount += 1;
      }
      nextAssignments[issueKey] = accountId;
    }

    setAssignments(nextAssignments);
    const distinctOwners = new Set(Object.values(balanced).filter(Boolean));
    setAutoBalanceMessage(
      reassignedDiffCount > 0
        ? `Auto-balanced ${selectedKeyList.length} selected ticket(s) across ${distinctOwners.size} teammate(s) (${reassignedDiffCount} updated) to reduce peak WIP while preserving familiarity.`
        : `Workload is already optimally balanced across ${distinctOwners.size} qualified teammate(s).`
    );
  };

  const activeHandoffBannerPlans = useMemo(() => {
    const active = history.filter(
      (plan) => !plan.rolledBackAt && !plan.reclaimedAt && plan.reassignedCount > 0
    );
    const enriched = active.map((plan) => {
      const daysUntilReturn = getDaysUntilIsoDate(plan.returnDate);
      const isReturningSoon = daysUntilReturn !== null && daysUntilReturn <= 7;
      return { plan, daysUntilReturn, isReturningSoon };
    });
    enriched.sort((a, b) => {
      if (a.isReturningSoon !== b.isReturningSoon) return a.isReturningSoon ? -1 : 1;
      if (a.daysUntilReturn !== null && b.daysUntilReturn !== null) {
        return a.daysUntilReturn - b.daysUntilReturn;
      }
      if (a.daysUntilReturn !== null) return -1;
      if (b.daysUntilReturn !== null) return 1;
      return b.plan.executedAt.localeCompare(a.plan.executedAt);
    });
    return enriched;
  }, [history]);

  const returningSoonCount = useMemo(
    () => activeHandoffBannerPlans.filter((entry) => entry.isReturningSoon).length,
    [activeHandoffBannerPlans]
  );

  const readinessRatio = useMemo(() => {
    if (!preview || preview.tickets.length === 0) return 0;
    return selectedTickets.length / preview.tickets.length;
  }, [preview, selectedTickets]);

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
        projectKey: preview.projectKey,
        spaceId: selectedSpaceId || undefined,
        handoffNotes: handoffNotes || undefined,
        leaveStartDate: leaveStartDate || undefined,
        returnDate: returnDate || undefined,
        assignments: chosen,
      });

      setExecutionResult(plan);
      setSelectedKeys({});
      const [refreshedHistory] = await Promise.all([
        invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 }),
        runAnalysis(preview.outgoingUser.accountId, preview.projectKey ?? '', true),
      ]);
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
      if (bootstrap?.currentUser.accountId) {
        setSelectedUserId(bootstrap.currentUser.accountId);
      }
      await runAnalysis(bootstrap?.currentUser.accountId, projectForSeed);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to seed sample scenario.');
    } finally {
      setSeeding(false);
    }
  };

  const handleOpenRovoAgent = async () => {
    const prompt = preview
      ? `Summarize the highest-risk commitments and tribal knowledge gaps for ${preview.outgoingUser.displayName} (accountId: ${preview.outgoingUser.accountId}) and suggest who should take over first.`
      : 'Analyze handoff risks for my open Jira commitments and flag any tribal knowledge gaps.';
    setRovoFallbackPrompt(prompt);
    const opened = await openBatonRovoAgent(prompt);
    if (!opened) {
      setRovoFallbackOpen(true);
    }
  };

  const handleOpenWelcomeBack = async (planId: string) => {
    setWelcomeBackLoading(true);
    setErrorMessage(null);
    setReclaimBanner(null);
    try {
      const diff = await invoke<WelcomeBackDiff>('getWelcomeBackDiff', { planId });
      setWelcomeBackDiff(diff);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to load Welcome Back diff for this plan.'
      );
    } finally {
      setWelcomeBackLoading(false);
    }
  };

  const handleReclaimOpenTickets = async () => {
    if (!welcomeBackDiff) return;
    setReclaiming(true);
    setErrorMessage(null);
    try {
      const res = await invoke<ReclaimResult>('reclaimTickets', {
        planId: welcomeBackDiff.planId,
      });
      if (res.failedKeys.length > 0) {
        setReclaimBanner({
          appearance: 'warning',
          message: `Reclaimed ${res.reclaimedKeys.length} ticket(s) (${res.reclaimedKeys.join(', ') || 'none'}), but ${res.failedKeys.length} ticket(s) failed (${res.failedKeys.join(', ')}). Check Jira permissions and retry.`,
        });
      } else {
        setReclaimBanner({
          appearance: 'success',
          message: `Welcome back! Reclaimed ${res.reclaimedKeys.length} open ticket(s) (${res.reclaimedKeys.join(', ') || 'none'}) and posted welcome-back continuity comments.`,
        });
      }
      setWelcomeBackDiff(null);
      const refreshedHistory = await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 });
      setHistory(refreshedHistory);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to reclaim tickets.');
    } finally {
      setReclaiming(false);
    }
  };

  const handleConfirmRollback = async () => {
    if (!rollbackTargetPlan) return;
    const targetPlan = rollbackTargetPlan;
    setRollingBack(true);
    setErrorMessage(null);
    setRollbackBanner(null);
    try {
      const res = await invoke<RollbackResult>('rollbackHandoff', {
        planId: targetPlan.id,
      });
      if (res.partial || res.failedKeys.length > 0) {
        setRollbackBanner({
          appearance: 'warning',
          message: `Rolled back ${res.revertedKeys.length} ticket(s) (${res.revertedKeys.join(', ') || 'none'}) back to ${targetPlan.outgoingDisplayName}, but ${res.failedKeys.length} failed (${res.failedKeys.map((f) => f.issueKey).join(', ')}).`,
        });
      } else {
        setRollbackBanner({
          appearance: 'success',
          message: `Rolled back ${res.revertedKeys.length} ticket(s) (${res.revertedKeys.join(', ') || 'none'}) back to ${targetPlan.outgoingDisplayName} and posted rollback audit comments.`,
        });
      }
      setRollbackTargetPlan(null);
      const refreshedHistory = await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 });
      setHistory(refreshedHistory);
      if (preview && preview.outgoingUser.accountId === targetPlan.outgoingAccountId) {
        void runAnalysis(preview.outgoingUser.accountId, selectedProjectKey, true);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to roll back handoff plan.');
    } finally {
      setRollingBack(false);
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

  if (selectedIssueKey) {
    return (
      <IssueDetailPage
        issueKey={selectedIssueKey}
        selectedSpaceId={selectedSpaceId}
        users={bootstrap?.users ?? []}
        onBack={() => setSelectedIssueKey(null)}
        onSelectIssue={(key) => setSelectedIssueKey(key)}
        onMutated={() => {
          void runAnalysis(
            preview?.outgoingUser.accountId ?? selectedUserId,
            preview ? (preview.projectKey ?? '') : selectedProjectKey,
            true
          );
        }}
      />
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

  return (
    <Box xcss={studioContainerStyle}>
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

        {activeHandoffBannerPlans.length > 0 ? (
          <SectionMessage
            appearance={returningSoonCount > 0 ? 'warning' : 'discovery'}
            title={
              returningSoonCount > 0
                ? `Returning Soon — ${returningSoonCount} active handoff${returningSoonCount === 1 ? '' : 's'} approaching return date`
                : `Active Handoffs — ${activeHandoffBannerPlans.length} un-reclaimed handoff plan${activeHandoffBannerPlans.length === 1 ? '' : 's'}`
            }
          >
            <Stack space="space.100">
              {activeHandoffBannerPlans.slice(0, 3).map(({ plan, daysUntilReturn }) => {
                const returnLabel =
                  daysUntilReturn === null
                    ? `Handed off ${plan.executedAt.slice(0, 10)}`
                    : daysUntilReturn < 0
                      ? `Return overdue (${plan.returnDate})`
                      : daysUntilReturn === 0
                        ? `Returning today (${plan.returnDate})`
                        : `Returns in ${daysUntilReturn}d (${plan.returnDate})`;
                return (
                  <Inline key={plan.id} spread="space-between" alignBlock="center">
                    <Text>
                      <Strong>{plan.outgoingDisplayName}</Strong>
                      {` · ${plan.reassignedCount} ticket${plan.reassignedCount === 1 ? '' : 's'} · ${returnLabel}`}
                    </Text>
                    <Button
                      appearance="default"
                      isDisabled={welcomeBackLoading}
                      onClick={() => handleOpenWelcomeBack(plan.id)}
                    >
                      {welcomeBackLoading ? 'Loading...' : 'Welcome Back Catch-Up'}
                    </Button>
                  </Inline>
                );
              })}
              {activeHandoffBannerPlans.length > 3 ? (
                <Inline space="space.100" alignBlock="center">
                  <Text>
                    {`+${activeHandoffBannerPlans.length - 3} more active handoff plan(s) in History.`}
                  </Text>
                  <Button appearance="subtle" onClick={() => setActiveTab(3)}>
                    View All in History
                  </Button>
                </Inline>
              ) : null}
            </Stack>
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
                  if (opt && typeof opt.value === 'string') {
                    setSelectedProjectKey(opt.value);
                    setSelectedBusFactorMember(null);
                    void refreshProjectUsers(opt.value);
                  }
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

        {/* Tabs: Preview, Bus Factor Radar, Tribal Knowledge Gaps, History */}
        <Tabs id="baton-studio-tabs" selected={activeTab} onChange={(idx) => setActiveTab(idx)}>
          <TabList>
            <Tab>
              Handoff Preview{' '}
              {preview ? <Badge appearance="primary">{preview.totalOpenTickets}</Badge> : null}
            </Tab>
            <Tab>Bus Factor Radar</Tab>
            <Tab>
              Knowledge Gaps{' '}
              {preview ? <Badge appearance="important">{preview.gaps.length}</Badge> : null}
            </Tab>
            <Tab>
              Handoff History <Badge>{history.length}</Badge>
            </Tab>
          </TabList>

          {/* Tab 1: Preview-then-Apply */}
          <TabPanel>
            <HandoffPreviewTab
              analyzing={analyzing}
              preview={preview}
              filterMode={filterMode}
              filteredTickets={filteredTickets}
              selectedTickets={selectedTickets}
              selectedKeys={selectedKeys}
              assignments={assignments}
              projectedWorkloadByAccountId={projectedWorkloadByAccountId}
              overloadedBackups={overloadedBackups}
              readinessRatio={readinessRatio}
              autoBalanceMessage={autoBalanceMessage}
              executionResult={executionResult}
              executing={executing}
              leaveStartDate={leaveStartDate}
              returnDate={returnDate}
              handoffNotes={handoffNotes}
              onFilterChange={setFilterMode}
              onToggleTicket={(issueKey, checked) =>
                setSelectedKeys((prev) => ({ ...prev, [issueKey]: checked }))
              }
              onChangeAssignment={(issueKey, accountId) => {
                setAssignments((prev) => ({ ...prev, [issueKey]: accountId }));
                setAutoBalanceMessage(null);
              }}
              onAutoBalance={handleAutoBalanceWorkload}
              onSelectIssue={(key) => setSelectedIssueKey(key)}
              onChangeLeaveStartDate={setLeaveStartDate}
              onChangeReturnDate={setReturnDate}
              onChangeHandoffNotes={setHandoffNotes}
              onOpenConfirm={() => setConfirmOpen(true)}
            />
          </TabPanel>

          {/* Tab 2: Proactive Bus Factor Radar */}
          <TabPanel>
            <BusFactorTab
              projectKey={selectedProjectKey}
              projects={bootstrap?.projects ?? []}
              users={bootstrap?.users ?? []}
              selectedMember={selectedBusFactorMember}
              onSelectMember={setSelectedBusFactorMember}
              onPrepHandoff={(accountId) => {
                setSelectedBusFactorMember(null);
                setSelectedUserId(accountId);
                setActiveTab(0);
                runAnalysis(accountId, selectedProjectKey);
              }}
              onSelectIssue={(key) => setSelectedIssueKey(key)}
            />
          </TabPanel>

          {/* Tab 3: Knowledge Gap Remediation Workbench */}
          <TabPanel>
            <TribalGapsTab
              preview={preview}
              selectedSpaceId={selectedSpaceId}
              confluenceSpaces={bootstrap?.confluenceSpaces ?? []}
              projectKey={selectedProjectKey}
              projects={bootstrap?.projects ?? []}
              users={bootstrap?.users ?? []}
              onRemediated={() =>
                runAnalysis(
                  preview?.outgoingUser.accountId ?? selectedUserId,
                  preview ? (preview.projectKey ?? '') : selectedProjectKey
                )
              }
              onSelectIssue={(key) => setSelectedIssueKey(key)}
            />
          </TabPanel>

          {/* Tab 4: Handoff History & Audit Log */}
          <TabPanel>
            <HandoffHistoryTab
              history={history}
              welcomeBackLoading={welcomeBackLoading}
              rollingBack={rollingBack}
              reclaimBanner={reclaimBanner}
              rollbackBanner={rollbackBanner}
              onOpenWelcomeBack={handleOpenWelcomeBack}
              onSelectRollback={setRollbackTargetPlan}
            />
          </TabPanel>
        </Tabs>

        <HandoffHistoryModals
          welcomeBackDiff={welcomeBackDiff}
          reclaiming={reclaiming}
          onCloseWelcomeBack={() => setWelcomeBackDiff(null)}
          onReclaimOpenTickets={handleReclaimOpenTickets}
          rollbackTargetPlan={rollbackTargetPlan}
          rollingBack={rollingBack}
          onCloseRollback={() => setRollbackTargetPlan(null)}
          onConfirmRollback={handleConfirmRollback}
        />

        <RovoFallbackModal
          isOpen={rovoFallbackOpen}
          title="Baton Handoff Concierge (Rovo Agent)"
          onClose={() => setRovoFallbackOpen(false)}
          infoTitle="Rovo Chat Sidebar Not Active on This Dev Site"
          infoBody={
            <Text>
              The <Strong>Baton Handoff Concierge</Strong> Rovo Agent is deployed in your manifest,
              but Rovo Chat is not yet enabled on this site. Activate Rovo in{' '}
              <Strong>admin.atlassian.com → Products → Rovo</Strong> (or open Rovo Chat from the top
              nav bar) to converse with it directly.
            </Text>
          }
          promptLabel="Ready-to-Use Rovo Prompt:"
          content={rovoFallbackPrompt}
          footerNote={
            preview
              ? `Current Snapshot: ${preview.totalOpenTickets} open commitments · ${preview.criticalOrHighRiskCount} Critical/High risk · ${preview.tribalKnowledgeGapCount} undocumented tickets · ${preview.soloMaintainedDocCount} solo Confluence docs.`
              : undefined
          }
        />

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
                  {leaveStartDate || returnDate ? (
                    <Text>
                      Leave Window:{' '}
                      <Strong>{`${leaveStartDate || 'Immediate'} → ${returnDate || 'TBD'}`}</Strong>
                    </Text>
                  ) : null}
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
