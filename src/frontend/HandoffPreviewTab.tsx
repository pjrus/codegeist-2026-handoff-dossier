import {
  DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD,
  executionSummary,
  orderReplacementCandidates,
} from '../engine/scoring';
import { ConfluenceCoverageWarning } from './ConfluenceCoverageWarning';
import React, { useMemo } from 'react';
import {
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  DatePicker,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  Pressable,
  ProgressBar,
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
import {
  AnalyzedTicket,
  ExecutedHandoffPlan,
  HandoffPreview,
  ProjectedBackupWorkload,
} from '../engine/types';
import {
  controlFieldStyle,
  flushPressableStyle,
  kpiDangerStyle,
  kpiInfoStyle,
  kpiNeutralStyle,
  kpiWarningStyle,
  riskAppearance,
  sectionBoxStyle,
  tabPanelContentStyle,
} from './styles';

export type PreviewFilterMode = 'all' | 'high_risk' | 'tribal_gaps';

interface SelectOption {
  label: string;
  value: string;
}

function compactFactorLabel(label: string): string {
  return label
    .replace('No linked Confluence spec (tribal knowledge risk)', 'No Confluence Doc')
    .replace('Cross-team stakeholder visibility', 'Cross-Team')
    .replace(/blocker dependency links?/i, (m) => (m.endsWith('s') ? 'Blockers' : 'Blocker'));
}

interface HandoffPreviewTabProps {
  analyzing: boolean;
  canApply: boolean;
  preview: HandoffPreview | null;
  filterMode: PreviewFilterMode;
  filteredTickets: AnalyzedTicket[];
  selectedTickets: AnalyzedTicket[];
  selectedKeys: Record<string, boolean>;
  assignments: Record<string, string>;
  excludedAccountIds: string[];
  unavailableAssignedCount: number;
  unassignedSelectedCount: number;
  projectedWorkloadByAccountId: Record<string, ProjectedBackupWorkload>;
  overloadedBackups: ProjectedBackupWorkload[];
  readinessRatio: number;
  autoBalanceMessage: string | null;
  executionResult: ExecutedHandoffPlan | null;
  executing: boolean;
  leaveStartDate: string;
  returnDate: string;
  handoffNotes: string;
  onFilterChange: (mode: PreviewFilterMode) => void;
  onToggleTicket: (issueKey: string, checked: boolean) => void;
  onChangeAssignment: (issueKey: string, accountId: string) => void;
  onChangeExcludedTeammates: (accountIds: string[]) => void;
  onAutoBalance: () => void;
  onSelectIssue: (issueKey: string) => void;
  onChangeLeaveStartDate: (val: string) => void;
  onChangeReturnDate: (val: string) => void;
  onChangeHandoffNotes: (val: string) => void;
  onOpenConfirm: () => void;
}

export const HandoffPreviewTab: React.FC<HandoffPreviewTabProps> = ({
  analyzing,
  canApply,
  preview,
  filterMode,
  filteredTickets,
  selectedTickets,
  selectedKeys,
  assignments,
  excludedAccountIds,
  unavailableAssignedCount,
  unassignedSelectedCount,
  projectedWorkloadByAccountId,
  overloadedBackups,
  readinessRatio,
  autoBalanceMessage,
  executionResult,
  executing,
  leaveStartDate,
  returnDate,
  handoffNotes,
  onFilterChange,
  onToggleTicket,
  onChangeAssignment,
  onChangeExcludedTeammates,
  onAutoBalance,
  onSelectIssue,
  onChangeLeaveStartDate,
  onChangeReturnDate,
  onChangeHandoffNotes,
  onOpenConfirm,
}) => {
  const activeLeaveIds = useMemo(
    () => new Set((preview?.activeLeaveTeammates ?? []).map((t) => t.accountId)),
    [preview]
  );
  const manualExcludedSet = useMemo(() => new Set(excludedAccountIds), [excludedAccountIds]);

  const excludeTeammateOptions = useMemo<SelectOption[]>(() => {
    if (!preview || preview.singleUserMode) return [];
    return preview.availableTeammates
      .filter((t) => !activeLeaveIds.has(t.accountId))
      .map((t) => ({ label: t.displayName, value: t.accountId }));
  }, [preview, activeLeaveIds]);

  const selectedExcludeOptions = useMemo(
    () => excludeTeammateOptions.filter((o) => manualExcludedSet.has(o.value)),
    [excludeTeammateOptions, manualExcludedSet]
  );

  const availableBackupCount = useMemo(() => {
    if (!preview) return 0;
    return preview.availableTeammates.filter(
      (t) => !activeLeaveIds.has(t.accountId) && !manualExcludedSet.has(t.accountId)
    ).length;
  }, [preview, activeLeaveIds, manualExcludedSet]);

  const ticketTableHead = useMemo(
    () => ({
      cells: [
        { key: 'select', content: 'Include' },
        { key: 'issue', content: 'Issue & Commitment' },
        { key: 'risk', content: 'Handoff Risk & Signals' },
        { key: 'docs', content: 'Doc Coverage' },
        { key: 'owner', content: 'Backup Owner' },
      ],
    }),
    []
  );

  const ticketTableRows = useMemo(
    () =>
      filteredTickets.map((t) => {
        const orderedCandidates = orderReplacementCandidates(
          t.recommendedReplacements,
          manualExcludedSet
        );
        const topAvailableId = orderedCandidates.find(
          (c) => !c.onActiveLeave && !manualExcludedSet.has(c.accountId)
        )?.accountId;
        const candidateOptions: SelectOption[] =
          orderedCandidates.length > 0
            ? orderedCandidates.map((c) => {
                const isTopAvailable = c.accountId === topAvailableId;
                const statusTag = c.onActiveLeave
                  ? c.leaveReturnDate
                    ? ` [On leave · returns ${c.leaveReturnDate}]`
                    : ' [On leave]'
                  : manualExcludedSet.has(c.accountId)
                    ? ' [Also out]'
                    : '';
                return {
                  label: `${isTopAvailable ? '★ ' : ''}${c.displayName} (Score ${c.score}${c.currentWip === undefined ? '' : ` · WIP ${c.currentWip}`})${statusTag}`,
                  value: c.accountId,
                };
              })
            : [];

        const selectedAssignee = assignments[t.issue.key] ?? '';
        const selectedOption = candidateOptions.find((o) => o.value === selectedAssignee) ?? null;
        const selectedCandidate = orderedCandidates.find((c) => c.accountId === selectedAssignee);
        const selectedOnLeave = Boolean(selectedCandidate?.onActiveLeave);
        const selectedManuallyExcluded =
          Boolean(selectedAssignee) && manualExcludedSet.has(selectedAssignee);
        const projectedLoad = selectedAssignee
          ? projectedWorkloadByAccountId[selectedAssignee]
          : undefined;
        const isTicketSelected = Boolean(selectedKeys[t.issue.key]);

        return {
          key: t.issue.key,
          cells: [
            {
              key: `${t.issue.key}-chk`,
              content: (
                <Checkbox
                  isChecked={isTicketSelected}
                  onChange={(e) => onToggleTicket(t.issue.key, Boolean(e.target.checked))}
                />
              ),
            },
            {
              key: `${t.issue.key}-summary`,
              content: (
                <Pressable
                  xcss={flushPressableStyle}
                  onClick={() => onSelectIssue(t.issue.key)}
                >
                  <Stack space="space.050" alignInline="start">
                    <Inline space="space.100" alignBlock="center">
                      <Strong>{t.issue.key}</Strong>
                      <Lozenge>{t.issue.status}</Lozenge>
                    </Inline>
                    <Text>{t.issue.summary}</Text>
                  </Stack>
                </Pressable>
              ),
            },
            {
              key: `${t.issue.key}-risk`,
              content: (
                <Stack space="space.100">
                  <Inline space="space.100" alignBlock="center">
                    <Lozenge appearance={riskAppearance(t.riskLevel)} isBold>
                      {`${t.riskLevel} · ${t.riskScore}/100`}
                    </Lozenge>
                  </Inline>
                  <ProgressBar
                    value={t.riskScore / 100}
                    appearance={t.riskScore >= 50 ? 'default' : 'success'}
                    ariaLabel={`Risk score ${t.riskScore} out of 100`}
                  />
                  <TagGroup>
                    {t.riskFactors.slice(0, 3).map((f) => (
                      <Tag
                        key={`${t.issue.key}-${f.label}`}
                        text={compactFactorLabel(f.label)}
                        color={
                          t.riskScore >= 75
                            ? 'redLight'
                            : t.riskScore >= 50
                              ? 'yellowLight'
                              : 'standard'
                        }
                      />
                    ))}
                  </TagGroup>
                </Stack>
              ),
            },
            {
              key: `${t.issue.key}-docs`,
              content: (
                <Stack space="space.050">
                  {t.issue.docsChecked === false ? (
                    <Lozenge appearance="moved">Unable to verify links</Lozenge>
                  ) : t.hasTribalKnowledgeGap ? (
                    <Lozenge appearance="removed" isBold>
                      Tribal Knowledge Gap
                    </Lozenge>
                  ) : t.linkedPages.length > 0 ? (
                    <Lozenge appearance="success" isBold>
                      {`${t.linkedPages.length} Linked Doc${t.linkedPages.length === 1 ? '' : 's'}`}
                    </Lozenge>
                  ) : (
                    <Lozenge appearance="default">No Docs Linked</Lozenge>
                  )}
                  {t.issue.dueDate ? <Text>{`Due ${t.issue.dueDate}`}</Text> : null}
                </Stack>
              ),
            },
            {
              key: `${t.issue.key}-owner`,
              content: (
                <Stack space="space.050">
                  <Select
                    options={candidateOptions}
                    value={selectedOption}
                    placeholder="Select backup owner"
                    onChange={(opt) => {
                      if (opt && typeof opt.value === 'string') {
                        onChangeAssignment(t.issue.key, opt.value);
                      }
                    }}
                  />
                  {isTicketSelected && !selectedAssignee ? (
                    <Lozenge appearance="removed" isBold>
                      No available backup
                    </Lozenge>
                  ) : null}
                  {isTicketSelected && (selectedOnLeave || selectedManuallyExcluded) ? (
                    <Lozenge appearance="moved" isBold>
                      {selectedOnLeave
                        ? selectedCandidate?.leaveReturnDate
                          ? `On active leave · returns ${selectedCandidate.leaveReturnDate}`
                          : 'On active leave'
                        : 'Marked also out'}
                    </Lozenge>
                  ) : null}
                  {isTicketSelected && projectedLoad ? (
                    projectedLoad.isOverloaded ? (
                      <Inline space="space.050" alignBlock="center">
                        <Lozenge appearance="removed" isBold>
                          {`Overload Risk · ${projectedLoad.projectedWip} WIP`}
                        </Lozenge>
                        {projectedLoad.assignedHighRiskCount >= DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD ? (
                          <Lozenge appearance="moved">
                            {`${projectedLoad.assignedHighRiskCount} High/Crit`}
                          </Lozenge>
                        ) : null}
                      </Inline>
                    ) : (
                      <Text>
                        {`Projected WIP: ${projectedLoad.projectedWip} (+${projectedLoad.assignedCount})`}
                      </Text>
                    )
                  ) : null}
                </Stack>
              ),
            },
          ],
        };
      }),
    [
      filteredTickets,
      preview?.availableTeammates,
      assignments,
      selectedKeys,
      manualExcludedSet,
      projectedWorkloadByAccountId,
      onToggleTicket,
      onSelectIssue,
      onChangeAssignment,
    ]
  );

  return (
    <Box xcss={tabPanelContentStyle}>
      {analyzing ? (
        <Inline space="space.200" alignBlock="center">
          <Spinner size="medium" />
          <Text>
            Scanning Jira commitments, Confluence docs, and Teamwork Graph signals...
          </Text>
        </Inline>
      ) : !preview ? (
        <SectionMessage appearance="information" title="Ready to prepare a handoff">
          <Text>
            Select an outgoing team member and click <Strong>Analyze Handoff</Strong>—or
            click <Strong>Seed Sample Scenario</Strong> above to generate realistic demo
            data on a blank site in 30 seconds.
          </Text>
        </SectionMessage>
      ) : (
        <Stack space="space.250">
          {preview.truncated ? (
            <SectionMessage
              appearance="warning"
              title="Showing Top 40 Highest-Priority Commitments"
            >
              <Text>
                {preview.outgoingUser.displayName} has more than 40 open Jira issues in
                this scope. Scope by a single project or run a second pass after handing off
                this batch so no open tickets are left behind.
              </Text>
            </SectionMessage>
          ) : null}

          {preview.uncheckedTicketCount ? (
            <SectionMessage appearance="warning" title="Documentation checks are incomplete">
              <Text>Jira could not verify links on {preview.uncheckedTicketCount} ticket(s). Risk scores and gap counts may be understated.</Text>
            </SectionMessage>
          ) : null}
          {preview.confluencePartial ? <ConfluenceCoverageWarning /> : null}
          {preview.twgPartial ? (
            <SectionMessage appearance="information" title="Some Teamwork Graph signals are unavailable">
              <Text>Baton ranked backups using the Jira, Confluence, and Teamwork Graph data it could read.</Text>
            </SectionMessage>
          ) : null}
          {preview.wipPartial ? (
            <SectionMessage appearance="warning" title="Jira workload counts are incomplete">
              <Text>Backup rankings omit workload. Select a smaller project or retry to enable workload balancing.</Text>
            </SectionMessage>
          ) : null}

          {preview.singleUserMode ? (
            <SectionMessage
              appearance="discovery"
              title="Single-User Sandbox Mode Active"
            >
              <Text>
                This Jira site currently has only 1 assignable user. Baton enabled{' '}
                <Strong>Self-Handoff Sandbox Mode</Strong> so you can test the full
                Preview-then-Apply workflow, continuity brief comments, Confluence Dossier
                publishing, and History logging immediately. Invite a teammate anytime to
                enable multi-user Smart Replacement Ranking.
              </Text>
            </SectionMessage>
          ) : null}

          {/* Full-width 4-column KPI Cards */}
          <Inline space="space.200" grow="fill">
            <Box xcss={kpiNeutralStyle}>
              <Stack space="space.050">
                <Text>Open Commitments</Text>
                <Heading as="h2">{String(preview.totalOpenTickets)}</Heading>
              </Stack>
            </Box>
            <Box xcss={preview.criticalOrHighRiskCount > 0 ? kpiDangerStyle : kpiNeutralStyle}>
              <Stack space="space.050">
                <Text>Critical / High Risk</Text>
                <Heading as="h2">{String(preview.criticalOrHighRiskCount)}</Heading>
              </Stack>
            </Box>
            <Box xcss={preview.tribalKnowledgeGapCount > 0 ? kpiWarningStyle : kpiNeutralStyle}>
              <Stack space="space.050">
                <Text>Undocumented Tickets</Text>
                <Heading as="h2">{String(preview.tribalKnowledgeGapCount)}</Heading>
              </Stack>
            </Box>
            <Box xcss={kpiInfoStyle}>
              <Stack space="space.050">
                <Text>Solo-Maintained Docs</Text>
                <Heading as="h2">{String(preview.soloMaintainedDocCount)}</Heading>
              </Stack>
            </Box>
          </Inline>

          {/* Handoff Readiness Gauge */}
          {preview.tickets.length > 0 ? (
            <Box xcss={sectionBoxStyle}>
              <Stack space="space.100">
                <Inline spread="space-between" alignBlock="center">
                  <Strong>
                    {`Handoff Readiness: ${Math.round(readinessRatio * 100)}% (${selectedTickets.length} of ${preview.tickets.length} commitments ready)`}
                  </Strong>
                  <ButtonGroup>
                    <Button
                      appearance={filterMode === 'all' ? 'primary' : 'subtle'}
                      onClick={() => onFilterChange('all')}
                    >
                      {`All (${preview.tickets.length})`}
                    </Button>
                    <Button
                      appearance={filterMode === 'high_risk' ? 'primary' : 'subtle'}
                      onClick={() => onFilterChange('high_risk')}
                    >
                      {`Critical & High (${preview.criticalOrHighRiskCount})`}
                    </Button>
                    <Button
                      appearance={filterMode === 'tribal_gaps' ? 'primary' : 'subtle'}
                      onClick={() => onFilterChange('tribal_gaps')}
                    >
                      {`Tribal Gaps (${preview.tribalKnowledgeGapCount})`}
                    </Button>
                    <Button
                      appearance="default"
                      isDisabled={
                        preview.wipPartial ||
                        preview.singleUserMode ||
                        availableBackupCount === 0 ||
                        (selectedTickets.length === 0 && unassignedSelectedCount === 0)
                      }
                      onClick={onAutoBalance}
                    >
                      Auto-Balance Workload
                    </Button>
                  </ButtonGroup>
                </Inline>
                <ProgressBar
                  value={readinessRatio}
                  appearance={readinessRatio >= 1 ? 'success' : 'default'}
                  ariaLabel="Handoff readiness progress"
                />
                {!preview.singleUserMode && excludeTeammateOptions.length > 0 ? (
                  <Stack space="space.050">
                    <Label labelFor="exclude-also-out">
                      Exclude unavailable / also-out teammates (Holiday overlap)
                    </Label>
                    <Select
                      id="exclude-also-out"
                      isMulti
                      isClearable
                      isSearchable
                      placeholder="Select teammates who are also out or unavailable..."
                      options={excludeTeammateOptions}
                      value={selectedExcludeOptions}
                      onChange={(selected) => {
                        const list = Array.isArray(selected) ? selected : selected ? [selected] : [];
                        onChangeExcludedTeammates(
                          list
                            .map((opt) => (opt && typeof opt.value === 'string' ? opt.value : ''))
                            .filter(Boolean)
                        );
                      }}
                    />
                  </Stack>
                ) : null}
              </Stack>
            </Box>
          ) : null}

          {preview.activeLeaveTeammates && preview.activeLeaveTeammates.length > 0 ? (
            <SectionMessage
              appearance="information"
              title={`Active Leave Guardrail — ${preview.activeLeaveTeammates.length} teammate${preview.activeLeaveTeammates.length === 1 ? '' : 's'} currently out`}
            >
              <Text>
                {`${preview.activeLeaveTeammates
                  .map((t) => (t.returnDate ? `${t.displayName} (returns ${t.returnDate})` : t.displayName))
                  .join(' · ')} already ${preview.activeLeaveTeammates.length === 1 ? 'has' : 'have'} an active handoff in Baton and ${preview.activeLeaveTeammates.length === 1 ? 'is' : 'are'} skipped by default recommendations and Auto-Balance.`}
              </Text>
            </SectionMessage>
          ) : null}

          {unassignedSelectedCount > 0 ? (
            <SectionMessage
              appearance="warning"
              title={`${unassignedSelectedCount} selected ticket${unassignedSelectedCount === 1 ? '' : 's'} ha${unassignedSelectedCount === 1 ? 's' : 've'} no available backup`}
            >
              <Text>
                All qualified backups for these issues are currently on active leave or marked unavailable.
                Remove an exclusion, pick a manual override from the dropdown, or uncheck tickets to skip them.
              </Text>
            </SectionMessage>
          ) : null}

          {unavailableAssignedCount > 0 ? (
            <SectionMessage
              appearance="warning"
              title={`Manual override: ${unavailableAssignedCount} ticket${unavailableAssignedCount === 1 ? '' : 's'} assigned to someone on leave or marked also out`}
            >
              <Text>
                Double-check before executing — or click Auto-Balance Workload to re-route these issues to available teammates.
              </Text>
            </SectionMessage>
          ) : null}

          {overloadedBackups.length > 0 ? (
            <SectionMessage
              appearance="warning"
              title={`Backup Overload Guardrail — ${overloadedBackups.length} teammate${overloadedBackups.length === 1 ? '' : 's'} at SPOF risk`}
            >
              <Stack space="space.100">
                <Text>
                  {overloadedBackups
                    .map((b) => `${b.displayName} (${b.overloadReasons.join(', ')})`)
                    .join(' · ')}
                </Text>
                {preview.availableTeammates.length > 1 ? (
                  <Inline space="space.100" alignBlock="center">
                    <Text>
                      Reassign some tickets or let Baton balance workload automatically:
                    </Text>
                    <Button appearance="default" onClick={onAutoBalance}>
                      Auto-Balance Workload
                    </Button>
                  </Inline>
                ) : null}
              </Stack>
            </SectionMessage>
          ) : null}

          {autoBalanceMessage ? (
            <SectionMessage appearance="information" title="Workload Auto-Balanced">
              <Text>{autoBalanceMessage}</Text>
            </SectionMessage>
          ) : null}

          {executionResult?.executionPending ? (
            <SectionMessage appearance="warning" title="Handoff paused">
              <Text>{`${executionResult.reassignedCount} of ${executionResult.totalTickets} tickets reassigned. Open Handoff History and select Resume handoff.`}</Text>
            </SectionMessage>
          ) : executionResult
            ? (() => {
                const failedTickets = executionResult.tickets.filter(
                  (t) => !t.reassigned || !t.commentPosted || Boolean(t.error)
                );
                const { unverified } = executionSummary(executionResult);
                const hasDossierError = Boolean(executionResult.confluenceDossierError || executionResult.dossierPending);
                const appearance: 'success' | 'warning' | 'error' =
                  unverified ? 'warning' : executionResult.reassignedCount === 0
                    ? 'error'
                    : failedTickets.length > 0 || hasDossierError
                      ? 'warning'
                      : 'success';
                const title =
                  unverified ? 'Verify assignments in Jira' : executionResult.reassignedCount === 0
                    ? `Handoff Failed — 0/${executionResult.totalTickets} tickets reassigned`
                    : failedTickets.length > 0 || hasDossierError
                      ? `Handoff Partially Completed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets reassigned`
                      : `Handoff Executed — ${executionResult.reassignedCount}/${executionResult.totalTickets} tickets updated`;

                return (
                  <SectionMessage appearance={appearance} title={title}>
                    <Stack space="space.100">
                      <Text>
                        {unverified
                          ? `${executionResult.reassignedCount} confirmed, ${unverified} unverified. Check Jira before retrying.`
                          : executionResult.reassignedCount === 0
                          ? 'None of the selected Jira tickets could be reassigned. Check Jira Assign Issue permissions and review the errors below.'
                          : executionResult.twgIngested
                            ? `Reassigned ${executionResult.reassignedCount} ticket(s), synced to Teamwork Graph (${executionResult.twgEntityId}), and saved the Handoff Plan to Baton History.`
                            : `Reassigned ${executionResult.reassignedCount} ticket(s) and saved the Handoff Plan to Baton History.`}
                      </Text>
                      {failedTickets.length > 0 ? (
                        <Stack space="space.050">
                          <Strong>Tickets with errors:</Strong>
                          {failedTickets.slice(0, 6).map((t) => (
                            <Text key={`exec-err-${t.issueKey}`}>
                              {`• ${t.issueKey}: ${t.error ?? (t.reassigned ? 'Continuity brief comment failed' : 'Reassignment failed')}`}
                            </Text>
                          ))}
                          {failedTickets.length > 6 ? (
                            <Text>{`+${failedTickets.length - 6} more ticket error(s).`}</Text>
                          ) : null}
                        </Stack>
                      ) : null}
                      {executionResult.dossierPending && !executionResult.confluenceDossierError &&
                        <Text>Retry dossier publication from Handoff History.</Text>}
                      {executionResult.confluenceDossierError ? (
                        <Text>{executionResult.confluenceDossierError}</Text>
                      ) : null}
                      {executionResult.confluenceDossierUrl ? (
                        <Link href={executionResult.confluenceDossierUrl} openNewTab>
                          Open Published Confluence Handoff Dossier
                        </Link>
                      ) : null}
                    </Stack>
                  </SectionMessage>
                );
              })()
            : null}

          {preview.tickets.length === 0 ? (
            <SectionMessage appearance="information" title="No open commitments found">
              <Text>
                {preview.outgoingUser.displayName} has no open Jira issues in this scope.
              </Text>
            </SectionMessage>
          ) : (
            <Stack space="space.200">
              <DynamicTable
                head={ticketTableHead}
                rows={ticketTableRows}
                emptyView={<Text>No issues match the current filter.</Text>}
              />

              <Box xcss={sectionBoxStyle}>
                <Stack space="space.150">
                  <Inline space="space.200" grow="fill">
                    <Box xcss={controlFieldStyle}>
                      <Label labelFor="leave-start-date">Leave Start Date (optional)</Label>
                      <DatePicker
                        id="leave-start-date"
                        placeholder="YYYY-MM-DD"
                        value={leaveStartDate}
                        onChange={(val) => onChangeLeaveStartDate(val)}
                      />
                    </Box>
                    <Box xcss={controlFieldStyle}>
                      <Label labelFor="return-date">Return Date (optional)</Label>
                      <DatePicker
                        id="return-date"
                        placeholder="YYYY-MM-DD"
                        minDate={leaveStartDate || undefined}
                        value={returnDate}
                        onChange={(val) => onChangeReturnDate(val)}
                      />
                    </Box>
                  </Inline>
                  <Label labelFor="handoff-notes">
                    Manager / Outgoing Owner Notes (visible to Jira issue readers)
                  </Label>
                  <TextArea
                    id="handoff-notes"
                    placeholder="Example: Alex is out Dec 14–28. Escalate Q4 renewal blockers directly to Legal."
                    value={handoffNotes}
                    onChange={(e) => onChangeHandoffNotes(e.target.value)}
                  />
                  {!canApply && !analyzing ? <Text>Run analysis for the selected teammate and project before applying.</Text> : null}
                  <Inline spread="space-between" alignBlock="center">
                    <Text>
                      {`${selectedTickets.length} ticket${selectedTickets.length === 1 ? '' : 's'} selected · Posts continuity briefs, publishes Confluence Dossier, and logs to Teamwork Graph.`}
                    </Text>
                    <Button
                      appearance="primary"
                      isDisabled={executing || !canApply || selectedTickets.length === 0}
                      onClick={onOpenConfirm}
                    >
                      {executing
                        ? 'Executing Handoff...'
                        : `Review & Execute Handoff (${selectedTickets.length})`}
                    </Button>
                  </Inline>
                </Stack>
              </Box>
            </Stack>
          )}
        </Stack>
      )}
    </Box>
  );
};
