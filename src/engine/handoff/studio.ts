import { randomUUID } from 'node:crypto';
import { listConfluenceSpaces } from '../confluenceClient';
import {
  readRovoHandoffDraft,
  readDossierDraft,
  getHandoffPlanById,
  saveRovoHandoffDraft,
  queryHandoffPlans,
} from '../historyStore';
import {
  isPlanParticipant,
  canUserViewPlan,
  redactPlanForViewer,
  listVisibleHandoffHistory,
} from '../handoffLifecycleService';
import {
  fetchSingleIssue,
  getCurrentUser,
  getSiteBaseUrl,
  getStudioUrl,
  listAssignableUsers,
  listJiraProjects,
} from '../jiraClient';
import { normalizeIssueKey } from '../queryUtils';
import { JiraUser, RovoHandoffDraft } from '../types';

export async function getStudioBootstrapData(
  scopedProjectKey?: string, draftId?: string, dossierPlanId?: string, dossierDraftId?: string,
) {
  const [currentUser, projects, users, confluenceSpaces, firstHistoryPage] =
    await Promise.all([
      getCurrentUser(),
      listJiraProjects(),
      scopedProjectKey ? listAssignableUsers(scopedProjectKey) : listAssignableUsers(),
      listConfluenceSpaces(),
      queryHandoffPlans({ limit: 50 }),
    ]);

  const visibleProjectKeys = new Set(projects.map((p) => p.key));
  const [history, dossierPlan, dossierDraft] = await Promise.all([
    listVisibleHandoffHistory(
      10,
      currentUser.accountId,
      visibleProjectKeys,
      firstHistoryPage
    ),
    dossierPlanId ? getHandoffPlanById(dossierPlanId) : undefined,
    dossierDraftId ? readDossierDraft(dossierDraftId, currentUser.accountId) : undefined,
  ]);
  const openedPlan = dossierPlan && canUserViewPlan(dossierPlan, currentUser.accountId, visibleProjectKeys)
    ? await redactPlanForViewer(dossierPlan, currentUser.accountId)
    : undefined;
  const visibleDossier = openedPlan &&
    (openedPlan.tickets.length > 0 || isPlanParticipant(openedPlan, currentUser.accountId)) ? openedPlan : undefined;

  const uniqueUsers = new Map<string, JiraUser>();
  uniqueUsers.set(currentUser.accountId, currentUser);
  for (const u of users) {
    if (u.accountId) uniqueUsers.set(u.accountId, u);
  }

  return {
    currentUser,
    projects,
    users: Array.from(uniqueUsers.values()),
    confluenceAvailable: confluenceSpaces.available,
    confluenceSpaces: confluenceSpaces.spaces,
    history: visibleDossier ? [visibleDossier, ...history.filter((plan) => plan.id !== visibleDossier.id)] : history,
    openedDossierId: visibleDossier?.id,
    dossierDraft,
    dossierUnavailable: Boolean((dossierPlanId && !visibleDossier) || (dossierDraftId && !dossierDraft)),
    rovoDraft: draftId ? await readRovoHandoffDraft(draftId, currentUser.accountId) : undefined,
  };
}

export async function prepareTicketHandoffInStudio(draft: RovoHandoffDraft) {
  const [issue, currentUser, siteBaseUrl] = await Promise.all([
    fetchSingleIssue(normalizeIssueKey(draft.issueKey)),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (issue.statusCategory.toLowerCase() === 'done') {
    throw new Error('This ticket is closed. Reopen it in Jira before preparing a handoff.');
  }
  const studioUrl = getStudioUrl(siteBaseUrl);
  if (!studioUrl) {
    throw new Error('Open Baton Handoff Studio from Jira Apps and review the ticket there.');
  }
  const id = randomUUID();
  await saveRovoHandoffDraft(id, currentUser.accountId, { ...draft, issueKey: issue.key });
  return {
    issueKey: issue.key,
    reviewUrl: `${studioUrl}?handoff=${id}`,
    message: 'Open this preview in Baton Handoff Studio, confirm or change the backup owner, then apply.',
  };
}
