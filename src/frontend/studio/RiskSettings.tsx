import { validThresholds } from '../../engine/scoring';
import React, { useState } from 'react';
import { Button, Inline, Label, SectionMessage, Stack, Text, Textfield } from '@forge/react';
import type { RiskThresholds } from '../../engine/types';
import { invoke } from '../invoke';

export function RiskSettings({ projectKey }: { projectKey: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState('');
  const [wip, setWip] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  async function request(update?: RiskThresholds) {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await invoke<RiskThresholds>('projectThresholds', { projectKey, update });
      setDays(String(result.urgencyDays));
      setWip(String(result.wipThreshold));
      setOpen(true);
      setSaved(Boolean(update));
    } catch {
      setError(update ? 'Could not save settings. Check project admin permissions and try again.'
        : 'Could not load settings. Jira project administrator access is required.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack space="space.100">
      <Inline>
        <Button appearance="subtle" isDisabled={busy} onClick={() => {
          if (open) { setOpen(false); setError(''); }
          else void request();
        }}>{open ? 'Close risk settings' : 'Project risk settings'}</Button>
      </Inline>
      {open && <Stack space="space.100">
        <Text>{`Settings for ${projectKey}. Urgent issues receive 25 points. Issues due within twice the window receive 15 points instead.`}</Text>
        <Label labelFor="urgency-days">Urgency window in days (1–90)</Label>
        <Textfield id="urgency-days" type="number" value={days} isDisabled={busy}
          onChange={e => { setDays(e.target.value); setSaved(false); }} />
        <Label labelFor="wip-limit">Warn when projected project WIP reaches this many issues (1–100)</Label>
        <Textfield id="wip-limit" type="number" value={wip} isDisabled={busy}
          onChange={e => { setWip(e.target.value); setSaved(false); }} />
        <Inline>
          <Button appearance="primary" isDisabled={busy} onClick={() => {
            const urgencyDays = Number(days);
            const wipThreshold = Number(wip);
            if (!validThresholds({ urgencyDays, wipThreshold })) {
              setError('Enter whole numbers within the displayed ranges.');
              return;
            }
            void request({ urgencyDays, wipThreshold });
          }}>Save settings</Button>
        </Inline>
        {saved && <Text>Saved. Run a new analysis to apply the settings to your preview.</Text>}
      </Stack>}
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
    </Stack>
  );
}
