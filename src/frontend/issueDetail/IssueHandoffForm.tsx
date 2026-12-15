import {
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Lozenge,
  Select,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
  TextArea,
} from '@forge/react';
import { AnalyzedTicket, JiraUser } from '../../engine/types';
import { cardRowStyle, kpiNeutralStyle } from '../styles';

interface IssueHandoffFormProps {
  analyzed: AnalyzedTicket;
  users: JiraUser[];
  selectedBackupId: string;
  setSelectedBackupId: (id: string) => void;
  handoffNotes: string;
  setHandoffNotes: (notes: string) => void;
  handingOff: boolean;
  handleSingleHandoff: () => Promise<void>;
  liveBriefText: string;
}

export function IssueHandoffForm({
  analyzed, users, selectedBackupId, setSelectedBackupId, handoffNotes, setHandoffNotes,
  handingOff, handleSingleHandoff, liveBriefText,
}: IssueHandoffFormProps) {
  const { issue } = analyzed;
  const issueClosed = issue.statusCategory.toLowerCase() === 'done';
  const rankedOptions = analyzed.recommendedReplacements.map((c, idx) => ({
    label: `${idx === 0 ? '★ ' : ''}${c.displayName} (Score ${c.score}${c.currentWip === undefined ? '' : ` · ${c.currentWip} open`})`,
    value: c.accountId,
  }));
  const rankedIds = new Set(rankedOptions.map((o) => o.value));
  const extraUsers = users
    .filter(
      (u) =>
        !rankedIds.has(u.accountId) &&
        (rankedOptions.length === 0 ||
          u.accountId !== issue.assignee?.accountId ||
          u.accountId === selectedBackupId)
    )
    .map((u) => ({
      label: u.displayName,
      value: u.accountId,
    }));
  const backupOptions = [...rankedOptions, ...extraUsers];

  const backupHead = {
    cells: [
      { key: 'candidate', content: 'Recommended Backup Owner', isSortable: false },
      { key: 'score', content: 'Match Score', isSortable: false },
      { key: 'wip', content: 'Current WIP', isSortable: false },
      { key: 'reasons', content: 'Collaboration & Graph Signals', isSortable: false },
    ],
  };

  const backupRows = analyzed.recommendedReplacements.slice(0, 5).map((c, idx) => ({
    key: c.accountId,
    cells: [
      {
        key: `${c.accountId}-name`,
        content: (
          <Inline space="space.100" alignBlock="center">
            <Strong>{c.displayName}</Strong>
            {idx === 0 ? (
              <Lozenge appearance="success" isBold>
                Top Match
              </Lozenge>
            ) : null}
          </Inline>
        ),
      },
      {
        key: `${c.accountId}-score`,
        content: <Strong>{`${c.score} pts`}</Strong>,
      },
      {
        key: `${c.accountId}-wip`,
        content: <Text>{c.currentWip === undefined ? 'Unavailable' : `${c.currentWip} open`}</Text>,
      },
      {
        key: `${c.accountId}-reasons`,
        content: (
          <TagGroup>
            {c.reasons.map((r) => (
              <Tag key={`${c.accountId}-${r}`} text={r} />
            ))}
          </TagGroup>
        ),
      },
    ],
  }));

  return (
    <>
      {/* Backup Owner Comparison + Single-Ticket Handoff */}
      <Box xcss={cardRowStyle}>
        <Stack space="space.200">
          <Heading as="h3">Ranked Backup Owners &amp; Quick Handoff</Heading>
          {backupRows.length > 0 ? (
            <DynamicTable
              head={backupHead}
              rows={backupRows}
              rowsPerPage={5}
              emptyView={<Text>No backup owners ranked.</Text>}
            />
          ) : (
            <Text>
              Single-user site or no teammate collaboration signals yet — select any user below
              to reassign.
            </Text>
          )}

          <DynamicTable
            head={{ cells: [{ key: 'issue', content: 'Issue' }, { key: 'backup', content: 'Backup owner' }] }}
            rows={[{
              key: issue.key,
              cells: [
                { key: 'issue', content: <Text>{issue.key} · {issue.summary}</Text> },
                { key: 'backup', content: (
                  <Stack space="space.050">
                    <Label labelFor="detail-backup-owner">Hand off {issue.key} to</Label>
                    <Select
                      inputId="detail-backup-owner"
                      options={backupOptions}
                      value={backupOptions.find((o) => o.value === selectedBackupId)}
                      onChange={(opt) => {
                        if (opt && typeof opt.value === 'string') setSelectedBackupId(opt.value);
                      }}
                    />
                  </Stack>
                ) },
              ],
            }]}
          />
          <Stack space="space.050">
            <Label labelFor="detail-handoff-notes">Optional Handoff Notes</Label>
            <TextArea
              id="detail-handoff-notes"
              placeholder="e.g., Check the APAC gateway DLQ before restarting workers."
              value={handoffNotes}
              onChange={(e) => setHandoffNotes(e.target.value)}
            />
          </Stack>
          <Inline spread="space-between" alignBlock="center">
            <Text>
              {issueClosed
                ? `${issue.key} is closed. Reopen it in Jira before handing it off.`
                : `Reassigns ${issue.key} in Jira and posts the structured Baton Continuity Brief below.`}
            </Text>
            <Button
              appearance="primary"
              isDisabled={issueClosed || handingOff || !backupOptions.some((option) => option.value === selectedBackupId)}
              onClick={handleSingleHandoff}
            >
              {handingOff ? 'Handing Off...' : `Hand Off ${issue.key} Now`}
            </Button>
          </Inline>
        </Stack>
      </Box>

      {/* Live Continuity Brief Preview */}
      <Box xcss={cardRowStyle}>
        <Stack space="space.100">
          <Heading as="h3">Live Continuity Brief Preview</Heading>
          <Text>
            Exact structured brief Baton posts as a Jira comment when handing off {issue.key}:
          </Text>
          <Box xcss={kpiNeutralStyle}>
            <Stack space="space.050">
              {liveBriefText.split('\n').map((line, i) => (
                <Text key={`brief-${i}`}>{line}</Text>
              ))}
            </Stack>
          </Box>
        </Stack>
      </Box>
    </>
  );
}
