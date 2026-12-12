import { useEffect, useRef, useState } from 'react';
import { view } from '@forge/bridge';
import { invoke } from '../invoke';
import {
  ConfluenceSpaceSummary,
  ExecutedHandoffPlan,
  JiraProjectSummary,
  JiraUser,
  RovoHandoffDraft,
} from '../../engine/types';
import type { Dispatch, SetStateAction } from 'react';

export interface BootstrapData {
  currentUser: JiraUser;
  projects: JiraProjectSummary[];
  users: JiraUser[];
  confluenceAvailable: boolean;
  confluenceSpaces: ConfluenceSpaceSummary[];
  history: ExecutedHandoffPlan[];
  historyUnavailable?: boolean;
  rovoDraft?: RovoHandoffDraft;
  openedDossierId?: string;
  dossierDraft?: { accountId: string; projectKey?: string };
  dossierUnavailable?: boolean;
}

interface StudioBootstrapOptions {
  contextProjectKey?: string;
  setHistory: (history: ExecutedHandoffPlan[]) => void;
  setHistoryUnavailable: (failed: boolean) => void;
  setErrorMessage: (message: string | null) => void;
  setActiveTab: (tab: number) => void;
  setSelectedUserId: Dispatch<SetStateAction<string>>;
  setSelectedProjectKey: Dispatch<SetStateAction<string>>;
  setSelectedSpaceId: Dispatch<SetStateAction<string>>;
  setSelectedIssueKey: (issueKey: string) => void;
  runAnalysis: (accountId: string, projectKey: string) => Promise<void>;
}

export function useStudioBootstrap({
  contextProjectKey, setHistory, setHistoryUnavailable, setErrorMessage, setActiveTab, setSelectedUserId,
  setSelectedProjectKey, setSelectedSpaceId, setSelectedIssueKey, runAnalysis,
}: StudioBootstrapOptions) {
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  const [loadingBootstrap, setLoadingBootstrap] = useState(true);
  const hasOpenedRovoDraft = useRef(false);
  const hasOpenedDossierDraft = useRef(false);

  const bootstrapRequestIdRef = useRef(0);
  const usersRequestIdRef = useRef(0);
  const currentUserIdRef = useRef('');

  const refreshProjectUsers = async (projectScope: string) => {
    const reqId = ++usersRequestIdRef.current;
    try {
      const fetched = await invoke<JiraUser[]>('listUsers', {
        projectKey: projectScope || undefined,
      });
      if (reqId !== usersRequestIdRef.current) return;
      const currentUserId = currentUserIdRef.current;
      const validIds = new Set(fetched.map((u) => u.accountId).filter(Boolean));
      if (currentUserId) validIds.add(currentUserId);
      setBootstrap((prev) => {
        if (!prev) return prev;
        const uniqueUsers = new Map<string, JiraUser>();
        uniqueUsers.set(prev.currentUser.accountId, prev.currentUser);
        for (const u of fetched) {
          if (u.accountId) uniqueUsers.set(u.accountId, u);
        }
        return { ...prev, users: Array.from(uniqueUsers.values()) };
      });
      setSelectedUserId((prev) => (prev && validIds.has(prev) ? prev : currentUserId));
    } catch {
      // Keep existing user list if refresh fails
    }
  };

  const loadBootstrap = async (projectScope?: string) => {
    const reqId = ++bootstrapRequestIdRef.current;
    setLoadingBootstrap(true);
    setErrorMessage(null);
    try {
      const page = await view.createHistory().catch(() => undefined);
      const query = new URLSearchParams(page?.location.search);
      const data = await invoke<BootstrapData>('getBootstrap', {
        projectKey: projectScope || undefined,
        draftId: query.get('handoff') ?? undefined,
        dossierPlanId: query.get('dossierPlan') ?? undefined,
        dossierDraftId: query.get('dossierDraft') ?? undefined,
      });
      if (reqId !== bootstrapRequestIdRef.current) return;
      currentUserIdRef.current = data.currentUser.accountId;
      setBootstrap(data);
      setHistory(data.history ?? []);
      setHistoryUnavailable(Boolean(data.historyUnavailable));
      if (data.openedDossierId) setActiveTab(3);
      if (data.dossierUnavailable) {
        setErrorMessage('This dossier has expired or is unavailable with your current Jira access.');
      }
      if (data.dossierDraft && !hasOpenedDossierDraft.current) {
        hasOpenedDossierDraft.current = true;
        setSelectedUserId(data.dossierDraft.accountId);
        setSelectedProjectKey(data.dossierDraft.projectKey ?? '');
        setActiveTab(0);
        void runAnalysis(data.dossierDraft.accountId, data.dossierDraft.projectKey ?? '');
      }
      if (data.rovoDraft && !hasOpenedRovoDraft.current) {
        hasOpenedRovoDraft.current = true;
        setSelectedIssueKey(data.rovoDraft.issueKey);
      }
      setSelectedUserId((prev) => prev || data.currentUser.accountId);
      setSelectedProjectKey((prev) => prev || projectScope || '');
      if (data.confluenceSpaces.length > 0) {
        setSelectedSpaceId((prev) => prev || data.confluenceSpaces[0].id);
      }
    } catch (err) {
      if (reqId !== bootstrapRequestIdRef.current) return;
      setHistoryUnavailable(true);
      setErrorMessage(err instanceof Error ? err.message : 'Failed to initialize Baton Studio.');
    } finally {
      if (reqId === bootstrapRequestIdRef.current) {
        setLoadingBootstrap(false);
      }
    }
  };

  useEffect(() => {
    void loadBootstrap(contextProjectKey);
  }, [contextProjectKey]);

  return { bootstrap, loadingBootstrap, loadBootstrap, refreshProjectUsers };
}
