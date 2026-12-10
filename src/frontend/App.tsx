import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  DatePicker,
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
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tag,
  TagGroup,
  Text,
  TextArea,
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
import {
  autoBalanceAssignments,
  computeProjectedWorkloads,
} from '../engine/scoring';
import { BusFactorTab } from './BusFactorTab';
import { ConfluenceBylinePanel } from './ConfluenceBylinePanel';
import { IssueContinuityPanel } from './IssueContinuityPanel';
import { IssueDetailPage } from './IssueDetailPage';
import { openBatonRovoAgent } from './rovoHelper';
import {
  cardRowStyle,
  controlFieldStyle,
  flushPressableStyle,
  kpiDangerStyle,
  kpiInfoStyle,
  kpiNeutralStyle,
  kpiWarningStyle,
  riskAppearance,
  sectionBoxStyle,
  studioContainerStyle,
  tabPanelContentStyle,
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

type FilterMode = 'all' | 'high_risk' | 'tribal_gaps';

function compactFactorLabel(label: string): string {
  return label
    .replace('No linked Confluence spec (tribal knowledge risk)', 'No Confluence Doc')
    .replace('Cross-team stakeholder visibility', 'Cross-Team')
    .replace(/blocker dependency links?/i, (m) => (m.endsWith('s') ? 'Blockers' : 'Blocker'));
}

function getDaysUntilIsoDate(isoDate?: string): number | null {
  if (!isoDate) return null;
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const targetUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((targetUtc - todayUtc) / (1000 * 60 * 60 * 24));
}

export const App: React.FC = () => {
  const productContext = useProductContext();
  const extension = productContext?.extension as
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

  const [filterMode, setFilterMode] = useState<FilterMode>('all');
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
  const [reclaimBanner, setReclaimBanner] = useState<{
    appearance: 'success' | 'warning';
    message: string;
  } | null>(null);
  const [rollbackTargetPlan, setRollbackTargetPlan] = useState<ExecutedHandoffPlan | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackBanner, setRollbackBanner] = useState<{
    appearance: 'success' | 'warning';
    message: string;
  } | null>(null);
  const [activeTab, setActiveTab] = useState<number>(0);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedBusFactorMember, setSelectedBusFactorMember] =
    useState<BusFactorMemberRow | null>(null);
  const analysisRequestIdRef = useRef(0);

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
        projectKey: selectedProjectKey || undefined,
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
        runAnalysis(preview.outgoingUser.accountId, selectedProjectKey, true),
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
          void runAnalysis(selectedUserId, selectedProjectKey, true);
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
            label: `${idx === 0 ? '★ ' : ''}${c.displayName} (Score ${c.score} · WIP ${c.currentWip})`,
            value: c.accountId,
          }))
        : (preview?.availableTeammates ?? []).map((u) => ({
            label: u.displayName,
            value: u.accountId,
          }))
    );

    const selectedAssignee = assignments[t.issue.key] ?? '';
    const selectedOption = candidateOptions.find((o) => o.value === selectedAssignee);
    const projectedLoad = selectedAssignee
      ? projectedWorkloadByAccountId[selectedAssignee]
      : undefined;
    const isTicketSelected = Boolean(selectedKeys[t.issue.key]);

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
            <Pressable
              xcss={flushPressableStyle}
              onClick={() => setSelectedIssueKey(t.issue.key)}
            >
              <Stack space="space.050" alignInline="start">
                <Inline space="space.100" alignBlock="center">
                  <Strong>{t.issue.key}</Strong>
                  <Lozenge>{t.issue.status}</Lozenge>
                </Inline>
                <Text>{t.issue.summary}</Text>
              </Stack>
            </Pressable>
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
                appearance={t.riskScore >= 50 ? 'default' : 'success'}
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
            <Stack space="space.050">
              <Select
                options={candidateOptions}
                value={selectedOption}
                placeholder="Select backup owner"
                onChange={(opt) => {
                  if (opt && typeof opt.value === 'string') {
                    setAssignments((prev) => ({ ...prev, [t.issue.key]: opt.value }));
                    setAutoBalanceMessage(null);
                  }
                }}
              />
              {isTicketSelected && projectedLoad ? (
                projectedLoad.isOverloaded ? (
                  <Inline space="space.050" alignBlock="center">
                    <Lozenge appearance="removed" isBold>
                      {`Overload Risk · ${projectedLoad.projectedWip} WIP`}
                    </Lozenge>
                    {projectedLoad.assignedHighRiskCount >= 3 ? (
                      <Lozenge appearance="moved">
                        {`${projectedLoad.assignedHighRiskCount} High/Crit`}
                      </Lozenge>
                    ) : null}
                  </Inline>
                ) : (
                  <Text>
                    {`Projected WIP: ${projectedLoad.projectedWip} (+${projectedLoad.assignedCount})`}
                  </Text>
                )
              ) : null}
            </Stack>
          ),
        },
      ],
    };
  });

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
            <Box xcss={tabPanelContentStyle}>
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
                            <Button
                              appearance="default"
                              isDisabled={
                                selectedTickets.length === 0 || preview.availableTeammates.length <= 1
                              }
                              onClick={handleAutoBalanceWorkload}
                            >
                              Auto-Balance Workload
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

                  {overloadedBackups.length > 0 ? (
                    <SectionMessage
                      appearance="warning"
                      title={`Backup Overload Guardrail — ${overloadedBackups.length} teammate${overloadedBackups.length === 1 ? '' : 's'} at SPOF risk`}
                    >
                      <Stack space="space.100">
                        <Text>
                          {overloadedBackups
                            .map(
                              (b) =>
                                `${b.displayName} (${b.overloadReasons.join(', ')})`
                            )
                            .join(' · ')}
                        </Text>
                        {preview.availableTeammates.length > 1 ? (
                          <Inline space="space.100" alignBlock="center">
                            <Text>
                              Reassign some tickets or let Baton balance workload automatically:
                            </Text>
                            <Button appearance="default" onClick={handleAutoBalanceWorkload}>
                              Auto-Balance Workload
                            </Button>
                          </Inline>
                        ) : null}
                      </Stack>
                    </SectionMessage>
                  ) : null}

                  {autoBalanceMessage ? (
                    <SectionMessage appearance="information" title="Workload Auto-Balanced">
                      <Text>{autoBalanceMessage}</Text>
                    </SectionMessage>
                  ) : null}

                  {executionResult ? (
                    <SectionMessage
                      appearance="success"
                      title={`Handoff Executed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets updated`}
                    >
                      <Stack space="space.100">
                        <Text>
                          {executionResult.twgIngested
                            ? `Continuity briefs were posted to each Jira issue, backed by Teamwork Graph signals (${executionResult.twgEntityId}), and the Handoff Plan was saved to Baton History.`
                            : 'Continuity briefs were posted to each Jira issue and the Handoff Plan was saved to Baton History.'}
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
                          <Inline space="space.200" grow="fill">
                            <Box xcss={controlFieldStyle}>
                              <Label labelFor="leave-start-date">Leave Start Date (optional)</Label>
                              <DatePicker
                                id="leave-start-date"
                                placeholder="YYYY-MM-DD"
                                value={leaveStartDate}
                                onChange={(val) => setLeaveStartDate(val)}
                              />
                            </Box>
                            <Box xcss={controlFieldStyle}>
                              <Label labelFor="return-date">Return Date (optional)</Label>
                              <DatePicker
                                id="return-date"
                                placeholder="YYYY-MM-DD"
                                minDate={leaveStartDate || undefined}
                                value={returnDate}
                                onChange={(val) => setReturnDate(val)}
                              />
                            </Box>
                          </Inline>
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
              onRemediated={() => runAnalysis(selectedUserId, selectedProjectKey)}
              onSelectIssue={(key) => setSelectedIssueKey(key)}
            />
          </TabPanel>

          {/* Tab 4: Handoff History & Audit Log */}
          <TabPanel>
            <Box xcss={tabPanelContentStyle}>
              <Stack space="space.200">
                {reclaimBanner ? (
                  <SectionMessage
                    appearance={reclaimBanner.appearance}
                    title={
                      reclaimBanner.appearance === 'warning'
                        ? 'Return-to-Work Reclaim Partially Completed'
                        : 'Return-to-Work Reclaim Complete'
                    }
                  >
                    <Text>{reclaimBanner.message}</Text>
                  </SectionMessage>
                ) : null}

                {rollbackBanner ? (
                  <SectionMessage
                    appearance={rollbackBanner.appearance}
                    title={
                      rollbackBanner.appearance === 'warning'
                        ? 'Handoff Rollback Partially Completed'
                        : 'Handoff Rollback Complete'
                    }
                  >
                    <Text>{rollbackBanner.message}</Text>
                  </SectionMessage>
                ) : null}

                {history.length === 0 ? (
                  <SectionMessage appearance="information" title="No handoffs executed yet">
                    <Text>
                      Executed Handoff Plans are automatically persisted in Forge KVS so managers
                      and Rovo Agents can audit continuity history anytime.
                    </Text>
                  </SectionMessage>
                ) : (
                  <Stack space="space.150">
                    {history.map((plan) => {
                      const totalHandedOff =
                        plan.tickets.filter((t) => t.reassigned).length || plan.reassignedCount;
                      const acknowledgedCount = Object.keys(plan.acknowledgments ?? {}).length;
                      const isRolledBack = Boolean(plan.rolledBackAt);

                      return (
                        <Box key={plan.id} xcss={cardRowStyle}>
                          <Stack space="space.100">
                            <Inline spread="space-between" alignBlock="center">
                              <Inline space="space.100" alignBlock="center">
                                <Strong>{plan.outgoingDisplayName}</Strong>
                                <Lozenge appearance="success">
                                  {`${plan.reassignedCount}/${plan.totalTickets} reassigned`}
                                </Lozenge>
                                {!isRolledBack && totalHandedOff > 0 ? (
                                  <Lozenge
                                    appearance={
                                      acknowledgedCount >= totalHandedOff
                                        ? 'success'
                                        : acknowledgedCount > 0
                                          ? 'inprogress'
                                          : 'default'
                                    }
                                  >
                                    {`${acknowledgedCount}/${totalHandedOff} acknowledged`}
                                  </Lozenge>
                                ) : null}
                                {plan.twgIngested ? (
                                  <Lozenge appearance="inprogress">TWG Enriched</Lozenge>
                                ) : null}
                                {plan.reclaimedAt ? (
                                  <Lozenge appearance="moved">Reclaimed</Lozenge>
                                ) : null}
                                {isRolledBack ? (
                                  <Lozenge appearance="removed" isBold>
                                    Rolled back
                                  </Lozenge>
                                ) : null}
                              </Inline>
                              <Inline space="space.100" alignBlock="center">
                                <Text>{plan.executedAt.slice(0, 16).replace('T', ' ')}</Text>
                                {!isRolledBack ? (
                                  <ButtonGroup>
                                    <Button
                                      appearance="default"
                                      isDisabled={welcomeBackLoading}
                                      onClick={() => handleOpenWelcomeBack(plan.id)}
                                    >
                                      {welcomeBackLoading
                                        ? 'Loading Diff...'
                                        : 'Welcome Back & Reclaim'}
                                    </Button>
                                    {!plan.reclaimedAt && plan.reassignedCount > 0 ? (
                                      <Button
                                        appearance="subtle"
                                        isDisabled={rollingBack}
                                        onClick={() => setRollbackTargetPlan(plan)}
                                      >
                                        Rollback
                                      </Button>
                                    ) : null}
                                  </ButtonGroup>
                                ) : null}
                              </Inline>
                            </Inline>
                            <Text>
                              {`Scope: ${plan.projectKey ?? 'All Projects'} · High/Critical Risk: ${plan.criticalOrHighRiskCount} · Tribal Gaps: ${plan.tribalKnowledgeGapCount}${plan.leaveStartDate || plan.returnDate ? ` · Leave: ${plan.leaveStartDate ?? 'TBD'} → ${plan.returnDate ?? 'TBD'}` : ''}`}
                            </Text>
                            {isRolledBack && plan.rolledBackAt ? (
                              <Text>
                                {`Rolled back on ${plan.rolledBackAt.slice(0, 16).replace('T', ' ')}${plan.rolledBackByDisplayName ? ` by ${plan.rolledBackByDisplayName}` : ''}.`}
                              </Text>
                            ) : null}
                            {plan.confluenceDossierUrl ? (
                              <Link href={plan.confluenceDossierUrl} openNewTab>
                                {plan.confluenceDossierTitle ?? 'Open Confluence Handoff Dossier'}
                              </Link>
                            ) : null}
                          </Stack>
                        </Box>
                      );
                    })}
                  </Stack>
                )}
              </Stack>
            </Box>
          </TabPanel>
        </Tabs>

        {/* Welcome Back "While You Were Out" Diff Modal */}
        <ModalTransition>
          {welcomeBackDiff ? (
            <Modal onClose={() => setWelcomeBackDiff(null)}>
              <ModalHeader>
                <ModalTitle>
                  Welcome Back — {welcomeBackDiff.outgoingDisplayName}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  <SectionMessage
                    appearance="discovery"
                    title={`While You Were Out: ${welcomeBackDiff.resolvedCount} resolved · ${welcomeBackDiff.stillOpenCount} still open · ${welcomeBackDiff.totalNewComments} new comment(s)`}
                  >
                    <Text>
                      Live status diff since handoff on{' '}
                      {welcomeBackDiff.executedAt.slice(0, 16).replace('T', ' ')}.
                    </Text>
                  </SectionMessage>
                  {welcomeBackDiff.tickets.map((t) => (
                    <Box key={t.issueKey} xcss={cardRowStyle}>
                      <Stack space="space.050">
                        <Inline spread="space-between" alignBlock="center">
                          <Inline space="space.100" alignBlock="center">
                            <Link href={`/browse/${t.issueKey}`} openNewTab>
                              <Strong>{t.issueKey}</Strong>
                            </Link>
                            <Lozenge appearance={t.isDone ? 'success' : 'inprogress'}>
                              {t.currentStatus}
                            </Lozenge>
                          </Inline>
                          <Text>{`Owner: ${t.currentAssigneeName}`}</Text>
                        </Inline>
                        <Text>{t.summary}</Text>
                        <Text>
                          {t.newCommentsCount > 0
                            ? `${t.newCommentsCount} new comment(s) — Latest: "${t.latestCommentExcerpt ?? ''}"`
                            : 'No new comments since handoff.'}
                        </Text>
                      </Stack>
                    </Box>
                  ))}
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={() => setWelcomeBackDiff(null)}>
                  Close
                </Button>
                <Button
                  appearance="primary"
                  isDisabled={reclaiming || welcomeBackDiff.stillOpenCount === 0}
                  onClick={handleReclaimOpenTickets}
                >
                  {reclaiming
                    ? 'Reclaiming Open Tickets...'
                    : `Reclaim ${welcomeBackDiff.stillOpenCount} Still-Open Ticket(s)`}
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>

        {/* Rovo Fallback Brief Modal (when Rovo Chat sidebar is inactive on a dev site) */}
        <ModalTransition>
          {rovoFallbackOpen ? (
            <Modal onClose={() => setRovoFallbackOpen(false)}>
              <ModalHeader>
                <ModalTitle>Baton Handoff Concierge (Rovo Agent)</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <SectionMessage
                    appearance="information"
                    title="Rovo Chat Sidebar Not Active on This Dev Site"
                  >
                    <Text>
                      The <Strong>Baton Handoff Concierge</Strong> Rovo Agent is deployed in your
                      manifest, but Rovo Chat is not yet enabled on this site. Activate Rovo in{' '}
                      <Strong>admin.atlassian.com → Products → Rovo</Strong> (or open Rovo Chat from
                      the top nav bar) to converse with it directly.
                    </Text>
                  </SectionMessage>
                  <Text>
                    <Strong>Ready-to-Use Rovo Prompt:</Strong>
                  </Text>
                  <Text>{rovoFallbackPrompt}</Text>
                  {preview ? (
                    <Text>
                      {`Current Snapshot: ${preview.totalOpenTickets} open commitments · ${preview.criticalOrHighRiskCount} Critical/High risk · ${preview.tribalKnowledgeGapCount} undocumented tickets · ${preview.soloMaintainedDocCount} solo Confluence docs.`}
                    </Text>
                  ) : null}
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

        {/* Rollback Confirmation Modal */}
        <ModalTransition>
          {rollbackTargetPlan ? (
            <Modal onClose={() => !rollingBack && setRollbackTargetPlan(null)}>
              <ModalHeader>
                <ModalTitle>
                  Confirm Rollback — {rollbackTargetPlan.outgoingDisplayName}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <SectionMessage
                    appearance="warning"
                    title="Revert Jira Reassignments?"
                  >
                    <Text>
                      This will reassign{' '}
                      <Strong>{rollbackTargetPlan.reassignedCount} ticket(s)</Strong> back to{' '}
                      <Strong>{rollbackTargetPlan.outgoingDisplayName}</Strong> and post a
                      rollback audit comment on each reverted issue.
                    </Text>
                  </SectionMessage>
                  <Text>
                    <Strong>Affected issues:</Strong>{' '}
                    {rollbackTargetPlan.tickets
                      .filter((t) => t.reassigned)
                      .map((t) => t.issueKey)
                      .join(', ') || 'None'}
                  </Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button
                  appearance="subtle"
                  isDisabled={rollingBack}
                  onClick={() => setRollbackTargetPlan(null)}
                >
                  Cancel
                </Button>
                <Button
                  appearance="danger"
                  isDisabled={rollingBack}
                  onClick={handleConfirmRollback}
                >
                  {rollingBack ? 'Rolling Back...' : 'Rollback Reassignments'}
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
