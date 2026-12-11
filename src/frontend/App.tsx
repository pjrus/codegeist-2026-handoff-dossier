import React, { useCallback, useEffect, useRef, useState } from 'react';
import { view } from '@forge/bridge';
import { invoke } from './invoke';
import {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Label,
  Link,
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
  JiraProjectSummary,
  JiraUser,
  ResumeHandoffResult,
  RovoHandoffDraft,
  SeedScenarioResult,
} from '../engine/types';
import { BusFactorTab } from './BusFactorTab';
import { ConfluenceBylinePanel } from './ConfluenceBylinePanel';
import { HandoffHistoryModals, HandoffHistoryTab } from './HandoffHistoryTab';
import { HandoffPreviewTab } from './HandoffPreviewTab';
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
import { useHandoffPreview } from './useHandoffPreview';
import { useHistoryLifecycle } from './useHistoryLifecycle';

interface BootstrapData {
  currentUser: JiraUser;
  projects: JiraProjectSummary[];
  users: JiraUser[];
  confluenceAvailable: boolean;
  confluenceSpaces: ConfluenceSpaceSummary[];
  history: ExecutedHandoffPlan[];
  rovoDraft?: RovoHandoffDraft;
  openedDossierId?: string;
  dossierDraft?: { accountId: string; projectKey?: string };
  dossierUnavailable?: boolean;
}

interface SelectOption {
  label: string;
  value: string;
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
  const [resumingPlanId, setResumingPlanId] = useState<string | null>(null);
  const hasOpenedRovoDraft = useRef(false);
  const hasOpenedDossierDraft = useRef(false);

  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');

  const [seeding, setSeeding] = useState(false);
  const [seedMessage, setSeedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [history, setHistory] = useState<ExecutedHandoffPlan[]>([]);

  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);
  const [rovoFallbackPrompt, setRovoFallbackPrompt] = useState('');

