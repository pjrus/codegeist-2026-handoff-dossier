import React, { useEffect, useState } from 'react';
import { invoke } from './invoke';
import {
  Button,
  Inline,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
} from '@forge/react';
import {
  GapRemediationResult,
  JiraProjectSummary,
  TribalKnowledgeGap,
} from '../engine/types';
import { useProjectUsers } from './useProjectUsers';

interface SpacePageOption {
  id: string;
  title: string;
  url: string;
  spaceKey?: string;
}

export interface RemediationBanner {
  appearance: 'success' | 'warning' | 'information' | 'error';
  title: string;
  message: string;
  linkUrl?: string;
  linkLabel?: string;
  retryLink?: { issueKey: string; pageId: string };
}

interface LinkExistingDocModalProps {
  gap: TribalKnowledgeGap | null;
  spaceKey?: string;
  onClose: () => void;
  onLinked: (banner: RemediationBanner) => void;
}

export const LinkExistingDocModal: React.FC<LinkExistingDocModalProps> = ({
  gap,
  spaceKey,
  onClose,
  onLinked,
}) => {
  const [spacePages, setSpacePages] = useState<SpacePageOption[]>([]);
  const [loadingPages, setLoadingPages] = useState(false);
  const [chosenPageId, setChosenPageId] = useState('');
  const [linkingDoc, setLinkingDoc] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    if (!gap) return;
    let active = true;
    setModalError(null);
    setChosenPageId('');
    setLoadingPages(true);
    void (async () => {
      try {
        const pages = await invoke<SpacePageOption[]>('listSpacePages', {
          spaceKey: spaceKey || undefined,
        });
        if (!active) return;
        setSpacePages(pages);
        if (pages[0]) setChosenPageId(pages[0].id);
      } catch (err) {
        if (!active) return;
        setSpacePages([]);
        setModalError(err instanceof Error ? err.message : 'Could not load Confluence pages.');
      } finally {
        if (active) setLoadingPages(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [gap, spaceKey]);

  const handleConfirm = async () => {
    if (!gap || !chosenPageId) return;
    const page = spacePages.find((p) => p.id === chosenPageId);
    if (!page) return;
    const issueKey = gap.issueKey ?? gap.id;

    setLinkingDoc(true);
    setModalError(null);
    try {
      const res = await invoke<GapRemediationResult>('linkExistingDoc', {
        issueKey,
        pageId: page.id,
        pageTitle: page.title,
        pageUrl: page.url,
      });
      onLinked({
        appearance: 'success',
        title: 'Existing Confluence Page Linked',
        message: res.message,
        linkUrl: page.url,
        linkLabel: page.title,
      });
      onClose();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not attach Confluence page.');
    } finally {
      setLinkingDoc(false);
    }
  };

  const pageSelectOptions = spacePages.map((p) => ({
    label: p.spaceKey ? `[${p.spaceKey}] ${p.title}` : p.title,
    value: p.id,
  }));

  return (
    <ModalTransition>
      {gap ? (
        <Modal onClose={onClose}>
          <ModalHeader>
            <ModalTitle>
              Link Existing Confluence Doc to {gap.issueKey ?? gap.id}
            </ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.200">
              {modalError ? (
                <SectionMessage appearance="error" title="Link Failed">
                  <Text>{modalError}</Text>
                </SectionMessage>
              ) : null}
              <Text>
                Choose an existing Confluence page to attach as a Remote Link on{' '}
                <Strong>{gap.issueKey ?? gap.id}</Strong>. This immediately closes the
                documentation gap and reduces the ticket&apos;s risk score.
              </Text>
              {loadingPages ? (
                <Inline space="space.100" alignBlock="center">
                  <Spinner size="small" />
                  <Text>Loading Confluence pages...</Text>
                </Inline>
              ) : pageSelectOptions.length === 0 ? (
                <SectionMessage appearance="warning" title="No Confluence pages found">
                  <Text>
                    No pages were found in the selected space. Use{' '}
                    <Strong>Draft &amp; Link Runbook</Strong> instead to generate a fresh page.
                  </Text>
                </SectionMessage>
              ) : (
                <Stack space="space.050">
                  <Label labelFor="existing-doc-select">Confluence Page</Label>
                  <Select
                    inputId="existing-doc-select"
                    options={pageSelectOptions}
                    value={pageSelectOptions.find((o) => o.value === chosenPageId)}
                    onChange={(opt) => {
                      if (opt && typeof opt.value === 'string') setChosenPageId(opt.value);
                    }}
                  />
                </Stack>
              )}
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={onClose}>
              Cancel
            </Button>
            <Button
              appearance="primary"
              isDisabled={linkingDoc || !chosenPageId}
              onClick={handleConfirm}
            >
              {linkingDoc ? 'Linking...' : 'Link Confluence Page'}
            </Button>
          </ModalFooter>
        </Modal>
      ) : null}
    </ModalTransition>
  );
};

interface AssignBackupReviewModalProps {
  gap: TribalKnowledgeGap | null;
  defaultProjectKey: string;
  projects: JiraProjectSummary[];
  outgoingAccountId: string;
  outgoingDisplayName: string;
  onClose: () => void;
  onAssigned: (banner: RemediationBanner) => void;
}

export const AssignBackupReviewModal: React.FC<AssignBackupReviewModalProps> = ({
  gap,
  defaultProjectKey,
  projects,
  outgoingAccountId,
  outgoingDisplayName,
  onClose,
  onAssigned,
}) => {
  const [reviewProjectKey, setReviewProjectKey] = useState('');
  const [reviewNotes, setReviewNotes] = useState('');
  const [creatingReview, setCreatingReview] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!gap) return;
    setReviewProjectKey(defaultProjectKey);
    setReviewNotes('');
    setSubmitError(null);
  }, [gap, defaultProjectKey]);

  const {
    users: reviewProjectUsers,
    loading: loadingReviewUsers,
    error: usersError,
    assigneeId: reviewAssigneeId,
    setAssigneeId: setReviewAssigneeId,
  } = useProjectUsers(
    Boolean(gap),
    reviewProjectKey,
    (fetched) => {
      const backup = fetched.find((u) => u.accountId !== outgoingAccountId) ?? fetched[0];
      return backup?.accountId ?? '';
    },
    gap ? `${gap.id}:${outgoingAccountId}` : ''
  );

  const modalError = submitError ?? usersError;

  const handleCreate = async () => {
    if (!gap || !reviewProjectKey || !reviewAssigneeId) return;
    setCreatingReview(true);
    setSubmitError(null);
    try {
      const res = await invoke<GapRemediationResult>('assignBackupDocReview', {
        projectKey: reviewProjectKey,
        pageId: gap.id,
        pageTitle: gap.title,
        pageUrl: gap.url ?? '',
        assigneeAccountId: reviewAssigneeId,
        outgoingDisplayName,
        notes: reviewNotes,
      });
      onAssigned({
        appearance: res.success ? 'success' : 'warning',
        title: res.success ? 'Backup Doc Review Assigned' : 'Review task needs a page link',
        retryLink: !res.success && res.createdIssueKey ? { issueKey: res.createdIssueKey, pageId: gap.id } : undefined,
        message: res.message,
        linkUrl: res.createdIssueKey ? `/browse/${res.createdIssueKey}` : undefined,
        linkLabel: res.createdIssueKey ? `Open ${res.createdIssueKey}` : undefined,
      });
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Task creation failed.');
    } finally {
      setCreatingReview(false);
    }
  };

  const userSelectOptions = reviewProjectUsers.map((u) => ({
    label: u.displayName,
    value: u.accountId,
  }));

  const projectSelectOptions = projects.map((p) => ({
    label: `${p.name} (${p.key})`,
    value: p.key,
  }));

  return (
    <ModalTransition>
      {gap ? (
        <Modal onClose={onClose}>
          <ModalHeader>
            <ModalTitle>Assign Backup Confluence Doc Reviewer</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.200">
              {modalError ? (
                <SectionMessage appearance="error" title="Backup Review Task Error">
                  <Text>{modalError}</Text>
                </SectionMessage>
              ) : null}
              <SectionMessage appearance="information" title={gap.title}>
                <Text>
                  Creates a Jira review task with this solo-maintained Confluence page
                  remote-linked, so a second teammate co-owns the runbook before handoff.
                </Text>
              </SectionMessage>
              <Stack space="space.050">
                <Label labelFor="doc-reviewer-project">Target Jira Project</Label>
                <Select
                  inputId="doc-reviewer-project"
                  options={projectSelectOptions}
                  value={projectSelectOptions.find((o) => o.value === reviewProjectKey)}
                  onChange={(opt) => {
                    if (opt && typeof opt.value === 'string') setReviewProjectKey(opt.value);
                  }}
                />
              </Stack>
              <Stack space="space.050">
                <Label labelFor="doc-reviewer-select">Backup Reviewer</Label>
                {loadingReviewUsers ? (
                  <Inline space="space.100" alignBlock="center">
                    <Spinner size="small" />
                    <Text>Loading project teammates...</Text>
                  </Inline>
                ) : userSelectOptions.length === 0 ? (
                  !modalError ? (
                    <SectionMessage appearance="warning" title="No assignable teammates found">
                      <Text>
                        {`No assignable users were returned for project ${reviewProjectKey}. Select a different Jira project to assign a backup reviewer.`}
                      </Text>
                    </SectionMessage>
                  ) : null
                ) : (
                  <Select
                    inputId="doc-reviewer-select"
                    options={userSelectOptions}
                    value={userSelectOptions.find((o) => o.value === reviewAssigneeId)}
                    onChange={(opt) => {
                      if (opt && typeof opt.value === 'string') setReviewAssigneeId(opt.value);
                    }}
                  />
                )}
              </Stack>
              <Stack space="space.050">
                <Label labelFor="doc-reviewer-notes">Optional Review Notes</Label>
                <TextArea
                  id="doc-reviewer-notes"
                  placeholder="e.g., Verify failover commands and add your on-call contact info."
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                />
              </Stack>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={onClose}>
              Cancel
            </Button>
            <Button
              appearance="primary"
              isDisabled={
                creatingReview || loadingReviewUsers || !reviewAssigneeId || !reviewProjectKey
              }
              onClick={handleCreate}
            >
              {creatingReview ? 'Creating Task...' : 'Create Backup Review Task'}
            </Button>
          </ModalFooter>
        </Modal>
      ) : null}
    </ModalTransition>
  );
};
