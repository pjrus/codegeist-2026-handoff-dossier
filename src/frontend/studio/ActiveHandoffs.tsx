import { Button, Inline, SectionMessage, Stack, Strong, Text } from '@forge/react';
import type { ActiveHandoffBannerEntry } from '../useHistoryLifecycle';

interface ActiveHandoffsProps {
  activeHandoffBannerPlans: ActiveHandoffBannerEntry[];
  returningSoonCount: number;
  welcomeBackLoading: boolean;
  handleOpenWelcomeBack: (planId: string) => Promise<void>;
  onViewHistory: () => void;
}

export function ActiveHandoffs({
  activeHandoffBannerPlans, returningSoonCount, welcomeBackLoading, handleOpenWelcomeBack, onViewHistory,
}: ActiveHandoffsProps) {
  return activeHandoffBannerPlans.length > 0 ? (
    <SectionMessage
      appearance={returningSoonCount > 0 ? 'warning' : 'discovery'}
      title={
        returningSoonCount > 0
          ? `Returning Soon — ${returningSoonCount} active handoff${returningSoonCount === 1 ? '' : 's'} approaching return date`
          : `Active Handoffs — ${activeHandoffBannerPlans.length} un-reclaimed handoff plan${activeHandoffBannerPlans.length === 1 ? '' : 's'}`
      }
    >
      <Stack space="space.100">
        {activeHandoffBannerPlans.slice(0, 3).map(({ plan, daysUntilReturn }) => {
          const returnLabel =
            daysUntilReturn === null
              ? `Handed off ${plan.executedAt.slice(0, 10)}`
              : daysUntilReturn < 0
                ? `Return overdue (${plan.returnDate})`
                : daysUntilReturn === 0
                  ? `Returning today (${plan.returnDate})`
                  : `Returns in ${daysUntilReturn}d (${plan.returnDate})`;
          return (
            <Inline key={plan.id} spread="space-between" alignBlock="center">
              <Text>
                <Strong>{plan.outgoingDisplayName}</Strong>
                {` · ${plan.reassignedCount} ticket${plan.reassignedCount === 1 ? '' : 's'} · ${returnLabel}`}
              </Text>
              <Button
                appearance="default"
                isDisabled={welcomeBackLoading}
                onClick={() => handleOpenWelcomeBack(plan.id)}
              >
                {welcomeBackLoading ? 'Loading...' : 'Welcome Back Catch-Up'}
              </Button>
            </Inline>
          );
        })}
        {activeHandoffBannerPlans.length > 3 ? (
          <Inline space="space.100" alignBlock="center">
            <Text>
              {`+${activeHandoffBannerPlans.length - 3} more active handoff plan(s) in History.`}
            </Text>
            <Button appearance="subtle" onClick={onViewHistory}>
              View All in History
            </Button>
          </Inline>
        ) : null}
      </Stack>
    </SectionMessage>
  ) : null;
}
