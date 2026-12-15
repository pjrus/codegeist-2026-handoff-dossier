import { useEffect, useState } from 'react';
import { Box, SectionMessage, Spinner, Text } from '@forge/react';
import type { ContinuityDashboardResult } from '../engine/handoffService';
import { ContinuityCard } from './ContinuityCard';
import { invoke } from './invoke';

export function ContinuityGadget() {
  const [data, setData] = useState<ContinuityDashboardResult | null>();

  useEffect(() => {
    let current = true;
    invoke<ContinuityDashboardResult>('getContinuityDashboard').then(
      (result) => {
        if (current) setData(result);
      },
      () => {
        if (current) setData(null);
      }
    );
    return () => {
      current = false;
    };
  }, []);

  if (data === undefined) {
    return (
      <Box padding="space.150">
        <Spinner label="Scanning team continuity" />
      </Box>
    );
  }

  if (!data) {
    return (
      <Box padding="space.150">
        <SectionMessage appearance="error" title="Could not load continuity data">
          <Text>Check Jira access and refresh the gadget.</Text>
        </SectionMessage>
      </Box>
    );
  }

  return (
    <Box padding="space.100">
      <ContinuityCard data={data} />
    </Box>
  );
}
