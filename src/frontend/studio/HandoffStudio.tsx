import { PendingHandoffs } from './PendingHandoffs';
import { RiskSettings } from './RiskSettings';
import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '../invoke';
import {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Link,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
} from '@forge/react';
import {
  BusFactorMemberRow,
  ExecutedHandoffPlan,
  ResumeHandoffResult,
  SeedScenarioResult,
} from '../../engine/types';
import { BusFactorTab } from '../BusFactorTab';
import { HandoffHistoryModals, HandoffHistoryTab } from '../HandoffHistoryTab';
import { HandoffPreviewTab } from '../HandoffPreviewTab';
import { IssueDetailPage } from '../IssueDetailPage';
import { openBatonRovoAgent } from '../rovoHelper';
import { RovoFallbackModal } from '../RovoFallbackModal';
import { studioContainerStyle } from '../styles';
import { TribalGapsTab } from '../TribalGapsTab';
import { useHandoffPreview } from '../useHandoffPreview';
import { useHistoryLifecycle } from '../useHistoryLifecycle';
import { ActiveHandoffs } from './ActiveHandoffs';
import { ConfirmHandoffModal } from './ConfirmHandoffModal';
import { StudioControls } from './StudioControls';
import { useStudioBootstrap } from './useStudioBootstrap';

