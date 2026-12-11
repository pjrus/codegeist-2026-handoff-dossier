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
  const totalOpenTickets = preview?.totalOpenTickets ?? 0;
  const documentedTicketCount = preview
    ? preview.tickets.filter((t) => t.linkedPages.length > 0).length
    : 0;
  const docCoveragePct =
    totalOpenTickets > 0 ? Math.round((documentedTicketCount / totalOpenTickets) * 100) : 100;

  return (
    <>
      {/* Full-Width 4-Column KPI Row */}
      <Inline space="space.200" grow="fill">
        <Box
          xcss={
            docCoveragePct >= 75
              ? kpiSuccessStyle
              : docCoveragePct >= 40
                ? kpiWarningStyle
                : kpiDangerStyle
          }
        >
          <Stack space="space.050">
            <Text>Documentation Coverage</Text>
            <Heading as="h2">{`${docCoveragePct}%`}</Heading>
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
              {`${documentedTicketCount} of ${totalOpenTickets} open tickets documented · ${soloDocCount} solo-maintained page${soloDocCount === 1 ? '' : 's'}`}
            </Text>
          </Inline>
          <ProgressBar
            value={docCoveragePct / 100}
            appearance={docCoveragePct >= 75 ? 'success' : 'default'}
          />
        </Stack>
      </Box>
    </>
  );
}
