import React, { useEffect, useState } from 'react';
import {
  Box,
  HelperMessage,
  Label,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  useConfig,
} from '@forge/react';
import type { ContinuityDashboardResult } from '../engine/handoffService';
import { ContinuityCard } from './ContinuityCard';
import { invoke } from './invoke';

interface MacroConfigValues {
  projectKey?: string;
  planId?: string;
}

export const ContinuityMacroConfig: React.FC = () => {
  const config = (useConfig() as MacroConfigValues | undefined) ?? {};

  return (
    <Stack space="space.150">
      <Stack space="space.050">
        <Label labelFor="baton-macro-project-key">Jira Project Key (optional)</Label>
        <Textfield
          id="baton-macro-project-key"
          name="projectKey"
          defaultValue={config.projectKey ?? ''}
          placeholder="e.g. ENG (leave blank for site-wide scan)"
        />
        <HelperMessage>
          Scopes the Team Continuity &amp; Bus Factor summary to a single Jira project.
        </HelperMessage>
      </Stack>

      <Stack space="space.050">
        <Label labelFor="baton-macro-plan-id">Pinned Handoff Plan ID (optional)</Label>
        <Textfield
          id="baton-macro-plan-id"
          name="planId"
          defaultValue={config.planId ?? ''}
          placeholder="Paste a Plan ID from Baton Handoff History"
        />
        <HelperMessage>
          When provided, renders a live, permission-checked Handoff Dossier card for that specific
          plan instead of the team overview.
        </HelperMessage>
      </Stack>
    </Stack>
  );
};

export const ConfluenceContinuityMacro: React.FC = () => {
  const config = (useConfig() as MacroConfigValues | undefined) ?? {};
  const projectKey = typeof config.projectKey === 'string' ? config.projectKey.trim() : '';
  const planId = typeof config.planId === 'string' ? config.planId.trim() : '';

  const [data, setData] = useState<ContinuityDashboardResult | null>();
  const [errorDetail, setErrorDetail] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setData(undefined);
    setErrorDetail(null);

    invoke<ContinuityDashboardResult>('getContinuityDashboard', {
      projectKey: projectKey || undefined,
      planId: planId || undefined,
    }).then(
      (result) => {
        if (current) setData(result);
      },
      (err: unknown) => {
        if (current) {
          setData(null);
          setErrorDetail(
            err instanceof Error ? err.message : 'Unable to verify Jira continuity data.'
          );
        }
      }
    );

    return () => {
      current = false;
    };
  }, [projectKey, planId]);

  if (data === undefined) {
    return (
      <Box padding="space.150">
        <Spinner label="Loading Baton continuity widget" />
      </Box>
    );
  }

  if (!data) {
    return (
      <Box padding="space.100">
        <SectionMessage appearance="information" title="Jira access required to view live continuity">
          <Stack space="space.050">
            <Text>
              Baton renders live handoff coverage and bus factor signals using your Jira
              permissions. Sign in with a Jira-licensed account or open Baton Handoff Studio in
              Jira.
            </Text>
            {errorDetail ? <Text>{errorDetail}</Text> : null}
          </Stack>
        </SectionMessage>
      </Box>
    );
  }

  return (
    <Box padding="space.050">
      <ContinuityCard data={data} />
    </Box>
  );
};
