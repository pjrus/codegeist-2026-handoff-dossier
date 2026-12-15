import React, { useEffect, useState } from 'react';
import {
  Button,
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
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import {
  BusFactorMemberRow,
  CreateContinuityGapTaskResult,
  JiraProjectSummary,
} from '../engine/types';
import { invoke } from './invoke';
import { useProjectUsers } from './useProjectUsers';

interface CreateGapTaskModalProps {
  member: BusFactorMemberRow | null;
  defaultProjectKey: string;
  projects: JiraProjectSummary[];
  onClose: () => void;
  onCreated: (result: CreateContinuityGapTaskResult) => void;
}

export const CreateGapTaskModal: React.FC<CreateGapTaskModalProps> = ({
  member,
  defaultProjectKey,
  projects,
  onClose,
  onCreated,
}) => {
  const [taskProjectKey, setTaskProjectKey] = useState('');
  const [taskSummary, setTaskSummary] = useState('');
  const [taskNotes, setTaskNotes] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!member) return;
    const gapTotal = member.undocumentedTicketCount + member.soloMaintainedDocCount;
    const inferredProject =
      defaultProjectKey ||
      member.undocumentedTicketKeys[0]?.split('-')[0] ||
      projects[0]?.key ||
      '';
    setSubmitError(null);
    setTaskProjectKey(inferredProject);
    setTaskSummary(
      `[Baton Continuity] Close Bus Factor gaps for ${member.displayName} (${gapTotal} item${gapTotal === 1 ? '' : 's'})`
    );
    setTaskNotes('');
  }, [member, defaultProjectKey, projects]);

  const {
    users: taskProjectUsers,
    loading: loadingTaskUsers,
    error: usersError,
    assigneeId: taskAssigneeId,
    setAssigneeId: setTaskAssigneeId,
  } = useProjectUsers(
    Boolean(member),
    taskProjectKey,
    (fetched) => {
      const preferredId =
        member?.topBackup?.accountId ||
        (member && !member.isUnassigned ? member.accountId : '');
      const fallbackUser = fetched.find((u) => u.accountId === preferredId) ?? fetched[0];
      return fallbackUser?.accountId ?? '';
    },
    member?.accountId ?? ''
  );

  const modalError = submitError ?? usersError;

  const handleCreateGapTask = async () => {
    if (!member) return;
    if (!taskProjectKey) {
      setSubmitError('Select a target Jira project before creating a Continuity Gap Task.');
      return;
    }

    setCreatingTask(true);
    setSubmitError(null);
    try {
      const res = await invoke<CreateContinuityGapTaskResult>('createContinuityGapTask', {
        projectKey: taskProjectKey,
        targetAccountId: member.accountId,
        targetDisplayName: member.displayName,
        assigneeAccountId: taskAssigneeId,
        summary:
          taskSummary.trim() || `[Baton Continuity] Mitigate Bus Factor for ${member.displayName}`,
        undocumentedTicketKeys: member.undocumentedTicketKeys,
        soloDocTitles: member.soloDocTitles,
        notes: taskNotes,
      });
      onCreated(res);
      onClose();
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Could not create Continuity Gap Task.'
      );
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

  return (
    <ModalTransition>
      {member ? (
        <Modal onClose={onClose}>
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
                title={`Proactive Bus Factor Mitigation for ${member.displayName}`}
              >
                <Text>
                  Creates one consolidated Jira Task labeled <Strong>baton-continuity-gap</Strong>{' '}
                  (with automatic duplicate prevention).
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
                    <SectionMessage appearance="warning" title="No assignable teammates found">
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

              <Text>
                The task includes counts of the Jira issues and Confluence pages that need
                attention. Readers can check the source details in Baton using their own access.
              </Text>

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
            <Button appearance="subtle" onClick={onClose}>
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
  );
};
