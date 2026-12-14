import { Box, Heading, Inline, ProgressBar, Stack, Strong, Text } from '@forge/react';
import { HandoffPreview } from '../../engine/types';
import {
  cardRowStyle as cardStyle,
  kpiDangerStyle,
  kpiNeutralStyle,
  kpiSuccessStyle,
  kpiWarningStyle,
} from '../styles';

interface GapCoverageSummaryProps {
  preview: HandoffPreview;
  gapCount: number;
  undocumentedCount: number;
  soloDocCount: number;
}

export function GapCoverageSummary({ preview, gapCount, undocumentedCount, soloDocCount }: GapCoverageSummaryProps) {
  const unchecked = preview.uncheckedTicketCount ?? 0;
  const checked = preview.totalOpenTickets - unchecked;
  const documentedTicketCount = preview.tickets.filter(t => t.linkedPages.length > 0).length;
  const docCoveragePct =
    checked > 0 ? Math.round((documentedTicketCount / checked) * 100) : 0;

  return (
    <>
      {/* Full-Width 4-Column KPI Row */}
      <Inline space="space.200" grow="fill">
        <Box
          xcss={
            !checked ? kpiNeutralStyle : docCoveragePct >= 75
              ? kpiSuccessStyle
              : docCoveragePct >= 40
                ? kpiWarningStyle
                : kpiDangerStyle
          }
        >
          <Stack space="space.050">
            <Text>Documentation Coverage</Text>
            <Heading as="h2">{checked ? `${docCoveragePct}%` : 'N/A'}</Heading>
          </Stack>
        </Box>
        <Box xcss={gapCount > 0 ? kpiDangerStyle : kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Open Knowledge Gaps</Text>
            <Heading as="h2">{String(gapCount)}</Heading>
          </Stack>
        </Box>
        <Box xcss={undocumentedCount > 0 ? kpiWarningStyle : kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Undocumented Tickets</Text>
            <Heading as="h2">{String(undocumentedCount)}</Heading>
          </Stack>
        </Box>
        <Box xcss={soloDocCount > 0 ? kpiWarningStyle : kpiNeutralStyle}>
          <Stack space="space.050">
            <Text>Solo-Maintained Docs</Text>
            <Heading as="h2">{String(soloDocCount)}</Heading>
          </Stack>
        </Box>
      </Inline>

      {/* Live Documentation Coverage Bar */}
      <Box xcss={cardStyle}>
        <Stack space="space.100">
          <Inline spread="space-between" alignBlock="center">
            <Strong>Handoff Documentation Readiness</Strong>
            <Text>
              {`${documentedTicketCount} of ${checked} checked tickets documented · ${unchecked} unverified · ${soloDocCount} solo-maintained page${soloDocCount === 1 ? '' : 's'}`}
            </Text>
          </Inline>
          {checked > 0 && <ProgressBar
            value={docCoveragePct / 100}
            appearance={docCoveragePct >= 75 ? 'success' : 'default'}
          />}
        </Stack>
      </Box>
    </>
  );
}
