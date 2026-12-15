import { remainingRollbackKeys as getRemainingRollbackIssueKeys } from '../engine/scoring';
import React from 'react';
import {
  Box,
  Button,
  ButtonGroup,
  Code,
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
  SectionMessage,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import { normalizeIssueKey } from '../engine/queryUtils';
import { ExecutedHandoffPlan, WelcomeBackDiff } from '../engine/types';
import { cardRowStyle, tabPanelContentStyle } from './styles';

export interface StatusBanner {
  appearance: 'success' | 'warning';
  message: string;
}

interface HandoffHistoryTabProps {
  history: ExecutedHandoffPlan[];
  currentUserAccountId?: string;
  welcomeBackLoading: boolean;
  rollingBack: boolean;
  reclaimBanner: StatusBanner | null;
  rollbackBanner: StatusBanner | null;
  onOpenWelcomeBack: (planId: string) => void;
  onSelectRollback: (plan: ExecutedHandoffPlan) => void;
  resumingPlanId: string | null;
  onResume: (planId: string) => void;
  openedDossierId?: string;
}

function isPlanCoordinator(plan: ExecutedHandoffPlan, currentUserAccountId?: string): boolean {
  return Boolean(
    currentUserAccountId &&
      (currentUserAccountId === plan.executedByAccountId ||
        currentUserAccountId === plan.outgoingAccountId)
  );
}

export const HandoffHistoryTab: React.FC<HandoffHistoryTabProps> = ({
  history,
  currentUserAccountId,
  welcomeBackLoading,
  rollingBack,
  reclaimBanner,
  rollbackBanner,
  onOpenWelcomeBack,
  onSelectRollback,
  resumingPlanId,
  onResume,
  openedDossierId,
}) => (
  <Box xcss={tabPanelContentStyle}>
    <Stack space="space.200">
      {reclaimBanner ? (
        <SectionMessage
          appearance={reclaimBanner.appearance}
          title={
            reclaimBanner.appearance === 'warning'
              ? 'Review reclaim results'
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
              ? 'Review rollback results'
              : 'Handoff Rollback Complete'
          }
        >
          <Text>{rollbackBanner.message}</Text>
        </SectionMessage>
      ) : null}

      {history.length === 0 ? (
        <SectionMessage appearance="information" title="No handoffs executed yet">
          <Text>
            Executed Handoff Plans are automatically persisted in Forge KVS so managers and Rovo
            Agents can audit continuity history anytime.
          </Text>
        </SectionMessage>
      ) : (
        <Stack space="space.150">
          {history.map((plan) => {
            if (plan.executionPending) {
              return (
                <SectionMessage key={plan.id} appearance="warning" title="Handoff needs to be resumed">
                  <Stack space="space.100">
                    <Text>{plan.outgoingDisplayName} · {plan.totalTickets} ticket(s) · {plan.executedAt.slice(0, 16).replace('T', ' ')}</Text>
                    <Button isDisabled={Boolean(resumingPlanId)} onClick={() => onResume(plan.id)}>
                      {resumingPlanId === plan.id ? 'Resuming handoff…' : 'Resume handoff'}
                    </Button>
                  </Stack>
                </SectionMessage>
              );
            }
            const reassignedKeys = new Set(
              plan.tickets.filter((t) => t.reassigned).map((t) => normalizeIssueKey(t.issueKey))
            );
            const totalHandedOff = reassignedKeys.size || plan.reassignedCount;
            const acknowledgedCount = Object.keys(plan.acknowledgments ?? {}).filter((k) =>
              reassignedKeys.size > 0 ? reassignedKeys.has(normalizeIssueKey(k)) : true
            ).length;
            const isRolledBack = Boolean(plan.rolledBackAt);
            const canManagePlan = isPlanCoordinator(plan, currentUserAccountId);

            return (
              <Box key={plan.id} xcss={cardRowStyle}>
                <Stack space="space.100">
                  <Inline spread="space-between" alignBlock="center">
                    <Inline space="space.100" alignBlock="center">
                      <Strong>{plan.outgoingDisplayName}</Strong>
                      <Lozenge
                        appearance={
                          plan.reassignedCount === plan.totalTickets
                            ? 'success'
                            : plan.reassignedCount > 0
                              ? 'moved'
                              : 'removed'
                        }
                      >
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
                      {plan.twgSyncStatus === 'unverified' ? (
                        <Lozenge appearance="default">Graph sync unverified</Lozenge>
                      ) : plan.twgSyncStatus === 'pending' ? (
                        <Lozenge appearance="inprogress">Graph sync pending</Lozenge>
                      ) : plan.twgIngested ? (
                        <Lozenge appearance="success">Graph synced</Lozenge>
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
                      <Code>{plan.id}</Code>
                      <Text>{plan.executedAt.slice(0, 16).replace('T', ' ')}</Text>
                      {!isRolledBack && plan.reassignedCount > 0 ? (
                        <ButtonGroup>
                          <Button
                            appearance="default"
                            isDisabled={welcomeBackLoading}
                            onClick={() => onOpenWelcomeBack(plan.id)}
                          >
                            {welcomeBackLoading
                              ? 'Loading Diff...'
                              : plan.reclaimedAt
                                ? 'View Catch-Up Diff'
                                : 'Welcome Back & Reclaim'}
                          </Button>
                          {!plan.reclaimedAt && canManagePlan ? (
                            <Button
                              appearance="subtle"
                              isDisabled={rollingBack}
                              onClick={() => onSelectRollback(plan)}
                            >
                              Rollback
                            </Button>
                          ) : null}
                        </ButtonGroup>
                      ) : null}
                    </Inline>
                  </Inline>
                  <Text>
                    {`Scope: ${plan.projectKey ?? 'All Projects'} · High/Critical Risk: ${plan.criticalOrHighRiskCount} · Tribal Gaps: ${plan.tribalKnowledgeGapCount ?? 'Unavailable'}${plan.leaveStartDate || plan.returnDate ? ` · Leave: ${plan.leaveStartDate ?? 'TBD'} → ${plan.returnDate ?? 'TBD'}` : ''}`}
                  </Text>
                  {plan.dossierPending && (
                    <SectionMessage appearance="warning" title="Confluence publication pending">
                      <Text>Jira assignment results are available. Retry publication after checking space access.</Text>
                      <Button isDisabled={Boolean(resumingPlanId)} onClick={() => onResume(plan.id)}>
                        Retry dossier publication
                      </Button>
                    </SectionMessage>
                  )}
                  {canManagePlan && plan.tickets.some((ticket) => ticket.assignmentUnverified) ? (
                    <Text>Verify these assignments in Jira: {plan.tickets.filter((ticket) => ticket.assignmentUnverified).map((ticket) => ticket.currentIssueKey ?? ticket.issueKey).join(', ')}.</Text>
                  ) : null}
                  {isRolledBack && plan.rolledBackAt ? (
                    <Text>
                      {`Rolled back on ${plan.rolledBackAt.slice(0, 16).replace('T', ' ')}${plan.rolledBackByDisplayName ? ` by ${plan.rolledBackByDisplayName}` : ''}.`}
                    </Text>
                  ) : null}
                  {plan.id === openedDossierId ? (
                    <Stack space="space.100">
                      <Heading as="h3">Dossier tickets</Heading>
                      {plan.tickets.map((ticket) => (
                        <Inline key={ticket.issueKey} space="space.100">
                          <Link href={`/browse/${ticket.currentIssueKey ?? ticket.issueKey}`} openNewTab>{ticket.currentIssueKey ?? ticket.issueKey}</Link>
                          <Text>{`${ticket.riskLevel} risk · ${ticket.reassigned ? ticket.newAssigneeDisplayName : 'Assignment unchanged'}`}</Text>
                        </Inline>
                      ))}
                    </Stack>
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
);

interface HandoffHistoryModalsProps {
  currentUserAccountId?: string;
  welcomeBackDiff: WelcomeBackDiff | null;
  welcomeBackPlan: ExecutedHandoffPlan | null;
  reclaiming: boolean;
  onCloseWelcomeBack: () => void;
  onReclaimOpenTickets: () => void;
  rollbackTargetPlan: ExecutedHandoffPlan | null;
  rollingBack: boolean;
  onCloseRollback: () => void;
  onConfirmRollback: () => void;
}

export const HandoffHistoryModals: React.FC<HandoffHistoryModalsProps> = ({
  currentUserAccountId,
  welcomeBackDiff,
  welcomeBackPlan,
  reclaiming,
  onCloseWelcomeBack,
  onReclaimOpenTickets,
  rollbackTargetPlan,
  rollingBack,
  onCloseRollback,
  onConfirmRollback,
}) => {
  const canReclaim = Boolean(
    welcomeBackPlan && isPlanCoordinator(welcomeBackPlan, currentUserAccountId)
  );
  const effectiveReclaimableCount = welcomeBackDiff?.reclaimableCount ?? 0;
  const canCompleteResolvedPlan = Boolean(welcomeBackDiff?.canComplete);
  const canSubmitReclaim = effectiveReclaimableCount > 0 || canCompleteResolvedPlan;
  const remainingRollbackKeys = rollbackTargetPlan
    ? getRemainingRollbackIssueKeys(rollbackTargetPlan)
    : [];

  return (
    <>
      {/* Welcome Back "While You Were Out" Diff Modal */}
      <ModalTransition>
        {welcomeBackDiff ? (
          <Modal onClose={onCloseWelcomeBack}>
            <ModalHeader>
              <ModalTitle>Welcome Back — {welcomeBackDiff.outgoingDisplayName}</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.200">
                <SectionMessage
                  appearance="discovery"
                  title={`While You Were Out: ${welcomeBackDiff.resolvedCount} resolved · ${welcomeBackDiff.stillOpenCount} still open · ${welcomeBackDiff.commentsPartial ? 'at least ' : ''}${welcomeBackDiff.totalNewComments} new comment(s)`}
                >
                  <Text>
                    Live status diff since handoff on{' '}
                    {welcomeBackDiff.executedAt.slice(0, 16).replace('T', ' ')}.
                  </Text>
                </SectionMessage>
                {welcomeBackDiff.commentsPartial && (
                  <SectionMessage appearance="warning" title="Comment history is incomplete">
                    <Text>Baton ran out of time to read every comment. Open the affected issues in Jira for the full discussion.</Text>
                  </SectionMessage>
                )}
                {canReclaim && !canSubmitReclaim && !welcomeBackDiff.isFullyReclaimed ? (
                  <SectionMessage appearance="warning" title="Review remaining assignments in Jira">
                    <Text>Baton could not verify that the remaining tickets can be restored or that the handoff is complete.</Text>
                  </SectionMessage>
                ) : null}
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
                          {t.alreadyReclaimed ? (
                            <Lozenge appearance="moved">Reclaimed</Lozenge>
                          ) : null}
                        </Inline>
                        <Text>{`Owner: ${t.currentAssigneeName}`}</Text>
                      </Inline>
                      <Text>{t.summary}</Text>
                      {t.manualRestore && canReclaim && (
                        <SectionMessage appearance="warning" title="Older handoff">
                          <Text>{t.canReclaim
                            ? 'The original owner is back in Jira. Reclaim will only record the restoration.'
                            : 'Check Jira history and restore the original owner in Jira. Refresh this preview. Baton can record the change only if the original assignee was saved.'}</Text>
                        </SectionMessage>
                      )}
                      <Text>
                        {t.commentsPartial ? `Partial discussion · ${t.newCommentsCount} new comment(s) found. Check Jira for the full history.` : t.newCommentsCount > 0
                          ? `${t.newCommentsCount} new comment(s) — Latest: "${t.latestCommentExcerpt ?? ''}"`
                          : 'No new comments since handoff.'}
                      </Text>
                    </Stack>
                  </Box>
                ))}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={onCloseWelcomeBack}>
                Close
              </Button>
              {canReclaim ? (
                <Button
                  appearance="primary"
                  isDisabled={reclaiming || !canSubmitReclaim}
                  onClick={onReclaimOpenTickets}
                >
                  {reclaiming
                    ? canCompleteResolvedPlan
                      ? 'Completing Handoff...'
                      : 'Reclaiming Open Tickets...'
                    : canCompleteResolvedPlan
                      ? 'Mark Handoff Complete'
                      : welcomeBackDiff.isFullyReclaimed
                        ? 'Handoff Completed'
                        : effectiveReclaimableCount > 0
                          ? `Reclaim ${effectiveReclaimableCount} Still-Open Ticket(s)`
                          : 'Reclaim Unavailable'}
                </Button>
              ) : null}
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>

      {/* Rollback Confirmation Modal */}
      <ModalTransition>
        {rollbackTargetPlan ? (
          <Modal onClose={() => !rollingBack && onCloseRollback()}>
            <ModalHeader>
              <ModalTitle>
                Confirm Rollback — {rollbackTargetPlan.outgoingDisplayName}
              </ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.150">
                <SectionMessage appearance="warning" title="Revert Jira Reassignments?">
                  <Text>
                    Baton will try to restore the previous Jira assignee for{' '}
                    <Strong>{remainingRollbackKeys.length} ticket(s)</Strong>.
                  </Text>
                </SectionMessage>
                <Text>
                  <Strong>Affected issues:</Strong>{' '}
                  {remainingRollbackKeys.map(key =>
                    rollbackTargetPlan.tickets.find(ticket => ticket.issueKey === key)?.currentIssueKey ?? key
                  ).join(', ') || 'None'}
                </Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" isDisabled={rollingBack} onClick={onCloseRollback}>
                Cancel
              </Button>
              <Button
                appearance="danger"
                isDisabled={rollingBack || remainingRollbackKeys.length === 0}
                onClick={onConfirmRollback}
              >
                {rollingBack ? 'Rolling Back...' : 'Rollback Reassignments'}
              </Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </>
  );
};