export const HandoffStudio: React.FC<{ contextProjectKey?: string }> = ({ contextProjectKey }) => {

  const [resumeResult, setResumeResult] = useState<ResumeHandoffResult>();
  const [resumingPlanId, setResumingPlanId] = useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = useState<string>('');
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>('');
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');

  const [seeding, setSeeding] = useState(false);
  const [seedMessage, setSeedMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [history, setHistory] = useState<ExecutedHandoffPlan[]>([]);
  const [historyUnavailable, setHistoryUnavailable] = useState(false);
  const refreshHistory = useCallback(async () => {
    try {
      setHistory(await invoke<ExecutedHandoffPlan[]>('getHistory', { limit: 15 }));
      setHistoryUnavailable(false);
    } catch {
      setHistoryUnavailable(true);
      setHistory([]);
    }
  }, []);

  const [rovoFallbackOpen, setRovoFallbackOpen] = useState(false);
  const [rovoFallbackPrompt, setRovoFallbackPrompt] = useState('');

  const [activeTab, setActiveTab] = useState<number>(0);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedBusFactorMember, setSelectedBusFactorMember] =
    useState<BusFactorMemberRow | null>(null);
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
    excludedAccountIds,
    unavailableAssignedCount,
    unassignedSelectedCount,
    projectedWorkloadByAccountId,
    overloadedBackups,
    readinessRatio,
    autoBalanceMessage,
    confirmOpen,
    setConfirmOpen,
    executing,
    executionResult,
    clearExecutionResult,
    handoffNotes,
    setHandoffNotes,
    leaveStartDate,
    setLeaveStartDate,
    returnDate,
    setReturnDate,
    runAnalysis,
    handleAutoBalanceWorkload,
    handleChangeExcludedTeammates,
    handleExecuteHandoff,
    handleToggleTicket,
    handleChangeAssignment,
  } = useHandoffPreview({
    selectedUserId,
    selectedProjectKey,
    selectedSpaceId,
    setHistory,
    refreshHistory,
    setErrorMessage,
  });

  useEffect(() => {
    if (!canApply) setConfirmOpen(false);
  }, [canApply, setConfirmOpen]);

  const { bootstrap, loadingBootstrap, loadBootstrap, refreshProjectUsers } = useStudioBootstrap({
    contextProjectKey,
    setHistory,
    setHistoryUnavailable,
    setErrorMessage,
    setActiveTab,
    setSelectedUserId,
    setSelectedProjectKey,
    setSelectedSpaceId,
    setSelectedIssueKey,
    runAnalysis,
  });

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
    refreshHistory,
    setErrorMessage,
    onAfterPlanMutation: (targetPlan) => {
      clearExecutionResult(targetPlan.id);
      setResumeResult(undefined);
      if (preview && preview.outgoingUser.accountId === targetPlan.outgoingAccountId) {
        void runAnalysis(preview.outgoingUser.accountId, selectedProjectKey, true);
      }
    },
  });

  const handleResumeHandoff = async (planId: string) => {
    setResumingPlanId(planId);
    setResumeResult(undefined);
    setErrorMessage(null);
    try {
      const plan = await invoke<ResumeHandoffResult>('resumeHandoff', { planId });
      setResumeResult(plan);
      if (!plan.executionPending) {
        clearExecutionResult(planId);
        const owner = history.find(entry => entry.id === planId)?.outgoingAccountId;
        if (preview && (executionResult?.id === planId || owner === selectedUserId || !owner)) {
          await runAnalysis(selectedUserId, selectedProjectKey, true);
        }
      }
      return plan;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to resume the handoff.');
    } finally {
      await refreshHistory();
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
          void refreshHistory();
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

        <ActiveHandoffs
          activeHandoffBannerPlans={activeHandoffBannerPlans}
          returningSoonCount={returningSoonCount}
          welcomeBackLoading={welcomeBackLoading}
          handleOpenWelcomeBack={handleOpenWelcomeBack}
          onViewHistory={() => setActiveTab(3)}
        />

        <StudioControls
          bootstrap={bootstrap}
          selectedUserId={selectedUserId}
          selectedProjectKey={selectedProjectKey}
          selectedSpaceId={selectedSpaceId}
          setSelectedUserId={setSelectedUserId}
          setSelectedProjectKey={setSelectedProjectKey}
          setSelectedSpaceId={setSelectedSpaceId}
          clearSelectedMember={() => setSelectedBusFactorMember(null)}
          refreshProjectUsers={refreshProjectUsers}
          analyzing={analyzing}
          runAnalysis={runAnalysis}
        />

        {selectedProjectKey && <RiskSettings key={selectedProjectKey} projectKey={selectedProjectKey} />}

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
              excludedAccountIds={excludedAccountIds}
              unavailableAssignedCount={unavailableAssignedCount}
              unassignedSelectedCount={unassignedSelectedCount}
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
              onChangeExcludedTeammates={handleChangeExcludedTeammates}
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
              key={JSON.stringify([selectedUserId, selectedProjectKey])}
              preview={preview}
              ready={canApply && !executing}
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
            {resumeResult && (
              <SectionMessage
                appearance={resumeResult.executionPending || resumeResult.dossierPending || resumeResult.confluenceDossierError ||
                  resumeResult.unverified || resumeResult.failedAssignments || resumeResult.failedComments
                  ? 'warning' : 'success'}
                title={resumeResult.executionPending ? 'Handoff paused' : resumeResult.reassignedCount
                  ? 'Handoff results' : 'No confirmed reassignments'}
              >
                <Text>{`${resumeResult.reassignedCount} reassigned · ${resumeResult.unverified} unverified`}</Text>
                {resumeResult.executionPending
                  ? <Text>Select Resume handoff to continue.</Text>
                  : <Text>{`${resumeResult.failedAssignments} assignments failed · ${resumeResult.failedComments} comments failed`}</Text>}
                {resumeResult.unverified > 0 && <Text>Check the affected assignments in Jira before retrying.</Text>}
                {resumeResult.dossierPending && !resumeResult.confluenceDossierError &&
                  <Text>Jira work is complete. Retry dossier publication in History.</Text>}
                {resumeResult.confluenceDossierError && <Text>{resumeResult.confluenceDossierError}</Text>}
              </SectionMessage>
            )}
            <PendingHandoffs recent={new Set((historyUnavailable ? [] : history).filter(plan => plan.executionPending || plan.dossierPending).map(plan => plan.id))}
              resuming={Boolean(resumingPlanId)} onResume={handleResumeHandoff} />
            {historyUnavailable && (
              <SectionMessage appearance="warning" title="Handoff history unavailable">
                <Text>Baton could not verify recent plans. Check Jira access and try again.</Text>
                <Button onClick={refreshHistory}>Retry history</Button>
              </SectionMessage>
            )}
            {(!historyUnavailable || history.length > 0) && <HandoffHistoryTab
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
            />}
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

        <ConfirmHandoffModal
          confirmOpen={confirmOpen}
          preview={preview}
          canApply={canApply}
          selectedTicketCount={selectedTickets.length}
          leaveStartDate={leaveStartDate}
          returnDate={returnDate}
          selectedSpaceId={selectedSpaceId}
          onClose={() => setConfirmOpen(false)}
          handleExecuteHandoff={handleExecuteHandoff}
        />
      </Stack>
    </Box>
  );
};
