import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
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
  Tag,
  TagGroup,
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import {
  BusFactorMemberRow,
  CreateContinuityGapTaskResult,
  JiraProjectSummary,
  JiraUser,
  TeamBusFactorReport,
} from '../engine/types';
import { MemberContinuityPage } from './MemberContinuityPage';
import {
  cardRowStyle as cardStyle,
  flushPressableStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
  statusAppearance,
  tabPanelContentStyle,
} from './styles';

interface BusFactorTabProps {
  projectKey: string;
  projects: JiraProjectSummary[];
  users: JiraUser[];
  selectedMember: BusFactorMemberRow | null;
  onSelectMember: (member: BusFactorMemberRow | null) => void;
  onPrepHandoff: (accountId: string) => void;
  onSelectIssue: (issueKey: string) => void;
}

export const BusFactorTab: React.FC<BusFactorTabProps> = ({
  projectKey,
  projects,
  users,
  selectedMember,
  onSelectMember,
  onPrepHandoff,
  onSelectIssue,
}) => {
  const [report, setReport] = useState<TeamBusFactorReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scanRequestIdRef = useRef(0);
  const lastScannedProjectRef = useRef<string | null>(null);

  // Preview-then-Create Continuity Gap Task Modal state
  const [gapTarget, setGapTarget] = useState<BusFactorMemberRow | null>(null);
  const [taskProjectKey, setTaskProjectKey] = useState('');
  const [taskProjectUsers, setTaskProjectUsers] = useState<JiraUser[]>([]);
  const [loadingTaskUsers, setLoadingTaskUsers] = useState(false);
  const [taskSummary, setTaskSummary] = useState('');
  const [taskAssigneeId, setTaskAssigneeId] = useState('');
  const [taskNotes, setTaskNotes] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [taskResult, setTaskResult] = useState<CreateContinuityGapTaskResult | null>(null);

  const runScan = async () => {
    const reqId = ++scanRequestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await invoke<TeamBusFactorReport>('getTeamBusFactor', {
        projectKey: projectKey || undefined,
      });
      if (reqId !== scanRequestIdRef.current) return;
      lastScannedProjectRef.current = projectKey;
      setReport(data);
    } catch (err) {
      if (reqId !== scanRequestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Bus Factor scan failed.');
    } finally {
      if (reqId === scanRequestIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!selectedMember && lastScannedProjectRef.current !== projectKey) {
      void runScan();
    }
  }, [projectKey, selectedMember]);

  useEffect(() => {
    if (!gapTarget || !taskProjectKey) {
      setTaskProjectUsers([]);
      setLoadingTaskUsers(false);
      return;
    }
    let active = true;
    setLoadingTaskUsers(true);
    setModalError(null);
    void (async () => {
      try {
        const fetched = await invoke<JiraUser[]>('listUsers', { projectKey: taskProjectKey });
        if (!active) return;
        setTaskProjectUsers(fetched);
        const preferredId =
          gapTarget.topBackup?.accountId || (!gapTarget.isUnassigned ? gapTarget.accountId : '');
        const fallbackUser = fetched.find((u) => u.accountId === preferredId) ?? fetched[0];
        setTaskAssigneeId((prev) =>
          fetched.some((u) => u.accountId === prev) ? prev : (fallbackUser?.accountId ?? '')
        );
      } catch (err) {
        if (active) {
          setTaskProjectUsers([]);
          setTaskAssigneeId('');
          setModalError(
            err instanceof Error
              ? err.message
              : `Could not load assignable users for project ${taskProjectKey}.`
          );
        }
      } finally {
        if (active) setLoadingTaskUsers(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [gapTarget, taskProjectKey]);

  const closeGapTaskModal = () => {
    setGapTarget(null);
    setModalError(null);
  };

  const openGapTaskModal = (member: BusFactorMemberRow) => {
    const gapTotal = member.undocumentedTicketCount + member.soloMaintainedDocCount;
    const inferredProject =
      projectKey ||
      member.undocumentedTicketKeys[0]?.split('-')[0] ||
      projects[0]?.key ||
      '';
    setGapTarget(member);
    setModalError(null);
    setTaskProjectKey(inferredProject);
    setTaskSummary(
      `[Baton Continuity] Close Bus Factor gaps for ${member.displayName} (${gapTotal} item${gapTotal === 1 ? '' : 's'})`
    );
    setTaskAssigneeId(
      member.topBackup?.accountId ||
        (!member.isUnassigned ? member.accountId : users[0]?.accountId || '')
    );
    setTaskNotes('');
    setTaskResult(null);
  };

  const handleCreateGapTask = async () => {
    if (!gapTarget) return;
    if (!taskProjectKey) {
      setModalError('Select a target Jira project before creating a Continuity Gap Task.');
      return;
    }

    setCreatingTask(true);
    setModalError(null);
    try {
      const res = await invoke<CreateContinuityGapTaskResult>('createContinuityGapTask', {
        projectKey: taskProjectKey,
        targetAccountId: gapTarget.accountId,
        targetDisplayName: gapTarget.displayName,
        assigneeAccountId: taskAssigneeId,
        summary: taskSummary.trim() || `[Baton Continuity] Mitigate Bus Factor for ${gapTarget.displayName}`,
        undocumentedTicketKeys: gapTarget.undocumentedTicketKeys,
        soloDocTitles: gapTarget.soloDocTitles,
        notes: taskNotes,
      });
      setTaskResult(res);
      closeGapTaskModal();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not create Continuity Gap Task.');
    } finally {
      setCreatingTask(false);
    }
  };

  const projectOptions = projects.map((p) => ({
    label: `${p.name} (${p.key})`,
    value: p.key,
  }));

  const assigneeOptions = taskProjectUsers.map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  const tableHead = {
    cells: [
      { key: 'member', content: 'Team Member & Risk Drivers', isSortable: false },
      { key: 'risk', content: 'Walk-Away Risk', isSortable: false },
      { key: 'load', content: 'Tickets & Tribal Gaps', isSortable: false },
      { key: 'backup', content: 'Top Backup Owner', isSortable: false },
      { key: 'actions', content: 'Preventive Actions', isSortable: false },
    ],
  };

  const tableRows = (report?.members ?? []).map((member) => {
    const hasGaps = member.undocumentedTicketCount > 0 || member.soloMaintainedDocCount > 0;
    const hasAnyProject = Boolean(projectKey || projects.length > 0);
    return {
      key: member.accountId,
      cells: [
        {
          key: `${member.accountId}-name`,
          content: (
            <Stack space="space.050" alignInline="start">
              <Inline space="space.100" alignBlock="center">
                <Pressable
                  xcss={flushPressableStyle}
                  onClick={() => onSelectMember(member)}
                >
                  <Strong>{member.displayName}</Strong>
                </Pressable>
                {member.isUnassigned ? <Lozenge appearance="removed">Unassigned</Lozenge> : null}
              </Inline>
              {member.riskDrivers.length > 0 ? (
                <TagGroup>
                  {member.riskDrivers.slice(0, 3).map((driver) => (
                    <Tag key={`${member.accountId}-${driver}`} text={driver} />
                  ))}
                </TagGroup>
              ) : (
                <Text>Balanced load &amp; documented work</Text>
              )}
            </Stack>
          ),
        },
        {
          key: `${member.accountId}-risk`,
          content: (
            <Stack space="space.050">
              <Lozenge appearance={statusAppearance(member.status)} isBold>
                {member.status}
              </Lozenge>
              <Strong>{`${member.walkAwayRiskScore}/100`}</Strong>
              <ProgressBar
                value={member.walkAwayRiskScore / 100}
                appearance={member.walkAwayRiskScore >= 70 ? 'default' : 'success'}
              />
            </Stack>
          ),
        },
        {
          key: `${member.accountId}-load`,
          content: (
            <Stack space="space.050">
              <Text>{`${member.openTicketCount} open (${member.criticalOrHighCount} Critical/High)`}</Text>
              <Text>
                {`${member.undocumentedTicketCount} undoc ticket${member.undocumentedTicketCount === 1 ? '' : 's'} · ${member.soloMaintainedDocCount} solo doc${member.soloMaintainedDocCount === 1 ? '' : 's'}`}
              </Text>
            </Stack>
          ),
        },
        {
          key: `${member.accountId}-backup`,
          content: member.topBackup ? (
            <Stack space="space.050">
              <Strong>{member.topBackup.displayName}</Strong>
              <Text>{`Match score: ${member.topBackup.score}`}</Text>
            </Stack>
          ) : (
            <Lozenge appearance="default">No strong backup</Lozenge>
          ),
        },
        {
          key: `${member.accountId}-actions`,
          content: (
            <ButtonGroup>
              {!member.isUnassigned ? (
                <Button appearance="primary" onClick={() => onPrepHandoff(member.accountId)}>
                  Prep Handoff
                </Button>
              ) : null}
              <Button
                appearance="default"
                isDisabled={!hasGaps || !hasAnyProject}
                onClick={() => openGapTaskModal(member)}
              >
                Create Gap Task
              </Button>
            </ButtonGroup>
          ),
        },
      ],
    };
  });

  return (
    <Box xcss={tabPanelContentStyle}>
      <Stack space="space.250">
        {taskResult ? (
          <SectionMessage
            appearance={taskResult.created ? 'success' : 'information'}
            title={
              taskResult.created
                ? 'Continuity Gap Mitigation Task Created'
                : 'Existing Mitigation Task Found (Duplicate Prevented)'
            }
          >
            <Stack space="space.100">
              <Text>{taskResult.message}</Text>
              {taskResult.issueKey ? (
                <Link href={`/browse/${taskResult.issueKey}`} openNewTab>
                  {`Open ${taskResult.issueKey}: ${taskResult.summary}`}
                </Link>
              ) : null}
            </Stack>
          </SectionMessage>
        ) : null}

        {selectedMember ? (
          <MemberContinuityPage
            member={selectedMember}
            projectKey={projectKey}
            canCreateGapTask={Boolean(projectKey || projects.length > 0)}
            onBack={() => onSelectMember(null)}
            onPrepHandoff={onPrepHandoff}
            onOpenGapTask={openGapTaskModal}
            onSelectIssue={onSelectIssue}
          />
        ) : (
          <Stack space="space.250">
            <Inline spread="space-between" alignBlock="center">
              <Stack space="space.050">
                <Heading as="h2">Proactive Bus Factor Radar</Heading>
                <Text>
                  Click any teammate to open their full Continuity Profile, or prep handoffs and
                  close tribal knowledge gaps before anyone goes on leave.
                </Text>
              </Stack>
              <Button appearance="default" isDisabled={loading} onClick={runScan}>
                {loading ? 'Scanning Team...' : 'Rescan Team Bus Factor'}
              </Button>
            </Inline>

            {error ? (
              <SectionMessage appearance="error" title="Bus Factor Scan Error">
                <Text>{error}</Text>
              </SectionMessage>
            ) : null}

        {loading && !report ? (
          <Inline space="space.200" alignBlock="center">
            <Spinner size="medium" />
            <Text>
              Scanning project commitments, Confluence solo-owner pages, and backup readiness...
            </Text>
          </Inline>
        ) : report ? (
          <Stack space="space.250">
            {report.truncated || report.membersTruncated ? (
              <SectionMessage
                appearance="warning"
                title="Partial Bus Factor Scan — Scope Cap Reached"
              >
                <Text>
                  {report.truncated && report.membersTruncated
                    ? 'This scan analyzed the top 80 highest-priority open issues and top 12 active teammates. Scope by a single Jira project for complete coverage.'
                    : report.truncated
                      ? 'This scan analyzed the top 80 highest-priority open issues in this scope. Scope by a single Jira project for complete coverage.'
                      : 'This scan analyzed the top 12 most active teammates in this scope. Scope by a single Jira project to inspect smaller teams.'}
                </Text>
              </SectionMessage>
            ) : null}

            {report.singleUserConcentration ? (
              <SectionMessage
                appearance="warning"
                title="100% Concentration Alert — Single Point of Failure Detected"
              >
                <Text>
                  Only 1 assignable team member holds active work in this scope. Invite additional
                  teammates or assign backup doc owners to reduce walk-away risk.
                </Text>
              </SectionMessage>
            ) : null}

            {/* 4-column Resilience KPI Row */}
            <Inline space="space.200" grow="fill">
              <Box
                xcss={
                  report.teamResilienceScore >= 70
                    ? kpiSuccessStyle
                    : report.teamResilienceScore >= 40
                      ? kpiWarningStyle
                      : kpiDangerStyle
                }
              >
                <Stack space="space.050">
                  <Text>Team Resilience Score</Text>
                  <Heading as="h2">{`${report.teamResilienceScore}/100`}</Heading>
                </Stack>
              </Box>
              <Box xcss={report.criticalSpofCount > 0 ? kpiDangerStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Critical SPOFs</Text>
                  <Heading as="h2">{String(report.criticalSpofCount)}</Heading>
                </Stack>
              </Box>
              <Box xcss={report.totalUndocumentedTickets > 0 ? kpiWarningStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Undocumented Active Tickets</Text>
                  <Heading as="h2">{String(report.totalUndocumentedTickets)}</Heading>
                </Stack>
              </Box>
              <Box xcss={report.totalSoloDocs > 0 ? kpiWarningStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Solo-Maintained Docs</Text>
                  <Heading as="h2">{String(report.totalSoloDocs)}</Heading>
                </Stack>
              </Box>
            </Inline>

            {/* Resilience Progress Bar */}
            <Box xcss={cardStyle}>
              <Stack space="space.100">
                <Inline spread="space-between" alignBlock="center">
                  <Strong>Overall Team Continuity Health</Strong>
                  <Text>
                    {`Scanned ${report.scannedMemberCount} member${report.scannedMemberCount === 1 ? '' : 's'} · Scope: ${report.projectKey ?? 'All Projects'}`}
                  </Text>
                </Inline>
                <ProgressBar
                  value={report.teamResilienceScore / 100}
                  appearance={report.teamResilienceScore >= 70 ? 'success' : 'default'}
                />
              </Stack>
            </Box>

            {report.members.length === 0 ? (
              <SectionMessage appearance="information" title="No open commitments detected">
                <Text>
                  No open Jira commitments were found in this scope. Click{' '}
                  <Strong>Seed Sample Scenario</Strong> above to populate realistic team workload.
                </Text>
              </SectionMessage>
            ) : (
              <DynamicTable
                head={tableHead}
                rows={tableRows}
                rowsPerPage={12}
                emptyView={<Text>No team members found in this scope.</Text>}
              />
            )}
          </Stack>
        ) : null}
          </Stack>
        )}

        {/* Preview-then-Create Continuity Gap Task Modal */}
        <ModalTransition>
          {gapTarget ? (
            <Modal onClose={closeGapTaskModal}>
              <ModalHeader>
                <ModalTitle>Preview Continuity Gap Mitigation Task</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.200">
                  {modalError ? (
                    <SectionMessage appearance="error" title="Continuity Gap Task Error">
                      <Text>{modalError}</Text>
                    </SectionMessage>
                  ) : null}

                  <SectionMessage
                    appearance="information"
                    title={`Proactive Bus Factor Mitigation for ${gapTarget.displayName}`}
                  >
                    <Text>
                      Creates one consolidated Jira Task labeled{' '}
                      <Strong>baton-continuity-gap</Strong> (with automatic duplicate prevention).
                    </Text>
                  </SectionMessage>

                  <Stack space="space.050">
                    <Label labelFor="gap-task-project">Target Jira Project</Label>
                    <Select
                      inputId="gap-task-project"
                      options={projectOptions}
                      value={projectOptions.find((o) => o.value === taskProjectKey)}
                      onChange={(opt) => {
                        if (opt && typeof opt.value === 'string') setTaskProjectKey(opt.value);
                      }}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="gap-task-summary">Jira Task Summary</Label>
                    <Textfield
                      id="gap-task-summary"
                      value={taskSummary}
                      onChange={(e) => setTaskSummary(e.target.value)}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="gap-task-assignee">Assign Mitigation Task To</Label>
                    {loadingTaskUsers ? (
                      <Inline space="space.100" alignBlock="center">
                        <Spinner size="small" />
                        <Text>Loading project teammates...</Text>
                      </Inline>
                    ) : assigneeOptions.length === 0 ? (
                      !modalError ? (
                        <SectionMessage
                          appearance="warning"
                          title="No assignable teammates found"
                        >
                          <Text>
                            {`No assignable users were returned for project ${taskProjectKey}. Choose another project or create the task unassigned.`}
                          </Text>
                        </SectionMessage>
                      ) : null
                    ) : (
                      <Select
                        inputId="gap-task-assignee"
                        options={assigneeOptions}
                        value={assigneeOptions.find((o) => o.value === taskAssigneeId)}
                        onChange={(opt) => {
                          if (opt && typeof opt.value === 'string') setTaskAssigneeId(opt.value);
                        }}
                      />
                    )}
                  </Stack>

                  {gapTarget.undocumentedTicketKeys.length > 0 ? (
                    <Stack space="space.050">
                      <Strong>
                        {`Undocumented Tickets Included (${gapTarget.undocumentedTicketKeys.length}):`}
                      </Strong>
                      <TagGroup>
                        {gapTarget.undocumentedTicketKeys.map((k) => (
                          <Tag key={k} text={k} />
                        ))}
                      </TagGroup>
                    </Stack>
                  ) : null}

                  {gapTarget.soloDocTitles.length > 0 ? (
                    <Stack space="space.050">
                      <Strong>
                        {`Solo-Maintained Confluence Docs Included (${gapTarget.soloDocTitles.length}):`}
                      </Strong>
                      {gapTarget.soloDocTitles.map((title) => (
                        <Text key={title}>{`• ${title}`}</Text>
                      ))}
                    </Stack>
                  ) : null}

                  <Stack space="space.050">
                    <Label labelFor="gap-task-notes">Optional Manager Notes</Label>
                    <TextArea
                      id="gap-task-notes"
                      placeholder="e.g., Please pair on the payment runbook before Friday's sprint review."
                      value={taskNotes}
                      onChange={(e) => setTaskNotes(e.target.value)}
                    />
                  </Stack>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="subtle" onClick={closeGapTaskModal}>
                  Cancel
                </Button>
                <Button
                  appearance="primary"
                  isDisabled={creatingTask || loadingTaskUsers || !taskProjectKey}
                  onClick={handleCreateGapTask}
                >
                  {creatingTask ? 'Creating Task...' : 'Create Jira Task'}
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
