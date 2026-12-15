import React from 'react';
import { Link, SectionMessage, Stack, Strong, Text } from '@forge/react';
import { executionSummary } from '../engine/scoring';
import { ExecutedHandoffPlan } from '../engine/types';

export const ExecutionResultBanner: React.FC<{ executionResult: ExecutedHandoffPlan }> = ({
  executionResult,
}) => {
  if (executionResult.executionPending) {
    return (
      <SectionMessage appearance="warning" title="Handoff paused">
        <Text>{`${executionResult.reassignedCount} of ${executionResult.totalTickets} tickets reassigned. Open Handoff History and select Resume handoff.`}</Text>
      </SectionMessage>
    );
  }

  const failedTickets = executionResult.tickets.filter(
    (t) => !t.reassigned || !t.commentPosted || Boolean(t.error)
  );
  const { unverified } = executionSummary(executionResult);
  const hasDossierError = Boolean(
    executionResult.confluenceDossierError || executionResult.dossierPending
  );
  const appearance: 'success' | 'warning' | 'error' = unverified
    ? 'warning'
    : executionResult.reassignedCount === 0
      ? 'error'
      : failedTickets.length > 0 || hasDossierError
        ? 'warning'
        : 'success';
  const title = unverified
    ? 'Verify assignments in Jira'
    : executionResult.reassignedCount === 0
      ? `Handoff Failed — 0/${executionResult.totalTickets} tickets reassigned`
      : failedTickets.length > 0 || hasDossierError
        ? `Handoff Partially Completed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets reassigned`
        : `Handoff Executed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets updated`;

  return (
    <SectionMessage appearance={appearance} title={title}>
      <Stack space="space.100">
        <Text>
          {unverified
            ? `${executionResult.reassignedCount} confirmed, ${unverified} unverified. Check Jira before retrying.`
            : executionResult.reassignedCount === 0
              ? 'None of the selected Jira tickets could be reassigned. Check Jira Assign Issue permissions and review the errors below.'
              : executionResult.twgIngested
                ? `Reassigned ${executionResult.reassignedCount} ticket(s), synced to Teamwork Graph (${executionResult.twgEntityId}), and saved the Handoff Plan to Baton History.`
                : `Reassigned ${executionResult.reassignedCount} ticket(s) and saved the Handoff Plan to Baton History.`}
        </Text>
        {failedTickets.length > 0 ? (
          <Stack space="space.050">
            <Strong>Tickets with errors:</Strong>
            {failedTickets.slice(0, 6).map((t) => (
              <Text key={`exec-err-${t.issueKey}`}>
                {`• ${t.issueKey}: ${t.error ?? (t.reassigned ? 'Continuity brief comment failed' : 'Reassignment failed')}`}
              </Text>
            ))}
            {failedTickets.length > 6 ? (
              <Text>{`+${failedTickets.length - 6} more ticket error(s).`}</Text>
            ) : null}
          </Stack>
        ) : null}
        {executionResult.dossierPending && !executionResult.confluenceDossierError ? (
          <Text>Retry dossier publication from Handoff History.</Text>
        ) : null}
        {executionResult.confluenceDossierError ? (
          <Text>{executionResult.confluenceDossierError}</Text>
        ) : null}
        {executionResult.confluenceDossierUrl ? (
          <Link href={executionResult.confluenceDossierUrl} openNewTab>
            Open Published Confluence Handoff Dossier
          </Link>
        ) : null}
      </Stack>
    </SectionMessage>
  );
};
