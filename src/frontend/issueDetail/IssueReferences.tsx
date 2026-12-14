import {
  Box,
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import { AnalyzedTicket } from '../../engine/types';
import { cardRowStyle, kpiNeutralStyle } from '../styles';
import type { IssueLinkSummary } from '../../engine/types';

interface IssueReferencesProps {
  analyzed: AnalyzedTicket;
  blockerLinks: IssueLinkSummary[];
  onSelectIssue: (issueKey: string) => void;
}

export function IssueReferences({ analyzed, blockerLinks, onSelectIssue }: IssueReferencesProps) {
  const { issue } = analyzed;
  const otherLinks = issue.links.filter((l) => !l.isBlocker);
  return (
    <Inline space="space.200" grow="fill">
      <Box xcss={cardRowStyle}>
        <Stack space="space.100">
          <Heading as="h3">{`Dependencies & Links (${issue.links.length})`}</Heading>
          {issue.links.length === 0 ? (
            <Text>No Jira issue dependencies linked.</Text>
          ) : (
            <Stack space="space.100">
              {[...blockerLinks, ...otherLinks].map((l, idx) => (
                <Inline
                  key={`${l.linkedIssueKey}-${idx}`}
                  space="space.100"
                  alignBlock="center"
                >
                  <Lozenge appearance={l.isBlocker ? 'removed' : 'default'}>
                    {l.type}
                  </Lozenge>
                  <Button
                    appearance="subtle"
                    spacing="compact"
                    onClick={() => onSelectIssue(l.linkedIssueKey)}
                  >
                    {l.linkedIssueKey}
                  </Button>
                  <Text>{l.linkedIssueSummary}</Text>
                </Inline>
              ))}
            </Stack>
          )}
        </Stack>
      </Box>

      <Box xcss={cardRowStyle}>
        <Stack space="space.100">
          <Heading as="h3">
            {analyzed.issue.docsChecked === false ? 'Linked Confluence Documentation' : `Linked Confluence Documentation (${analyzed.linkedPages.length})`}
          </Heading>
          {analyzed.issue.docsChecked === false ? (
            <SectionMessage appearance="warning" title="Unable to verify documentation">
              <Text>Check the links in Jira before creating a runbook.</Text>
            </SectionMessage>
          ) : analyzed.linkedPages.length === 0 ? (
            <SectionMessage
              appearance={analyzed.hasTribalKnowledgeGap ? 'warning' : 'information'}
              title={
                analyzed.hasTribalKnowledgeGap
                  ? 'Tribal Knowledge Gap Detected'
                  : 'No Linked Confluence Pages'
              }
            >
              <Text>
                No Confluence spec or runbook is attached yet. Click{' '}
                <Strong>Draft &amp; Link Runbook</Strong> above to generate one from this
                ticket&apos;s context.
              </Text>
            </SectionMessage>
          ) : (
            <Stack space="space.100">
              {analyzed.linkedPages.map((p) => (
                <Box key={p.id} xcss={kpiNeutralStyle}>
                  <Stack space="space.050">
                    <Link href={p.url} openNewTab>
                      <Strong>{p.title}</Strong>
                    </Link>
                    {p.spaceKey ? <Text>{`Space: ${p.spaceKey}`}</Text> : null}
                  </Stack>
                </Box>
              ))}
            </Stack>
          )}
        </Stack>
      </Box>
    </Inline>
  );
}
