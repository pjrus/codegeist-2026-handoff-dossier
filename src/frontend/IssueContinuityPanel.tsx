import React, { useEffect, useState } from 'react';
import { invoke, rovo } from '@forge/bridge';
import {
  Box,
  Button,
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
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
  xcss,
} from '@forge/react';
import { AnalyzedTicket, RiskLevel } from '../engine/types';

interface TicketBriefResponse {
  analyzed: AnalyzedTicket;
  briefText: string;
}

const panelBoxStyle = xcss({
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

function riskAppearance(level: RiskLevel): 'removed' | 'moved' | 'inprogress' | 'success' {
  if (level === 'Critical') return 'removed';
  if (level === 'High') return 'moved';
  if (level === 'Medium') return 'inprogress';
  return 'success';
}

export const IssueContinuityPanel: React.FC<{ issueKey: string }> = ({ issueKey }) => {
  const [data, setData] = useState<TicketBriefResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fallbackModalOpen, setFallbackModalOpen] = useState(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await invoke<TicketBriefResponse>('getTicketBrief', { issueKey });
        if (active) setData(res);
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load continuity card.');
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [issueKey]);

  const handleAskRovo = async () => {
    const prompt = `Give me a complete handoff continuity brief for ${issueKey}, highlighting blockers, tribal knowledge gaps, and who I should contact first.`;
    try {
      const enabled = await rovo.isEnabled();
      if (!enabled) {
        setFallbackModalOpen(true);
        return;
      }
      await rovo.open({
        type: 'forge',
        agentName: 'Baton Handoff Concierge',
        agentKey: 'baton-handoff-agent',
        prompt,
      });
    } catch {
      setFallbackModalOpen(true);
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

  const { analyzed, briefText } = data;
  const topCandidate = analyzed.recommendedReplacements[0];

  return (
    <Box xcss={panelBoxStyle}>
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

        <Inline space="space.300" spread="space-between">
          <Stack space="space.050">
            <Text>
              <Strong>Documentation Coverage</Strong>
            </Text>
            {analyzed.hasTribalKnowledgeGap ? (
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
            ) : (
              <Text>Single-user site — invite a teammate to rank backup owners</Text>
            )}
          </Stack>
        </Inline>

        <ModalTransition>
          {fallbackModalOpen ? (
            <Modal onClose={() => setFallbackModalOpen(false)}>
              <ModalHeader>
                <ModalTitle>Baton Continuity Brief — {issueKey}</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <SectionMessage appearance="information" title="Rovo Chat Sidebar Not Active on This Site">
                    <Text>
                      Rovo is either disabled or not yet activated on this Atlassian site. Enable
                      Rovo in Atlassian Admin to launch <Strong>Baton Handoff Concierge</Strong>{' '}
                      directly in the sidebar. Meanwhile, here is your live continuity brief:
                    </Text>
                  </SectionMessage>
                  <Text>{briefText}</Text>
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="primary" onClick={() => setFallbackModalOpen(false)}>
                  Close
                </Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};