  const [activeTab, setActiveTab] = useState<number>(0);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedBusFactorMember, setSelectedBusFactorMember] =
    useState<BusFactorMemberRow | null>(null);
  const bootstrapRequestIdRef = useRef(0);
  const usersRequestIdRef = useRef(0);
  const currentUserIdRef = useRef('');

  const {
    preview,
    analyzing,
    canApply,
    filterMode,
    setFilterMode,
    filteredTickets,
    selectedTickets,
    selectedKeys,
    assignments,
    projectedWorkloadByAccountId,
    overloadedBackups,
    readinessRatio,
    autoBalanceMessage,
    confirmOpen,
    setConfirmOpen,
    executing,
    executionResult,
    handoffNotes,
    setHandoffNotes,
    leaveStartDate,
    setLeaveStartDate,
    returnDate,
    setReturnDate,
    runAnalysis,
    handleAutoBalanceWorkload,
    handleExecuteHandoff,
    handleToggleTicket,
    handleChangeAssignment,
  } = useHandoffPreview({
    selectedUserId,
    selectedProjectKey,
    selectedSpaceId,
    setHistory,
    setErrorMessage,
  });

  useEffect(() => {
    if (!canApply) setConfirmOpen(false);
  }, [canApply, setConfirmOpen]);

  const refreshProjectUsers = async (projectScope: string) => {
    const reqId = ++usersRequestIdRef.current;
    try {
      const fetched = await invoke<JiraUser[]>('listUsers', {
        projectKey: projectScope || undefined,
      });
      if (reqId !== usersRequestIdRef.current) return;
      const currentUserId = currentUserIdRef.current;
      const validIds = new Set(fetched.map((u) => u.accountId).filter(Boolean));
      if (currentUserId) validIds.add(currentUserId);
      setBootstrap((prev) => {
        if (!prev) return prev;
        const uniqueUsers = new Map<string, JiraUser>();
        uniqueUsers.set(prev.currentUser.accountId, prev.currentUser);
        for (const u of fetched) {
          if (u.accountId) uniqueUsers.set(u.accountId, u);
        }
        return { ...prev, users: Array.from(uniqueUsers.values()) };
      });
      setSelectedUserId((prev) => (prev && validIds.has(prev) ? prev : currentUserId));
    } catch {
      // Keep existing user list if refresh fails
    }
  };

  const loadBootstrap = async (projectScope?: string) => {
    const reqId = ++bootstrapRequestIdRef.current;
    setLoadingBootstrap(true);
    setErrorMessage(null);
    try {
      const page = await view.createHistory().catch(() => undefined);
      const query = new URLSearchParams(page?.location.search);
      const data = await invoke<BootstrapData>('getBootstrap', {
        projectKey: projectScope || undefined,
        draftId: query.get('handoff') ?? undefined,
        dossierPlanId: query.get('dossierPlan') ?? undefined,
        dossierDraftId: query.get('dossierDraft') ?? undefined,
      });
      if (reqId !== bootstrapRequestIdRef.current) return;
      currentUserIdRef.current = data.currentUser.accountId;
      setBootstrap(data);
      setHistory(data.history ?? []);
      if (data.openedDossierId) setActiveTab(3);
      if (data.dossierUnavailable) {
        setErrorMessage('This dossier has expired or is unavailable with your current Jira access.');
      }
      if (data.dossierDraft && !hasOpenedDossierDraft.current) {
        hasOpenedDossierDraft.current = true;
        setSelectedUserId(data.dossierDraft.accountId);
        setSelectedProjectKey(data.dossierDraft.projectKey ?? '');
        setActiveTab(0);
        void runAnalysis(data.dossierDraft.accountId, data.dossierDraft.projectKey ?? '');
      }
      if (data.rovoDraft && !hasOpenedRovoDraft.current) {
        hasOpenedRovoDraft.current = true;
        setSelectedIssueKey(data.rovoDraft.issueKey);
      }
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

  const {
    welcomeBackLoading,
    welcomeBackDiff,
    welcomeBackPlan,
    reclaiming,
    reclaimBanner,
    rollbackTargetPlan,
    rollingBack,
    rollbackBanner,
    activeHandoffBannerPlans,
    returningSoonCount,
    handleOpenWelcomeBack,
    handleReclaimOpenTickets,
    handleConfirmRollback,
    closeWelcomeBack,
    setRollbackTargetPlan,
    closeRollback,
  } = useHistoryLifecycle({
    history,
    setHistory,
    setErrorMessage,
    onAfterPlanMutation: (targetPlan) => {
      if (preview && preview.outgoingUser.accountId === targetPlan.outgoingAccountId) {
        void runAnalysis(preview.outgoingUser.accountId, selectedProjectKey, true);
      }
    },
  });

  const handleResumeHandoff = async (planId: string) => {
    setResumingPlanId(planId);
    setErrorMessage(null);
    try {
      const plan = await invoke<ResumeHandoffResult>('resumeHandoff', { planId });
      if (plan.executionPending) {
        setErrorMessage(`Handoff paused after ${plan.reassignedCount} reassignment(s). Select Resume handoff to continue.`);
      }
      if (plan.confluenceDossierError) setErrorMessage(plan.confluenceDossierError);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to resume the handoff.');
    } finally {
      await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 }).then(setHistory).catch(() => undefined);
      setResumingPlanId(null);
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
      await runAnalysis(bootstrap?.currentUser.accountId, projectForSeed, false, res.createdIssueIds);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to seed sample scenario.');
    } finally {
      setSeeding(false);
    }
  };

  const handleSelectIssue = useCallback((key: string) => {
    setSelectedIssueKey(key);
  }, []);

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
        rovoDraft={bootstrap?.rovoDraft?.issueKey === selectedIssueKey ? bootstrap.rovoDraft : undefined}
        onBack={() => {
          setSelectedIssueKey(null);
          void invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 }).then(setHistory).catch(() => undefined);
        }}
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
            <Button appearance="subtle" isDisabled={seeding || !bootstrap?.projects.length} onClick={handleSeedScenario}>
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

        {bootstrap && bootstrap.projects.length === 0 ? (
          <SectionMessage appearance="information" title="Create a Jira project to try the sample handoff">
            <Stack space="space.100">
              <Text><Link href="/jira/projects" openNewTab>Open Jira projects</Link> and create a project, or ask a Jira admin to grant access to one.</Text>
              <Button onClick={() => loadBootstrap(contextProjectKey)}>Check for projects</Button>
            </Stack>
          </SectionMessage>
        ) : null}

        {seedMessage ? (
          <SectionMessage appearance="information" title="Sample scenario results">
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
              canApply={canApply}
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
              onToggleTicket={handleToggleTicket}
              onChangeAssignment={handleChangeAssignment}
              onAutoBalance={handleAutoBalanceWorkload}
              onSelectIssue={handleSelectIssue}
              onChangeLeaveStartDate={setLeaveStartDate}
              onChangeReturnDate={setReturnDate}
              onChangeHandoffNotes={setHandoffNotes}
              onOpenConfirm={() => setConfirmOpen(true)}
            />
          </TabPanel>

          {/* Tab 2: Proactive Bus Factor Radar */}
          <TabPanel>
            <BusFactorTab
              isActive={activeTab === 1}
              projectKey={selectedProjectKey}
              projects={bootstrap?.projects ?? []}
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
              onRemediated={() =>
                runAnalysis(
                  preview?.outgoingUser.accountId ?? selectedUserId,
                  preview ? (preview.projectKey ?? '') : selectedProjectKey
                )
              }
              onSelectIssue={handleSelectIssue}
            />
          </TabPanel>

          {/* Tab 4: Handoff History & Audit Log */}
          <TabPanel>
            <HandoffHistoryTab
              history={history}
              openedDossierId={bootstrap?.openedDossierId}
              currentUserAccountId={bootstrap?.currentUser.accountId}
              welcomeBackLoading={welcomeBackLoading}
              rollingBack={rollingBack}
              reclaimBanner={reclaimBanner}
              rollbackBanner={rollbackBanner}
              onOpenWelcomeBack={handleOpenWelcomeBack}
              onSelectRollback={setRollbackTargetPlan}
              resumingPlanId={resumingPlanId}
              onResume={handleResumeHandoff}
            />
          </TabPanel>
        </Tabs>

        <HandoffHistoryModals
          currentUserAccountId={bootstrap?.currentUser.accountId}
          welcomeBackDiff={welcomeBackDiff}
          welcomeBackPlan={welcomeBackPlan}
          reclaiming={reclaiming}
          onCloseWelcomeBack={closeWelcomeBack}
          onReclaimOpenTickets={handleReclaimOpenTickets}
          rollbackTargetPlan={rollbackTargetPlan}
          rollingBack={rollingBack}
          onCloseRollback={closeRollback}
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
          {confirmOpen && preview && canApply ? (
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
