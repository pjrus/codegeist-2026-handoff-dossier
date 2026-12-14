import React, { useEffect, useRef, useState } from 'react';
import { invoke } from './invoke';
import {
  Box,
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
} from '@forge/react';
import {
  AcknowledgeHandoffResult,
  ActiveTicketHandoff,
  AnalyzedTicket,
} from '../engine/types';
import { openBatonRovoAgent } from './rovoHelper';
import { RovoFallbackModal } from './RovoFallbackModal';
import { cardRowStyle, kpiInfoStyle, kpiSuccessStyle, riskAppearance } from './styles';

interface TicketBriefResponse {
  analyzed: AnalyzedTicket;
  briefText: string;
  activeHandoff?: ActiveTicketHandoff;
}

function formatDisplayDate(value?: string): string {
  if (!value) return '';
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]) - 1;
    const day = Number(dateOnlyMatch[3]);
    return new Date(year, month, day).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export const IssueContinuityPanel: React.FC<{ issueKey: string }> = ({ issueKey }) => {
  const [data, setData] = useState<TicketBriefResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fallbackModalOpen, setFallbackModalOpen] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);
  const [recommendationsLoaded, setRecommendationsLoaded] = useState(false);
  const [loadingRecommendations, setLoadingRecommendations] = useState(false);
  const requestIdRef = useRef(0);

  useEffect(() => {
    const reqId = ++requestIdRef.current;
    const load = async () => {
      setLoading(true);
      setError(null);
      setAckError(null);
      setAcknowledging(false);
      setRecommendationsLoaded(false);
      setLoadingRecommendations(false);
      try {
        // Lightweight initial load: skips project-wide WIP JQL and Teamwork Graph queries on every issue view
        const res = await invoke<TicketBriefResponse>('getTicketBrief', {
          issueKey,
          includeRecommendations: false,
        });
        if (reqId === requestIdRef.current) setData(res);
      } catch (err) {
        if (reqId === requestIdRef.current) {
          setError(err instanceof Error ? err.message : 'Unable to load continuity card.');
        }
      } finally {
        if (reqId === requestIdRef.current) setLoading(false);
      }
    };
    void load();
    return () => {
      requestIdRef.current += 1;
    };
  }, [issueKey]);

  const handleLoadRecommendations = async () => {
    if (loadingRecommendations) return;
    const reqId = ++requestIdRef.current;
    setLoadingRecommendations(true);
    try {
      const res = await invoke<TicketBriefResponse>('getTicketBrief', {
        issueKey,
        includeRecommendations: true,
      });
      if (reqId !== requestIdRef.current) return;
      setData(res);
      setRecommendationsLoaded(true);
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to rank backup owners.');
    } finally {
      if (reqId === requestIdRef.current) {
        setLoadingRecommendations(false);
      }
    }
  };

  const handleAskRovo = async () => {
    const prompt = `Give me a complete handoff continuity brief for ${issueKey}, highlighting blockers, tribal knowledge gaps, and who I should contact first.`;
    const opened = await openBatonRovoAgent(prompt);
    if (!opened) setFallbackModalOpen(true);
  };

  const handleAcknowledgeHandoff = async () => {
    if (!data?.activeHandoff || acknowledging) return;
    const reqId = requestIdRef.current;
    setAcknowledging(true);
    setAckError(null);
    try {
      const res = await invoke<AcknowledgeHandoffResult>('acknowledgeHandoff', {
        issueKey,
        planId: data.activeHandoff.planId,
      });
      if (reqId !== requestIdRef.current) return;
      setData((prev) =>
        prev && prev.activeHandoff
          ? {
              ...prev,
              activeHandoff: {
                ...prev.activeHandoff,
                acknowledged: true,
                acknowledgment: res.acknowledgment,
              },
            }
          : prev
      );
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      setAckError(
        err instanceof Error ? err.message : 'Unable to acknowledge handoff. Please try again.'
      );
    } finally {
      if (reqId === requestIdRef.current) {
        setAcknowledging(false);
      }
    }
  };

  if (loading) {
    return (
      <Box padding="space.200">
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" />
          <Text>Computing Baton continuity signals for {issueKey}...</Text>
        </Inline>
      </Box>
    );
  }

  if (error || !data) {
    return (
      <SectionMessage appearance="warning" title="Baton Continuity Card unavailable">
        <Text>{error ?? 'No continuity data found for this issue.'}</Text>
      </SectionMessage>
    );
  }

  const { analyzed, briefText, activeHandoff } = data;
  const topCandidate = analyzed.recommendedReplacements[0];

  const leaveWindowLabel =
    activeHandoff?.leaveStartDate && activeHandoff?.returnDate
      ? `Leave window: ${formatDisplayDate(activeHandoff.leaveStartDate)} – Return ${formatDisplayDate(activeHandoff.returnDate)}`
      : activeHandoff?.leaveStartDate
        ? `Leave starts: ${formatDisplayDate(activeHandoff.leaveStartDate)}`
        : activeHandoff?.returnDate
          ? `Expected return: ${formatDisplayDate(activeHandoff.returnDate)}`
          : null;

  return (
    <Box xcss={cardRowStyle}>
      <Stack space="space.200">
        <Inline spread="space-between" alignBlock="center">
          <Inline space="space.100" alignBlock="center">
            <Heading as="h4">Baton Continuity Card</Heading>
            <Lozenge appearance={riskAppearance(analyzed.riskLevel)} isBold>
              {`${analyzed.riskLevel} Risk · ${analyzed.riskScore}/100`}
            </Lozenge>
          </Inline>
          <Button appearance="primary" onClick={handleAskRovo}>
            Ask Baton Rovo Agent
          </Button>
        </Inline>

        <ProgressBar
          value={analyzed.riskScore / 100}
          appearance={analyzed.riskScore >= 50 ? 'default' : 'success'}
          ariaLabel={`Continuity risk score ${analyzed.riskScore} out of 100`}
        />

        {analyzed.riskFactors.length > 0 ? (
          <TagGroup>
            {analyzed.riskFactors.map((f) => (
              <Tag
                key={f.label}
                text={`${f.label} (+${f.points})`}
                color={
                  analyzed.riskScore >= 75
                    ? 'redLight'
                    : analyzed.riskScore >= 50
                      ? 'yellowLight'
                      : 'standard'
                }
              />
            ))}
          </TagGroup>
        ) : null}

        {activeHandoff ? (
          <Box xcss={activeHandoff.acknowledged ? kpiSuccessStyle : kpiInfoStyle}>
            <Stack space="space.100">
              <Inline spread="space-between" alignBlock="center">
                <Inline space="space.100" alignBlock="center">
                  <Text>
                    <Strong>Active Baton Handoff</Strong>
                  </Text>
                  <Lozenge
                    appearance={activeHandoff.acknowledged ? 'success' : 'moved'}
                    isBold
                  >
                    {activeHandoff.acknowledged ? 'Acknowledged' : 'Pending Acknowledgment'}
                  </Lozenge>
                </Inline>
                {!activeHandoff.acknowledged && activeHandoff.canAcknowledge !== false ? (
                  <Button
                    appearance="primary"
                    onClick={handleAcknowledgeHandoff}
                    isDisabled={acknowledging}
                  >
                    {acknowledging ? 'Acknowledging...' : 'Acknowledge Handoff'}
                  </Button>
                ) : null}
              </Inline>

              <Text>
                Handed off by <Strong>{activeHandoff.outgoingDisplayName}</Strong> to{' '}
                <Strong>{activeHandoff.incomingDisplayName}</Strong> on{' '}
                {formatDisplayDate(activeHandoff.handedOffAt)}.
              </Text>

              {leaveWindowLabel ? <Text>{leaveWindowLabel}</Text> : null}

              {activeHandoff.acknowledged && activeHandoff.acknowledgment ? (
                <Text>
                  Acknowledged by{' '}
                  <Strong>{activeHandoff.acknowledgment.acknowledgedByDisplayName}</Strong> on{' '}
                  {formatDisplayDate(activeHandoff.acknowledgment.acknowledgedAt)}.
                </Text>
              ) : activeHandoff.acknowledged ? (
                <Text>Handoff acknowledged.</Text>
              ) : activeHandoff.canAcknowledge === false ? (
                <Text>
                  Waiting for {activeHandoff.incomingDisplayName} to acknowledge this handoff.
                </Text>
              ) : (
                <Text>
                  Confirm you have reviewed the continuity context and accepted ownership of this
                  ticket.
                </Text>
              )}

              {ackError ? (
                <SectionMessage appearance="error" title="Could not acknowledge handoff">
                  <Text>{ackError}</Text>
                </SectionMessage>
              ) : null}
            </Stack>
          </Box>
        ) : null}

        <Inline space="space.300" spread="space-between">
          <Stack space="space.050">
            <Text>
              <Strong>Documentation Coverage</Strong>
            </Text>
            {analyzed.issue.docsChecked === false ? (
              <Lozenge appearance="moved">Unable to verify links</Lozenge>
            ) : analyzed.hasTribalKnowledgeGap ? (
              <Lozenge appearance="removed" isBold>
                Tribal Knowledge Gap — No Linked Confluence Spec
              </Lozenge>
            ) : analyzed.linkedPages.length > 0 ? (
              <Stack space="space.050">
                {analyzed.linkedPages.map((p) => (
                  <Link key={p.id} href={p.url} openNewTab>
                    {p.title}
                  </Link>
                ))}
              </Stack>
            ) : (
              <Lozenge appearance="default">No Linked Confluence Docs</Lozenge>
            )}
          </Stack>

          <Stack space="space.050">
            <Text>
              <Strong>Top Recommended Backup Owner</Strong>
            </Text>
            {topCandidate ? (
              <Text>
                {`${topCandidate.displayName} (Score ${topCandidate.score} · ${topCandidate.reasons[0] ?? 'Available'})`}
              </Text>
            ) : recommendationsLoaded ? (
              <Text>Single-user site — invite a teammate to rank backup owners</Text>
            ) : (
              <Button
                appearance="subtle"
                onClick={handleLoadRecommendations}
                isDisabled={loadingRecommendations}
              >
                {loadingRecommendations ? 'Ranking backup owners...' : 'Find Recommended Backup Owner'}
              </Button>
            )}
          </Stack>
        </Inline>

        <RovoFallbackModal
          isOpen={fallbackModalOpen}
          title={`Baton Continuity Brief — ${issueKey}`}
          onClose={() => setFallbackModalOpen(false)}
          infoBody={
            <Text>
              Rovo is either disabled or not yet activated on this Atlassian site. Enable Rovo in
              Atlassian Admin to launch <Strong>Baton Handoff Concierge</Strong> directly in the
              sidebar. Meanwhile, here is your live continuity brief:
            </Text>
          }
          content={briefText}
          closeLabel="Close"
        />
      </Stack>
    </Box>
  );
};
