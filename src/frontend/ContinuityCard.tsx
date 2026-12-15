import React from 'react';
import {
  Box,
  Heading,
  Inline,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import type {
  ContinuityDashboardResult,
  ContinuityPlanDashboard,
  ContinuityTeamDashboard,
} from '../engine/handoffService';
import { normalizeIssueKey } from '../engine/queryUtils';
import {
  cardRowStyle,
  kpiDangerStyle,
  kpiInfoStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
  riskAppearance,
  sectionBoxStyle,
} from './styles';

function resilienceLozenge(score: number): {
  label: string;
  appearance: 'success' | 'moved' | 'removed';
} {
  if (score >= 70) return { label: 'Healthy', appearance: 'success' };
  if (score >= 45) return { label: 'Watch', appearance: 'moved' };
  return { label: 'At Risk', appearance: 'removed' };
}

function planStatusLozenge(summary?: ContinuityPlanDashboard['status']): {
  label: string;
  appearance: 'success' | 'moved' | 'removed' | 'inprogress' | 'default';
} {
  switch (summary?.status) {
    case 'active':
      return { label: 'Active Handoff', appearance: 'inprogress' };
    case 'reclaimed':
      return { label: 'Reclaimed', appearance: 'success' };
    case 'partially-restored':
      return { label: 'Partially Restored', appearance: 'moved' };
    case 'rolled-back':
      return { label: 'Rolled Back', appearance: 'removed' };
    case 'pending':
      return { label: 'Pending Resume', appearance: 'moved' };
    case 'verification-required':
      return { label: 'Needs Verification', appearance: 'moved' };
    case 'no-confirmed-assignments':
      return { label: 'No Confirmed Assignments', appearance: 'default' };
    default:
      return { label: 'Recorded', appearance: 'default' };
  }
}

const TeamContinuityView: React.FC<{ data: ContinuityTeamDashboard }> = ({ data }) => {
  const health = resilienceLozenge(data.resilience);

  return (
    <Box xcss={sectionBoxStyle}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center">
          <Inline space="space.100" alignBlock="center">
            <Heading as="h3">Baton — Team Continuity</Heading>
            {data.projectKey ? (
              <Lozenge appearance="inprogress">{data.projectKey}</Lozenge>
            ) : (
              <Lozenge appearance="default">Site-wide</Lozenge>
            )}
          </Inline>
          {!data.empty ? (
            <Lozenge appearance={health.appearance} isBold>
              {`${health.label} · ${data.resilience}/100`}
            </Lozenge>
          ) : null}
        </Inline>

        {data.partial ? (
          <SectionMessage appearance="warning">
            <Text>
              Partial scan. Some issues, teammates, or Confluence pages could not be included under
              your permissions.
            </Text>
          </SectionMessage>
        ) : null}

        {data.empty ? (
          <Text>No open work or solo-maintained Confluence pages found in this scope.</Text>
        ) : (
          <Stack space="space.150">
            <ProgressBar
              value={Math.max(0, Math.min(1, data.resilience / 100))}
              appearance={data.resilience >= 70 ? 'success' : 'default'}
              ariaLabel={`Team resilience ${data.resilience} out of 100`}
            />

            <Inline space="space.150" grow="fill">
              <Box xcss={data.resilience >= 70 ? kpiSuccessStyle : data.resilience >= 45 ? kpiWarningStyle : kpiDangerStyle}>
                <Stack space="space.050">
                  <Text>Team Resilience</Text>
                  <Heading as="h3">{`${data.resilience}/100`}</Heading>
                </Stack>
              </Box>
              <Box xcss={data.critical > 0 ? kpiDangerStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Critical SPOFs</Text>
                  <Heading as="h3">{String(data.critical)}</Heading>
                </Stack>
              </Box>
              <Box xcss={data.undocumented > 0 ? kpiWarningStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Undocumented High-Risk</Text>
                  <Heading as="h3">{String(data.undocumented)}</Heading>
                </Stack>
              </Box>
              <Box xcss={data.active && data.active > 0 ? kpiInfoStyle : kpiNeutralStyle}>
                <Stack space="space.050">
                  <Text>Active Handoffs</Text>
                  <Heading as="h3">{data.active === null ? '—' : String(data.active)}</Heading>
                </Stack>
              </Box>
            </Inline>
          </Stack>
        )}

        {data.active === null ? (
          <Text>Handoff history unavailable for this account.</Text>
        ) : data.activePlans.length > 0 ? (
          <Stack space="space.100">
            <Strong>
              {`Active Handoff Coverage (${data.active} of last ${data.historyCount ?? data.activePlans.length} visible plans)`}
            </Strong>
            {data.activePlans.map((plan) => (
              <Box key={plan.id} xcss={cardRowStyle}>
                <Inline spread="space-between" alignBlock="center">
                  <Inline space="space.100" alignBlock="center">
                    <Strong>{plan.outgoingDisplayName}</Strong>
                    <Lozenge appearance="inprogress">
                      {`${plan.reassignedCount}/${plan.totalTickets} covered`}
                    </Lozenge>
                    {plan.criticalOrHighRiskCount > 0 ? (
                      <Lozenge appearance="moved">
                        {`${plan.criticalOrHighRiskCount} High/Crit`}
                      </Lozenge>
                    ) : null}
                    {plan.returnDate ? (
                      <Lozenge appearance="default">{`Returns ${plan.returnDate}`}</Lozenge>
                    ) : null}
                  </Inline>
                  {plan.studioPlanUrl ? (
                    <Link href={plan.studioPlanUrl} openNewTab>
                      Review plan
                    </Link>
                  ) : null}
                </Inline>
              </Box>
            ))}
          </Stack>
        ) : (
          <Text>
            {`No active handoffs in the last ${data.historyCount ?? 0} visible plan(s).`}
          </Text>
        )}

        {data.studioUrl ? (
          <Inline space="space.150" alignBlock="center">
            <Link href={data.studioUrl} openNewTab>
              Open Baton Handoff Studio
            </Link>
          </Inline>
        ) : null}
      </Stack>
    </Box>
  );
};

const PinnedPlanView: React.FC<{ data: ContinuityPlanDashboard }> = ({ data }) => {
  if (data.accessDenied || !data.plan) {
    return (
      <SectionMessage
        appearance="information"
        title="Handoff Dossier restricted or unavailable"
      >
        <Stack space="space.100">
          <Text>
            Baton enforces your Jira issue permissions before displaying handoff details. Verify the
            configured Plan ID or open Baton Handoff Studio to inspect plans visible to your
            account.
          </Text>
          {data.studioUrl ? (
            <Link href={data.studioUrl} openNewTab>
              Open Baton Handoff Studio
            </Link>
          ) : null}
        </Stack>
      </SectionMessage>
    );
  }

  const { plan } = data;
  const statusBadge = planStatusLozenge(data.status);
  const totalHandedOff = data.totalHandedOff ?? plan.reassignedCount;
  const acknowledgedCount = data.acknowledgedCount ?? 0;
  const displayedTickets = plan.tickets.slice(0, 8);

  return (
    <Box xcss={sectionBoxStyle}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center">
          <Inline space="space.100" alignBlock="center">
            <Heading as="h3">{`Handoff Dossier · ${plan.outgoingDisplayName}`}</Heading>
            <Lozenge appearance={statusBadge.appearance} isBold>
              {statusBadge.label}
            </Lozenge>
            {plan.projectKey ? (
              <Lozenge appearance="default">{plan.projectKey}</Lozenge>
            ) : null}
          </Inline>
          <Text>{plan.executedAt.slice(0, 16).replace('T', ' ')}</Text>
        </Inline>

        {plan.leaveStartDate || plan.returnDate ? (
          <Text>
            {`Coverage window: ${plan.leaveStartDate ?? 'Active'} → ${plan.returnDate ?? 'TBD'}`}
          </Text>
        ) : null}

        {plan.notes ? (
          <SectionMessage appearance="information" title="Handoff Notes">
            <Text>{plan.notes}</Text>
          </SectionMessage>
        ) : null}

        <Inline space="space.150" grow="fill">
          <Box xcss={kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Reassigned Tickets</Text>
              <Heading as="h3">{`${plan.reassignedCount}/${plan.totalTickets}`}</Heading>
            </Stack>
          </Box>
          <Box xcss={plan.criticalOrHighRiskCount > 0 ? kpiWarningStyle : kpiNeutralStyle}>
            <Stack space="space.050">
              <Text>Critical / High Risk</Text>
              <Heading as="h3">{String(plan.criticalOrHighRiskCount)}</Heading>
            </Stack>
          </Box>
          <Box
            xcss={
              totalHandedOff > 0 && acknowledgedCount >= totalHandedOff
                ? kpiSuccessStyle
                : kpiInfoStyle
            }
          >
            <Stack space="space.050">
              <Text>Acknowledgments</Text>
              <Heading as="h3">{`${acknowledgedCount}/${totalHandedOff}`}</Heading>
            </Stack>
          </Box>
        </Inline>

        {displayedTickets.length > 0 ? (
          <Stack space="space.100">
            <Strong>Permission-Checked Assignments</Strong>
            {displayedTickets.map((ticket) => {
              const displayKey = ticket.currentIssueKey ?? ticket.issueKey;
              const ack =
                plan.acknowledgments?.[normalizeIssueKey(ticket.issueKey)] ??
                plan.acknowledgments?.[ticket.issueKey];
              return (
                <Box key={ticket.issueKey} xcss={cardRowStyle}>
                  <Inline spread="space-between" alignBlock="center">
                    <Stack space="space.050">
                      <Inline space="space.100" alignBlock="center">
                        <Strong>{displayKey}</Strong>
                        <Lozenge appearance={riskAppearance(ticket.riskLevel)}>
                          {`${ticket.riskLevel} · ${ticket.riskScore}`}
                        </Lozenge>
                        {ticket.reassigned ? (
                          <Lozenge appearance={ack ? 'success' : 'default'}>
                            {ack ? 'Acknowledged' : 'Pending Ack'}
                          </Lozenge>
                        ) : (
                          <Lozenge appearance="removed">Not reassigned</Lozenge>
                        )}
                      </Inline>
                      <Text>{ticket.summary}</Text>
                    </Stack>
                    <Text>{`Backup: ${ticket.newAssigneeDisplayName}`}</Text>
                  </Inline>
                </Box>
              );
            })}
            {plan.tickets.length > displayedTickets.length ? (
              <Text>{`+${plan.tickets.length - displayedTickets.length} more ticket(s) in Baton Handoff Studio.`}</Text>
            ) : null}
          </Stack>
        ) : (
          <Text>No visible Jira tickets are included in this handoff plan for your account.</Text>
        )}

        <Inline space="space.200" alignBlock="center">
          {data.studioPlanUrl ? (
            <Link href={data.studioPlanUrl} openNewTab>
              Open Plan in Baton Handoff Studio
            </Link>
          ) : data.studioUrl ? (
            <Link href={data.studioUrl} openNewTab>
              Open Baton Handoff Studio
            </Link>
          ) : null}
        </Inline>
      </Stack>
    </Box>
  );
};

export const ContinuityCard: React.FC<{ data: ContinuityDashboardResult }> = ({ data }) => {
  if (data.mode === 'plan') {
    return <PinnedPlanView data={data} />;
  }
  return <TeamContinuityView data={data} />;
};
