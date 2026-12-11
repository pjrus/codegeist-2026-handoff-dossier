import React from 'react';
import {
  Box,
  Button,
  ButtonGroup,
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
}

function isPlanCoordinator(plan: ExecutedHandoffPlan, currentUserAccountId?: string): boolean {
  return Boolean(
    currentUserAccountId &&
      (currentUserAccountId === plan.executedByAccountId ||
        currentUserAccountId === plan.outgoingAccountId)
  );
}

function normalizeKey(issueKey: string): string {
  return issueKey.trim().toUpperCase();
}

function getRolledBackIssueKeySet(plan: ExecutedHandoffPlan | null): Set<string> {
  if (plan && 'rolledBackIssueKeys' in plan && Array.isArray(plan.rolledBackIssueKeys)) {
    return new Set(
      plan.rolledBackIssueKeys
        .filter((k): k is string => typeof k === 'string')
        .map(normalizeKey)
    );
  }
  return new Set<string>();
}

function getReclaimedIssueKeySet(plan: ExecutedHandoffPlan | null): Set<string> {
  return new Set((plan?.reclaimedIssueKeys ?? []).map(normalizeKey));
}

function getRemainingRollbackIssueKeys(plan: ExecutedHandoffPlan): string[] {
  const excludedKeys = new Set<string>([
    ...getRolledBackIssueKeySet(plan),
    ...getReclaimedIssueKeySet(plan),
  ]);
  return plan.tickets
    .filter((t) => t.reassigned && !excludedKeys.has(normalizeKey(t.issueKey)))
    .map((t) => t.issueKey);
}

function isDiffFullyReclaimed(diff: WelcomeBackDiff): boolean {
  return 'isFullyReclaimed' in diff && diff.isFullyReclaimed === true;
}

function resolveReclaimableCount(
  diff: WelcomeBackDiff,
  plan: ExecutedHandoffPlan | null,
  reclaimableCountOverride?: number
): number {
  if (typeof reclaimableCountOverride === 'number') {
    return reclaimableCountOverride;
  }
  if ('reclaimableCount' in diff && typeof diff.reclaimableCount === 'number') {
    return diff.reclaimableCount;
  }
  if (plan?.reclaimedAt || getRolledBackIssueKeySet(plan).size > 0) {
    const excludedKeys = new Set<string>([
      ...getReclaimedIssueKeySet(plan),
      ...getRolledBackIssueKeySet(plan),
    ]);
    return diff.tickets.filter((t) => !t.isDone && !excludedKeys.has(normalizeKey(t.issueKey)))
      .length;
  }
  return diff.stillOpenCount;
}

function isTicketAlreadyReclaimed(
  ticket: WelcomeBackDiff['tickets'][number],
  plan: ExecutedHandoffPlan | null
): boolean {
  if ('alreadyReclaimed' in ticket && ticket.alreadyReclaimed === true) {
    return true;
  }
  return getReclaimedIssueKeySet(plan).has(normalizeKey(ticket.issueKey));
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
}) => (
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
            Executed Handoff Plans are automatically persisted in Forge KVS so managers and Rovo
            Agents can audit continuity history anytime.
          </Text>
        </SectionMessage>
      ) : (
        <Stack space="space.150">
          {history.map((plan) => {
            const reassignedKeys = new Set(
              plan.tickets.filter((t) => t.reassigned).map((t) => t.issueKey)
            );
            const totalHandedOff = reassignedKeys.size || plan.reassignedCount;
            const acknowledgedCount = Object.keys(plan.acknowledgments ?? {}).filter((k) =>
              reassignedKeys.size > 0 ? reassignedKeys.has(k) : true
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
);

interface HandoffHistoryModalsProps {
  currentUserAccountId?: string;
  welcomeBackDiff: WelcomeBackDiff | null;
  welcomeBackPlan: ExecutedHandoffPlan | null;
  reclaimableCount?: number;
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
  reclaimableCount,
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
  const effectiveReclaimableCount = welcomeBackDiff
    ? resolveReclaimableCount(welcomeBackDiff, welcomeBackPlan, reclaimableCount)
    : 0;
  const hasReclaimedOpenTickets = welcomeBackDiff
    ? isDiffFullyReclaimed(welcomeBackDiff) ||
      welcomeBackDiff.tickets.some(
        (t) => !t.isDone && isTicketAlreadyReclaimed(t, welcomeBackPlan)
      )
    : false;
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
                          {isTicketAlreadyReclaimed(t, welcomeBackPlan) ? (
                            <Lozenge appearance="moved">Reclaimed</Lozenge>
                          ) : null}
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
              <Button appearance="subtle" onClick={onCloseWelcomeBack}>
                Close
              </Button>
              {canReclaim ? (
                <Button
                  appearance="primary"
                  isDisabled={reclaiming || effectiveReclaimableCount === 0}
                  onClick={onReclaimOpenTickets}
                >
                  {reclaiming
                    ? 'Reclaiming Open Tickets...'
                    : effectiveReclaimableCount === 0 && welcomeBackDiff.stillOpenCount > 0
                      ? hasReclaimedOpenTickets
                        ? 'Already Reclaimed'
                        : 'No Reclaimable Open Tickets'
                      : `Reclaim ${effectiveReclaimableCount} Still-Open Ticket(s)`}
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
                    This will reassign{' '}
                    <Strong>{remainingRollbackKeys.length} ticket(s)</Strong> back to{' '}
                    <Strong>{rollbackTargetPlan.outgoingDisplayName}</Strong> and post a rollback
                    audit comment on each reverted issue.
                  </Text>
                </SectionMessage>
                <Text>
                  <Strong>Affected issues:</Strong>{' '}
                  {remainingRollbackKeys.join(', ') || 'None'}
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
