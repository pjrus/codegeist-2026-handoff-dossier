import { Box, Button, Inline, Label, Select } from '@forge/react';
import { controlFieldStyle, sectionBoxStyle } from '../styles';
import type { BootstrapData } from './useStudioBootstrap';

interface SelectOption {
  label: string;
  value: string;
}

interface StudioControlsProps {
  bootstrap: BootstrapData | null;
  selectedUserId: string;
  selectedProjectKey: string;
  selectedSpaceId: string;
  setSelectedUserId: (id: string) => void;
  setSelectedProjectKey: (key: string) => void;
  setSelectedSpaceId: (id: string) => void;
  clearSelectedMember: () => void;
  refreshProjectUsers: (projectKey: string) => Promise<void>;
  analyzing: boolean;
  runAnalysis: () => Promise<void>;
}

export function StudioControls({
  bootstrap, selectedUserId, selectedProjectKey, selectedSpaceId, setSelectedUserId,
  setSelectedProjectKey, setSelectedSpaceId, clearSelectedMember, refreshProjectUsers,
  analyzing, runAnalysis,
}: StudioControlsProps) {
  const userOptions: SelectOption[] = (bootstrap?.users ?? []).map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  const projectOptions: SelectOption[] = [
    { label: 'All Projects (Org-wide)', value: '' },
    ...(bootstrap?.projects ?? []).map((p) => ({
      label: `${p.name} (${p.key})`,
      value: p.key,
    })),
  ];

  const spaceOptions: SelectOption[] = (bootstrap?.confluenceSpaces ?? []).map((s) => ({
    label: `${s.name} (${s.key})`,
    value: s.id,
  }));

  return (
    <Box xcss={sectionBoxStyle}>
      <Inline space="space.200" alignBlock="end" grow="fill">
        <Box xcss={controlFieldStyle}>
          <Label labelFor="outgoing-user">Outgoing Team Member</Label>
          <Select
            inputId="outgoing-user"
            options={userOptions}
            value={userOptions.find((o) => o.value === selectedUserId)}
            onChange={(opt) => {
              if (opt && typeof opt.value === 'string') setSelectedUserId(opt.value);
            }}
          />
        </Box>
        <Box xcss={controlFieldStyle}>
          <Label labelFor="project-scope">Jira Project Scope</Label>
          <Select
            inputId="project-scope"
            options={projectOptions}
            value={projectOptions.find((o) => o.value === selectedProjectKey)}
            onChange={(opt) => {
              if (opt && typeof opt.value === 'string') {
                setSelectedProjectKey(opt.value);
                clearSelectedMember();
                void refreshProjectUsers(opt.value);
              }
            }}
          />
        </Box>
        {bootstrap?.confluenceAvailable && spaceOptions.length > 0 ? (
          <Box xcss={controlFieldStyle}>
            <Label labelFor="confluence-space">Confluence Dossier Space</Label>
            <Select
              inputId="confluence-space"
              options={spaceOptions}
              value={spaceOptions.find((o) => o.value === selectedSpaceId)}
              onChange={(opt) => {
                if (opt && typeof opt.value === 'string') setSelectedSpaceId(opt.value);
              }}
            />
          </Box>
        ) : null}
        <Button
          appearance="primary"
          isDisabled={analyzing || !selectedUserId}
          onClick={() => runAnalysis()}
        >
          {analyzing ? 'Analyzing Context...' : 'Analyze Handoff'}
        </Button>
      </Inline>
    </Box>
  );
}
