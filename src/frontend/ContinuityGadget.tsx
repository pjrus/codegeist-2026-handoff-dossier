import React, { useEffect, useState } from 'react';
import { Box, Heading, Link, ProgressBar, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import type { getContinuityDashboard } from '../engine/handoffService';
import { invoke } from './invoke';

type Dashboard = Awaited<ReturnType<typeof getContinuityDashboard>>;

export function ContinuityGadget() {
  const [data, setData] = useState<Dashboard | null>();
  useEffect(() => {
    let current = true;
    invoke<Dashboard>('getContinuityDashboard').then(
      result => { if (current) setData(result); },
      () => { if (current) setData(null); }
    );
    return () => { current = false; };
  }, []);

  if (data === undefined) return <Spinner label="Scanning team continuity" />;
  if (!data) return (
    <SectionMessage appearance="error">
      <Text>Could not load continuity data. Check Jira access and refresh the gadget.</Text>
    </SectionMessage>
  );
  return (
    <Box padding="space.150">
      <Stack space="space.100">
        {data.partial && <SectionMessage appearance="warning">
          <Text>Partial scan. Some issues, people or Confluence pages could not be included.</Text>
        </SectionMessage>}
        {data.empty ? <Text>No open work or solo-maintained pages found in this scan.</Text> : (
          <Stack space="space.100">
            <Heading as="h3">{`Team resilience · ${data.resilience}/100`}</Heading>
            <ProgressBar value={data.resilience / 100} />
            <Text>{`Critical single points of failure · ${data.critical}`}</Text>
            <Text>{`Undocumented high-risk issues · ${data.undocumented}`}</Text>
          </Stack>
        )}
        <Text>{data.active === null ? 'Handoff history unavailable' :
          `Active handoffs · ${data.active} (last ${data.historyCount} visible plans)`}</Text>
        {data.studioUrl && <Link href={data.studioUrl}>Open Handoff Studio</Link>}
      </Stack>
    </Box>
  );
}
