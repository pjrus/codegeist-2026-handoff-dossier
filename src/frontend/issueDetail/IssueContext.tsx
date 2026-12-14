import {
  Box,
  Heading,
  Inline,
  Lozenge,
  ProgressBar,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
} from '@forge/react';
import { AnalyzedTicket } from '../../engine/types';
import {
  cardRowStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
  riskAppearance,
} from '../styles';

interface IssueContextProps {
  analyzed: AnalyzedTicket;
  blockerCount: number;
}

export function IssueContext({ analyzed, blockerCount }: IssueContextProps) {
  const { issue } = analyzed;
  return (
    <>
      {/* Hero Issue Card */}
      <Box xcss={cardRowStyle}>
        <Stack space="space.150">
          <Inline spread="space-between" alignBlock="center">
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center">
                <Lozenge appearance="inprogress" isBold>
                  {issue.key}
                </Lozenge>
                <Lozenge>{issue.status}</Lozenge>
                <Lozenge appearance={riskAppearance(analyzed.riskLevel)} isBold>
                  {`${analyzed.riskLevel} Risk · ${analyzed.riskScore}/100`}
                </Lozenge>
              </Inline>
              <Heading as="h2">{issue.summary}</Heading>
              <Text>
                {`Owner: ${issue.assignee?.displayName ?? 'Unassigned'} · Priority: ${issue.priority}${issue.dueDate ? ` · Due ${issue.dueDate}` : ''} · Project: ${issue.projectKey}`}
              </Text>
            </Stack>
          </Inline>
          <ProgressBar
            value={analyzed.riskScore / 100}
            appearance={analyzed.riskScore >= 50 ? 'default' : 'success'}
          />
          {analyzed.riskFactors.length > 0 ? (
            <TagGroup>
              {analyzed.riskFactors.map((f) => (
                <Tag
                  key={f.label}
                  text={`${f.label} (+${f.points} pts)`}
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
        </Stack>
      </Box>

      {/* 4-Column KPI Row */}
      <Inline space="space.200" grow="fill">
        <Box xcss={analyzed.riskScore >= 75 ? kpiDangerStyle : analyzed.riskScore >= 50 ? kpiWarningStyle : kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Handoff Risk Score</Text>
            <Heading as="h2">{`${analyzed.riskScore}/100`}</Heading>
          </Stack>
        </Box>
        <Box xcss={blockerCount > 0 ? kpiDangerStyle : kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Blocker Links</Text>
            <Heading as="h2">{String(blockerCount)}</Heading>
          </Stack>
        </Box>
        <Box xcss={issue.docsChecked === false ? kpiNeutralStyle : analyzed.hasTribalKnowledgeGap ? kpiWarningStyle : kpiSuccessStyle}>
          <Stack space="space.050">
            <Text>Linked Confluence Docs</Text>
            <Heading as="h2">{issue.docsChecked === false ? 'Unknown' : String(analyzed.linkedPages.length)}</Heading>
          </Stack>
        </Box>
        <Box xcss={kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Discussion Comments</Text>
            <Heading as="h2">{String(issue.comments.length)}</Heading>
          </Stack>
        </Box>
      </Inline>

      {/* Description & Recent Comments */}
      <Box xcss={cardRowStyle}>
        <Stack space="space.150">
          <Heading as="h3">Description &amp; Context</Heading>
          <Text>
            {issue.description
              ? issue.description
              : 'No Jira description recorded on this issue.'}
          </Text>

          <Heading as="h4">{`Recent Comments (${issue.comments.length})`}</Heading>
          {issue.comments.length === 0 ? (
            <Text>No comments posted on this issue yet.</Text>
          ) : (
            <Stack space="space.100">
              {issue.comments.slice(-6).map((c, idx) => (
                <Box key={`${c.authorAccountId}-${idx}`} xcss={kpiNeutralStyle}>
                  <Stack space="space.050">
                    <Inline spread="space-between" alignBlock="center">
                      <Strong>{c.authorDisplayName}</Strong>
                      <Text>{c.created ? c.created.slice(0, 16).replace('T', ' ') : ''}</Text>
                    </Inline>
                    <Text>{c.excerpt}</Text>
                  </Stack>
                </Box>
              ))}
            </Stack>
          )}
        </Stack>
      </Box>
    </>
  );
}
