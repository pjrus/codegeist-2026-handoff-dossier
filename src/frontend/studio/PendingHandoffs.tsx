import { useState } from 'react';
import { Button, Inline, SectionMessage, Stack, Text } from '@forge/react';
import type { PendingHistoryPage, ResumeHandoffResult } from '../../engine/types';
import { invoke } from '../invoke';

export function PendingHandoffs({ recent, resuming, onResume }: {
  recent: Set<string>;
  resuming: boolean;
  onResume: (id: string) => Promise<ResumeHandoffResult | undefined>;
}) {
  const [page, setPage] = useState<PendingHistoryPage>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load(cursor?: string) {
    setLoading(true);
    setFailed(false);
    try {
      setPage(await invoke<PendingHistoryPage>('getPendingHandoffs', { cursor }));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  const older = page?.plans.filter(plan => !recent.has(plan.id)) ?? [];
  return (
    <Stack space="space.100">
      <Inline>
        <Button isDisabled={loading || resuming} onClick={() => void load(page?.nextCursor)}>
          {loading ? 'Searching…' : page?.nextCursor ? 'Search next 50 plans' : 'Find unfinished handoffs'}
        </Button>
      </Inline>
      {failed && <SectionMessage appearance="error"><Text>Could not search handoffs. Try again.</Text></SectionMessage>}
      {page && !failed && !older.length && <Text>No additional unfinished handoffs on this page.</Text>}
      {older.map(plan => (
        <Inline key={plan.id} space="space.100" alignBlock="center">
          <Text>{`${plan.outgoingDisplayName} · ${plan.executedAt.slice(0, 16)} UTC · ${plan.totalTickets} tickets`}</Text>
          <Button isDisabled={loading || resuming} onClick={async () => {
            const result = await onResume(plan.id);
            if (result && !result.executionPending && !result.dossierPending && !result.confluenceDossierError) {
              setPage(current => current && { ...current, plans: current.plans.filter(p => p.id !== plan.id) });
            }
          }}>Resume handoff</Button>
        </Inline>
      ))}
    </Stack>
  );
}
