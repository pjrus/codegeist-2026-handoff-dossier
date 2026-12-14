import { ReviewLinkRetry } from './ReviewLinkRetry';
import React, { useEffect, useState } from 'react';
import { invoke } from './invoke';
import {
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
  TextArea,
} from '@forge/react';
import { ConfluencePageContinuity, GapRemediationResult } from '../engine/types';
import { openBatonRovoAgent } from './rovoHelper';
import { cardRowStyle } from './styles';
import { useProjectUsers } from './useProjectUsers';

interface ConfluenceBylinePanelProps {
  pageId: string;
}

export const ConfluenceBylinePanel: React.FC<ConfluenceBylinePanelProps> = ({ pageId }) => {
  const [data, setData] = useState<ConfluencePageContinuity | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showAssignForm, setShowAssignForm] = useState(false);
  const [projectKey, setProjectKey] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<GapRemediationResult | null>(null);
  const [rovoFallbackPrompt, setRovoFallbackPrompt] = useState<string | null>(null);

  const {
    users: projectUsers,
    loading: loadingUsers,
    error: usersError,
    assigneeId,
    setAssigneeId,
  } = useProjectUsers(
    showAssignForm && Boolean(data),
    projectKey,
    (fetched) => {
      const creatorIds = new Set((data?.contributors ?? []).map((c) => c.accountId));
      const backupCandidate = fetched.find((u) => !creatorIds.has(u.accountId)) ?? fetched[0];
      return backupCandidate?.accountId ?? '';
    },
    pageId
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setSubmitError(null);
    setResult(null);
    setRovoFallbackPrompt(null);
    setNotes('');
    setShowAssignForm(false);

    void (async () => {
      try {
        const res = await invoke<ConfluencePageContinuity>('getConfluencePageContinuity', {
          pageId,
        });
        if (!active) return;
        setData(res);
        setProjectKey(res.projects[0]?.key ?? '');
        if (res.isSoloMaintained) {
          setShowAssignForm(true);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load page continuity signals.');
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [pageId]);

  const handleAssignBackup = async () => {
    if (!data || !projectKey || !assigneeId) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const creatorName =
        data.contributors.find((c) => c.isCreator)?.displayName ??
        data.contributors[0]?.displayName ??
        'Page Author';
      const res = await invoke<GapRemediationResult>('assignBackupDocReview', {
        projectKey,
        pageId: data.pageId,
        pageTitle: data.title,
        pageUrl: data.url,
        assigneeAccountId: assigneeId,
        outgoingDisplayName: creatorName,
        notes,
      });
      setResult(res);
      setShowAssignForm(false);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not create backup review task.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAskRovo = async () => {
    if (!data) return;
    const freshness = data.daysSinceUpdated === null ? 'last update unknown' : `last updated ${data.daysSinceUpdated}d ago`;
    const prompt = `Summarize the key operational context and handoff risks on Confluence page "${data.title}" (Bus Factor: ${data.busFactor ?? 'unknown'}, ${freshness}) and list what a backup owner needs to verify before taking over.`;
    const opened = await openBatonRovoAgent(prompt);
    if (!opened) setRovoFallbackPrompt(prompt);
  };

  if (loading) {
    return (
      <Box padding="space.200">
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" />
          <Text>Inspecting Confluence page Bus Factor &amp; continuity...</Text>
        </Inline>
      </Box>
    );
  }

  if (error || !data) {
    return (
      <Box padding="space.200">
        <SectionMessage appearance="warning" title="Baton Continuity unavailable">
          <Text>{error ?? 'Could not inspect this Confluence page.'}</Text>
        </SectionMessage>
      </Box>
    );
  }

  const projectOptions = data.projects.map((p) => ({
    label: `${p.name} (${p.key})`,
    value: p.key,
  }));

  const userOptions = projectUsers.map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  return (
    <Box padding="space.200">
      <Stack space="space.200">
        {/* Header Status */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.050">
            <Heading as="h4">Baton Page Continuity</Heading>
            <Inline space="space.100" alignBlock="center">
              <Lozenge appearance={data.busFactor === null ? 'default' : data.isSoloMaintained ? 'removed' : 'success'} isBold>
                {data.busFactor === null ? 'Bus Factor unknown' : data.isSoloMaintained
                  ? 'Bus Factor: 1 · Solo-Maintained'
                  : `Bus Factor: ${data.busFactor} · Resilient`}
              </Lozenge>
              <Lozenge appearance={data.isStale ? 'moved' : 'default'}>
                {data.daysSinceUpdated === null ? 'Update date unknown' : data.daysSinceUpdated === 0
                  ? 'Updated today'
                  : data.isStale
                    ? `Stale · ${data.daysSinceUpdated}d ago`
                    : `Updated ${data.daysSinceUpdated}d ago`}
              </Lozenge>
            </Inline>
          </Stack>
        </Inline>

        {(data.busFactor === null || data.daysSinceUpdated === null) && (
          <SectionMessage appearance="warning" title="Page history is incomplete">
            <Text>Check Confluence history before assessing ownership or freshness.</Text>
          </SectionMessage>
        )}
        {data.isSoloMaintained ? (
          <SectionMessage appearance="warning" title="Single Point of Failure Detected">
            <Text>
              Only 1 contributor has authored or edited this page. Assign a backup reviewer in Jira
              to raise Bus Factor from 1 to 2+ before any handoff.
            </Text>
          </SectionMessage>
        ) : null}

        {/* Contributors */}
        <Box xcss={cardRowStyle}>
          <Stack space="space.100">
            <Strong>{`Page Contributors (${data.busFactor ?? 'unknown'})`}</Strong>
            <TagGroup>
              {data.contributors.map((c) => (
                <Tag
                  key={c.accountId}
                  text={c.isCreator ? `${c.displayName} (Author)` : c.displayName}
                  color={c.isCreator ? 'blueLight' : 'standard'}
                />
              ))}
            </TagGroup>
          </Stack>
        </Box>

        {result ? (
          <SectionMessage appearance={result.success ? 'success' : 'warning'} title="Backup Doc Review Task Created">
            <Stack space="space.050">
              <Text>{result.message}</Text>
              {!result.success && result.createdIssueKey && result.pageId && (
                <ReviewLinkRetry key={result.createdIssueKey} issueKey={result.createdIssueKey} pageId={result.pageId}
                  onLinked={() => setResult({ ...result, success: true, message: 'The Confluence page is now linked.' })} />
              )}
              {result.createdIssueKey ? (
                <Link href={`/browse/${result.createdIssueKey}`} openNewTab>
                  {`Open ${result.createdIssueKey} in Jira`}
                </Link>
              ) : null}
            </Stack>
          </SectionMessage>
        ) : null}

        {rovoFallbackPrompt ? (
          <SectionMessage appearance="information" title="Ready-to-Use Rovo Prompt">
            <Text>{rovoFallbackPrompt}</Text>
          </SectionMessage>
        ) : null}

        {/* Action Buttons */}
        <ButtonGroup>
          {data.projects.length > 0 ? (
            <Button
              appearance={showAssignForm ? 'subtle' : 'primary'}
              onClick={() => setShowAssignForm((v) => !v)}
            >
              {showAssignForm ? 'Hide Backup Form' : 'Assign Backup Reviewer'}
            </Button>
          ) : null}
          <Button appearance="default" onClick={handleAskRovo}>
            Ask Baton Rovo
          </Button>
        </ButtonGroup>

        {/* Inline Backup Doc Reviewer Task Form */}
        {showAssignForm && data.projects.length > 0 ? (
          <Box xcss={cardRowStyle}>
            <Stack space="space.150">
              <Strong>Create Jira Backup Doc Review Task</Strong>
              <Stack space="space.050">
                <Label labelFor="byline-project">Target Jira Project</Label>
                <Select
                  inputId="byline-project"
                  options={projectOptions}
                  value={projectOptions.find((o) => o.value === projectKey)}
                  onChange={(opt) => {
                    if (opt && typeof opt.value === 'string') setProjectKey(opt.value);
                  }}
                />
              </Stack>
              <Stack space="space.050">
                <Label labelFor="byline-reviewer">Backup Reviewer</Label>
                {loadingUsers ? (
                  <Inline space="space.100" alignBlock="center">
                    <Spinner size="small" />
                    <Text>Loading project teammates...</Text>
                  </Inline>
                ) : usersError ? (
                  <SectionMessage appearance="error" title="Could not load teammates">
                    <Text>{usersError}</Text>
                  </SectionMessage>
                ) : userOptions.length === 0 ? (
                  <SectionMessage appearance="warning" title="No assignable teammates found">
                    <Text>
                      {`No assignable users were returned for project ${projectKey}. Choose another Jira project.`}
                    </Text>
                  </SectionMessage>
                ) : (
                  <Select
                    inputId="byline-reviewer"
                    options={userOptions}
                    value={userOptions.find((o) => o.value === assigneeId)}
                    onChange={(opt) => {
                      if (opt && typeof opt.value === 'string') setAssigneeId(opt.value);
                    }}
                  />
                )}
              </Stack>
              <Stack space="space.050">
                <Label labelFor="byline-notes">Optional Notes</Label>
                <TextArea
                  id="byline-notes"
                  placeholder="e.g., Verify runbook steps and add your on-call contact."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </Stack>
              {submitError ? (
                <SectionMessage appearance="error" title="Could not create backup review task">
                  <Text>{submitError}</Text>
                </SectionMessage>
              ) : null}
              <Button
                appearance="primary"
                isDisabled={submitting || loadingUsers || !projectKey || !assigneeId}
                onClick={handleAssignBackup}
              >
                {submitting ? 'Creating Jira Task...' : 'Create Backup Review Task'}
              </Button>
            </Stack>
          </Box>
        ) : null}
      </Stack>
    </Box>
  );
};
