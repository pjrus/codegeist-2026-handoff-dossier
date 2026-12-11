import { randomUUID } from 'node:crypto';
import { getAppContext } from '@forge/api';
import {
  fetchConfluencePagesForUser,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from './confluenceClient';
import {
  clearExecutionTickets,
  discardPendingHandoff,
  getActiveIssuePlanId,
  getExecutionTicket,
  getRawHandoffPlanById,
  readRovoHandoffDraft,
  readDossierDraft,
  saveDossierDraft,
  getHandoffPlanById,
  saveExecutionTicket,
  savePendingHandoff,
  saveRovoHandoffDraft,
  withHandoffLock,
  findLatestActivePlanForIssue,
  queryHandoffPlans,
  saveHandoffPlan,
} from './historyStore';
import {
  isPlanParticipant,
  canUserViewPlan,
  redactPlanForViewer,
  listVisibleHandoffHistory,
} from './handoffLifecycleService';
import {
  countOpenWipByAssignee,
  fetchIssueAssignment,
  fetchIssuesByKeys,
  fetchOpenIssuesForUser,
  fetchSingleIssue,
  getCurrentUser,
  getSiteBaseUrl,
  getStudioUrl,
  hasHandoffComment,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
  resolveAbsoluteSiteUrl,
} from './jiraClient';
import {
  buildContinuityBriefText,
  buildProjectCollaboratorIndex,
  computeRiskScore,
  detectTribalKnowledgeGaps,
  hasTribalKnowledgeGap,
  rankReplacementCandidates,
} from './scoring';
import { mapWithConcurrency, normalizeIssueKey, normalizeProjectKey } from './queryUtils';
import { fetchTeamworkGraphContext, ingestHandoffPlansToTeamworkGraph } from './twgClient';
import {
  ActiveTicketHandoff,
  AnalyzedTicket,
  ConfluencePageSnapshot,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  HandoffPreview,
  JiraIssueSnapshot,
  JiraUser,
  PendingHandoffTicket,
  RovoHandoffDraft,
  TicketAssignmentSelection,
  TwgCollaborationEdge,
} from './types';

export {
  analyzeTeamBusFactor,
  createContinuityGapMitigationTask,
} from './busFactorService';
export {
  assignBackupDocReview,
  bulkDraftAndLinkRunbooks,
  draftAndLinkRunbookForTicket,
  getConfluencePageContinuity,
  linkExistingDocToTicket,
  nudgeOwnerForTicketDoc,
} from './gapRemediationService';
export {
  acknowledgeTicketHandoff,
  getWelcomeBackDiff,
  listHandoffHistory,
  reclaimHandoffTickets,
  rollbackHandoffPlan,
} from './handoffLifecycleService';

/**
 * Resolves Confluence pages linked to a Jira issue, enriching from the user's Confluence page map
 * when available and falling back to Jira remote link metadata so pages authored by teammates
 * (or outside the user's recent 50 pages) still count as valid documentation.
 */
function resolveLinkedConfluencePages(
  issue: JiraIssueSnapshot,
  pageById: Map<string, ConfluencePageSnapshot>
): ConfluencePageSnapshot[] {
  const resolved: ConfluencePageSnapshot[] = [];
  const seen = new Set<string>();

  for (const remote of issue.remoteConfluenceLinks ?? []) {
    if (seen.has(remote.pageId)) continue;
    seen.add(remote.pageId);
    const enriched = pageById.get(remote.pageId);
    if (enriched) {
      resolved.push(enriched);
    } else {
      resolved.push({
        id: remote.pageId,
        title: remote.title || 'Linked Confluence Page',
        url: remote.url,
        lastUpdated: '',
        contributorAccountIds: [],
      });
    }
  }

  for (const pageId of issue.remoteConfluencePageIds) {
    if (seen.has(pageId)) continue;
    seen.add(pageId);
    const enriched = pageById.get(pageId);
    if (enriched) {
      resolved.push(enriched);
    } else {
      resolved.push({
        id: pageId,
        title: `Confluence Page #${pageId}`,
        url: `/wiki/pages/${pageId}`,
        lastUpdated: '',
        contributorAccountIds: [],
      });
    }
  }

  return resolved;
}

const MAX_RECOMMENDED_REPLACEMENTS = 20;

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

export async function analyzeUserHandoff(
  requestedAccountId: string,
  projectKey?: string,
  reconcileIssues?: number[]
): Promise<HandoffPreview> {
  const currentUser = await getCurrentUser();
  const outgoingAccountId =
    !requestedAccountId || requestedAccountId === 'current'
      ? currentUser.accountId
      : requestedAccountId;

  const normalizedProjectKey = normalizeProjectKey(projectKey);
  const [issueSearch, teammates, workload, confluenceResult, twgContext] = await Promise.all([
    fetchOpenIssuesForUser(outgoingAccountId, normalizedProjectKey, undefined, reconcileIssues),
    listAssignableUsers(normalizedProjectKey),
    countOpenWipByAssignee(normalizedProjectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphContext(outgoingAccountId),
  ]);
  const wipByAccountId = workload.partial ? undefined : workload.counts;
  const { issues, truncated } = issueSearch;
  const twgEdges = twgContext.edges;
  const candidateProjects = [...new Set(issues.map((issue) => issue.projectKey).filter(Boolean))];
  const usersByProject = new Map(await mapWithConcurrency(candidateProjects, 4, async (key) => [
    key, key === normalizedProjectKey ? teammates : await listAssignableUsers(key),
  ] as const));

  const outgoingUser =
    teammates.find((u) => u.accountId === outgoingAccountId) ??
    issues.find((i) => i.assignee?.accountId === outgoingAccountId)?.assignee ??
    (outgoingAccountId === currentUser.accountId
      ? currentUser
      : { accountId: outgoingAccountId, displayName: 'Selected User' });

  const otherTeammates = [...new Map(
    [...usersByProject.values()].flat().filter((user) => user.accountId !== outgoingAccountId)
      .map((user) => [user.accountId, user])
  ).values()];
  const singleUserMode = otherTeammates.length === 0 && issues.length > 0 &&
    issues.every((issue) => usersByProject.get(issue.projectKey)?.some((user) => user.accountId === currentUser.accountId));

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const collaboratorIndex = buildProjectCollaboratorIndex(issues);

  const analyzedTickets: AnalyzedTicket[] = issues
    .map((issue) => {
      const linkedPages = resolveLinkedConfluencePages(issue, pageById);
      const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
      const hasGap = hasTribalKnowledgeGap(issue, linkedPages.length);

      const recommendedReplacements = singleUserMode
        ? [
            {
              accountId: currentUser.accountId,
              displayName: `${currentUser.displayName} (Self-Handoff · Sandbox)`,
              score: 18,
              reasons: ['Single-user site fallback', 'Posts full continuity brief & dossier'],
              currentWip: issues.length,
            },
          ]
        : rankReplacementCandidates(
            issue,
            linkedPages,
            issues,
            usersByProject.get(issue.projectKey) ?? [],
            twgEdges,
            wipByAccountId,
            outgoingAccountId,
            { maxResults: MAX_RECOMMENDED_REPLACEMENTS, collaboratorIndex }
          );

      return {
        issue,
        riskScore,
        riskLevel,
        riskFactors,
        linkedPages,
        hasTribalKnowledgeGap: hasGap,
        recommendedReplacements,
        defaultReplacementAccountId: recommendedReplacements[0]?.accountId,
      };
    })
    .sort((a, b) => b.riskScore - a.riskScore);

  const { gaps, soloDocs } = detectTribalKnowledgeGaps(
    analyzedTickets,
    confluenceResult.pages,
    outgoingAccountId
  );

  const criticalOrHighRiskCount = analyzedTickets.filter(
    (t) => t.riskLevel === 'Critical' || t.riskLevel === 'High'
  ).length;

  return {
    generatedAt: new Date().toISOString(),
    outgoingUser,
    projectKey: normalizedProjectKey,
    totalOpenTickets: analyzedTickets.length,
    criticalOrHighRiskCount,
    tribalKnowledgeGapCount: gaps.filter((g) => g.kind === 'undocumented_ticket').length,
    soloMaintainedDocCount: soloDocs.length,
    twgSignalCount: twgEdges.length + twgContext.connectedWorkItemCount,
    twgPartial: !twgContext.connected || twgContext.partial,
    confluenceAvailable: confluenceResult.available,
    singleUserMode,
    truncated,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [currentUser] : otherTeammates,
    wipByAccountId,
    wipPartial: workload.partial || undefined,
  };
}

export async function getTicketContinuityBrief(
  issueKey: string,
  options?: { includeRecommendations?: boolean }
): Promise<{
  analyzed: AnalyzedTicket;
  briefText: string;
  activeHandoff?: ActiveTicketHandoff;
}> {
  const normalizedKey = normalizeIssueKey(issueKey);
  const includeRecommendations = options?.includeRecommendations ?? true;
  const [issue, currentUser] = await Promise.all([
    fetchSingleIssue(normalizedKey),
    getCurrentUser(),
  ]);
  const outgoingAccountId = issue.assignee?.accountId ?? '';
  const outgoingUser = issue.assignee ?? {
    accountId: '',
    displayName: 'Unassigned',
  };

  let teammates: JiraUser[] = [];
  let wipByAccountId: Record<string, number> | undefined;
  let confluenceResult: { available: boolean; pages: ConfluencePageSnapshot[] } = {
    available: false,
    pages: [],
  };
  let twgEdges: TwgCollaborationEdge[] = [];
  let activePlan: ExecutedHandoffPlan | undefined;

  if (includeRecommendations) {
    const [fetchedTeammates, fetchedWip, fetchedConfluence, twgContext, foundPlan] =
      await Promise.all([
        listAssignableUsers(issue.projectKey),
        countOpenWipByAssignee(issue.projectKey),
        outgoingAccountId
          ? fetchConfluencePagesForUser(outgoingAccountId)
          : Promise.resolve({ available: false, pages: [] as ConfluencePageSnapshot[] }),
        outgoingAccountId
          ? fetchTeamworkGraphContext(outgoingAccountId)
          : Promise.resolve({ edges: [], connectedWorkItemCount: 0, connected: false }),
        findLatestActivePlanForIssue(normalizedKey).catch(() => undefined),
      ]);
    teammates = fetchedTeammates;
    wipByAccountId = fetchedWip.partial ? undefined : fetchedWip.counts;
    confluenceResult = fetchedConfluence;
    twgEdges = twgContext.edges;
    activePlan = foundPlan;
  } else {
    const [fetchedConfluence, foundPlan] = await Promise.all([
      issue.remoteConfluencePageIds.length > 0 && outgoingAccountId
        ? fetchConfluencePagesForUser(outgoingAccountId)
        : Promise.resolve({ available: true, pages: [] as ConfluencePageSnapshot[] }),
      findLatestActivePlanForIssue(normalizedKey).catch(() => undefined),
    ]);
    confluenceResult = fetchedConfluence;
    activePlan = foundPlan;
  }

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const linkedPages = resolveLinkedConfluencePages(issue, pageById);

  const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
  const hasGap = hasTribalKnowledgeGap(issue, linkedPages.length);

  const recommendedReplacements = includeRecommendations
    ? rankReplacementCandidates(
        issue,
        linkedPages,
        [issue],
        teammates,
        twgEdges,
        wipByAccountId,
        outgoingAccountId,
        { maxResults: MAX_RECOMMENDED_REPLACEMENTS }
      )
    : [];

  const analyzed: AnalyzedTicket = {
    issue,
    riskScore,
    riskLevel,
    riskFactors,
    linkedPages,
    hasTribalKnowledgeGap: hasGap,
    recommendedReplacements,
    defaultReplacementAccountId: recommendedReplacements[0]?.accountId,
  };

  const topCandidateName = recommendedReplacements[0]?.displayName ?? 'Incoming Owner';
  const briefText = buildContinuityBriefText(analyzed, outgoingUser, topCandidateName);

  let activeHandoff: ActiveTicketHandoff | undefined;
  if (activePlan) {
    const ticketEntry = activePlan.tickets.find(
      (t) => normalizeIssueKey(t.issueKey) === normalizedKey && t.reassigned
    );
    if (ticketEntry && ticketEntry.newAssigneeAccountId === issue.assignee?.accountId) {
      const ack =
        activePlan.acknowledgments?.[normalizedKey] ??
        activePlan.acknowledgments?.[ticketEntry.issueKey];
      const viewerIsParticipant = isPlanParticipant(activePlan, currentUser.accountId);
      const canAcknowledge =
        currentUser.accountId === ticketEntry.newAssigneeAccountId ||
        currentUser.accountId === activePlan.executedByAccountId ||
        currentUser.accountId === activePlan.outgoingAccountId;
      activeHandoff = {
        planId: activePlan.id,
        outgoingAccountId: activePlan.outgoingAccountId,
        outgoingDisplayName: activePlan.outgoingDisplayName,
        incomingAccountId: ticketEntry.newAssigneeAccountId,
        incomingDisplayName: ticketEntry.newAssigneeDisplayName,
        handedOffAt: activePlan.executedAt,
        leaveStartDate: viewerIsParticipant ? activePlan.leaveStartDate : undefined,
        returnDate: viewerIsParticipant ? activePlan.returnDate : undefined,
        canAcknowledge,
        acknowledged: Boolean(ack),
        acknowledgment: ack,
      };
    }
  }

  return { analyzed, briefText, activeHandoff };
}

export async function prepareTicketHandoffInStudio(draft: RovoHandoffDraft) {
  const [issue, currentUser, siteBaseUrl] = await Promise.all([
    fetchSingleIssue(normalizeIssueKey(draft.issueKey)),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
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

export async function executeSingleTicketHandoff(params: TicketAssignmentSelection & {
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
}): Promise<ExecutedTicketResult> {
  const [issue, executor, siteBaseUrl] = await Promise.all([
    fetchSingleIssue(normalizeIssueKey(params.issueKey)),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (issue.statusCategory.toLowerCase() === 'done') {
    throw new Error('This ticket is closed. Refresh the preview before executing a handoff.');
  }
  const outgoingUser = issue.assignee ?? { accountId: '', displayName: 'Unassigned' };
  const previousAssignee = issue.assignee?.accountId ?? null;
  if (params.expectedAssigneeAccountId !== undefined && previousAssignee !== params.expectedAssigneeAccountId) {
    throw new Error('The Jira assignee changed. Refresh the preview before executing a handoff.');
  }
  const teammates = params.newAssigneeDisplayName ? [] : await listAssignableUsers(issue.projectKey).catch(() => []);
  const targetName = params.newAssigneeDisplayName?.trim()
    || (teammates.find((user) => user.accountId === params.newAssigneeAccountId)?.displayName
    ?? (params.newAssigneeAccountId === executor.accountId ? executor.displayName : params.newAssigneeAccountId));
  const linkedPages = resolveLinkedConfluencePages(issue, new Map());
  const analyzed = {
    issue,
    ...computeRiskScore(issue, linkedPages.length),
    linkedPages,
    hasTribalKnowledgeGap: hasTribalKnowledgeGap(issue, linkedPages.length),
    recommendedReplacements: [],
  };
  const ticket = planTicket(analyzed, outgoingUser, params, targetName, params);
  const plan = createPendingPlan({
    executor, outgoingUser, siteBaseUrl, projectKey: issue.projectKey, planned: [ticket],
    input: { ...params, outgoingAccountId: outgoingUser.accountId, assignments: [params] },
  });
  await savePendingHandoff(plan);
  const result = await resumeBatchHandoff(plan.id, executor);
  if (result.executionPending) {
    throw new Error('Handoff paused. Open Handoff History and select Resume handoff.');
  }
  return result.tickets[0];
}

/**
 * Non-destructive Confluence Handoff Dossier publisher (used by Rovo when the user
 * asks for a dossier without explicitly confirming Jira reassignments).
 */
export async function publishDraftHandoffDossier(params: {
  preview: HandoffPreview;
  spaceId: string;
}): Promise<{
  mode: 'draft';
  outgoingUser: string;
  totalOpenTickets: number;
  confluenceDossierUrl?: string;
  confluenceDossierTitle?: string;
  message: string;
}> {
  const { preview, spaceId } = params;
  const [siteBaseUrl, owner] = await Promise.all([getSiteBaseUrl(), getCurrentUser()]);
  const studioUrl = getStudioUrl(siteBaseUrl);
  if (!studioUrl) throw new Error('Could not create a link to Baton Handoff Studio.');
  const id = randomUUID();
  await saveDossierDraft(id, owner.accountId, {
    accountId: preview.outgoingUser.accountId,
    projectKey: preview.projectKey,
  });
  const dossier = await publishConfluenceHandoffDossier({
    spaceId,
    titleSuffix: id,
    studioUrl: `${studioUrl}?dossierDraft=${id}`,
  });
  const absoluteDossierUrl = dossier?.url
    ? await resolveAbsoluteSiteUrl(dossier.url, siteBaseUrl)
    : undefined;

  return {
    mode: 'draft',
    outgoingUser: preview.outgoingUser.displayName,
    totalOpenTickets: preview.totalOpenTickets,
    confluenceDossierUrl: absoluteDossierUrl,
    confluenceDossierTitle: dossier?.title,
    message: absoluteDossierUrl
      ? `Published draft Confluence Handoff Dossier (${dossier?.title}) without modifying Jira tickets.`
      : 'Could not publish Confluence Handoff Dossier — check Confluence space permissions.',
  };
}

/**
 * Lightweight context builder for `executeBatchHandoff`:
 * fetches ONLY the selected issue keys (skipping team WIP counts, Teamwork Graph queries,
 * and replacement ranking) to reserve the invocation budget for Jira writes.
 */
async function buildLightweightExecutionPreview(
  input: ExecuteHandoffInput,
  executor: JiraUser
): Promise<HandoffPreview> {
  const outgoingAccountId =
    !input.outgoingAccountId || input.outgoingAccountId === 'current'
      ? executor.accountId
      : input.outgoingAccountId;
  const requestedKeys = input.assignments
    .filter((s) => Boolean(s.newAssigneeAccountId) && Boolean(s.issueKey?.trim()))
    .map((s) => normalizeIssueKey(s.issueKey));

  const normalizedProjectKey = normalizeProjectKey(input.projectKey);
  const [fetchedIssues, teammates, confluenceResult] = await Promise.all([
    fetchIssuesByKeys(requestedKeys, { includeRemoteLinks: true }),
    listAssignableUsers(normalizedProjectKey),
    input.spaceId
      ? fetchConfluencePagesForUser(outgoingAccountId)
      : Promise.resolve({ available: false, pages: [] as ConfluencePageSnapshot[] }),
  ]);

  const openSelectedIssues = fetchedIssues.filter(
    (issue) =>
      issue.statusCategory.toLowerCase() !== 'done' &&
      (!issue.assignee?.accountId || issue.assignee.accountId === outgoingAccountId) &&
      (!normalizedProjectKey || normalizeProjectKey(issue.projectKey) === normalizedProjectKey)
  );

  const outgoingUser =
    teammates.find((u) => u.accountId === outgoingAccountId) ??
    openSelectedIssues.find((i) => i.assignee?.accountId === outgoingAccountId)?.assignee ??
    (outgoingAccountId === executor.accountId
      ? executor
      : { accountId: outgoingAccountId, displayName: 'Selected User' });

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const analyzedTickets: AnalyzedTicket[] = openSelectedIssues.map((issue) => {
    const linkedPages = resolveLinkedConfluencePages(issue, pageById);
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
    return {
      issue,
      riskScore,
      riskLevel,
      riskFactors,
      linkedPages,
      hasTribalKnowledgeGap: hasTribalKnowledgeGap(issue, linkedPages.length),
      recommendedReplacements: [],
    };
  });

  const { gaps, soloDocs } = detectTribalKnowledgeGaps(
    analyzedTickets,
    confluenceResult.pages,
    outgoingAccountId
  );

  const otherTeammates = teammates.filter((t) => t.accountId !== outgoingAccountId);
  const singleUserMode = otherTeammates.length === 0;

  return {
    generatedAt: new Date().toISOString(),
    outgoingUser,
    projectKey: normalizedProjectKey,
    totalOpenTickets: analyzedTickets.length,
    criticalOrHighRiskCount: analyzedTickets.filter(
      (t) => t.riskLevel === 'Critical' || t.riskLevel === 'High'
    ).length,
    tribalKnowledgeGapCount: gaps.filter((g) => g.kind === 'undocumented_ticket').length,
    soloMaintainedDocCount: soloDocs.length,
    twgSignalCount: 0,
    confluenceAvailable: confluenceResult.available,
    singleUserMode,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [executor] : otherTeammates,
  };
}

export async function executeBatchHandoff(
  input: ExecuteHandoffInput
): Promise<ExecutedHandoffPlan> {
  const [executor, siteBaseUrl] = await Promise.all([getCurrentUser(), getSiteBaseUrl()]);
  const preview = await buildLightweightExecutionPreview(input, executor);

  const ticketByKey = new Map(preview.tickets.map((ticket) => [normalizeIssueKey(ticket.issue.key), ticket]));
  const teammateById = new Map(preview.availableTeammates.map((user) => [user.accountId, user]));
  const distinct = new Map(input.assignments.map((selection) => [normalizeIssueKey(selection.issueKey), selection]));
  const planned = Array.from(distinct, ([issueKey, selection]) => {
    const ticket = ticketByKey.get(issueKey);
    const assignee = ticket?.issue.assignee?.accountId ?? null;
    if (!ticket || (selection.expectedAssigneeAccountId !== undefined && selection.expectedAssigneeAccountId !== assignee)) {
      return {
        ...selection, issueKey, summary: 'Issue unavailable or changed',
        riskLevel: 'Low' as const, riskScore: 0,
        newAssigneeDisplayName: selection.newAssigneeAccountId,
        reassigned: false, commentPosted: false, brief: '', finished: true,
        error: 'Issue unavailable, closed, or assigned to someone else. Refresh the preview.',
      };
    }
    const targetName = teammateById.get(selection.newAssigneeAccountId)?.displayName ?? selection.newAssigneeAccountId;
    return planTicket(ticket, preview.outgoingUser, selection, targetName, input);
  });
  if (!planned.some((ticket) => !ticket.finished)) {
    throw new Error('No selected open tickets remain to hand off. Refresh the preview and try again.');
  }

  const plan = createPendingPlan({
    executor, outgoingUser: preview.outgoingUser, projectKey: preview.projectKey, siteBaseUrl, planned, input,
  });
  await savePendingHandoff(plan);
  return resumeBatchHandoff(plan.id, executor);
}

function planTicket(
  ticket: AnalyzedTicket,
  outgoing: JiraUser,
  selection: TicketAssignmentSelection,
  newAssigneeDisplayName: string,
  input: Pick<ExecuteHandoffInput, 'handoffNotes' | 'leaveStartDate' | 'returnDate'>
): PendingHandoffTicket {
  return {
    issueKey: normalizeIssueKey(ticket.issue.key),
    summary: ticket.issue.summary,
    riskScore: ticket.riskScore,
    riskLevel: ticket.riskLevel,
    newAssigneeAccountId: selection.newAssigneeAccountId,
    newAssigneeDisplayName,
    previousAssigneeAccountId: ticket.issue.assignee?.accountId ?? null,
    reassigned: false,
    commentPosted: false,
    hasTribalKnowledgeGap: ticket.hasTribalKnowledgeGap,
    brief: buildContinuityBriefText(ticket, outgoing, newAssigneeDisplayName, undefined, {
      leaveStartDate: input.leaveStartDate,
      returnDate: input.returnDate,
      forJiraComment: true,
    }),
  };
}

function ticketResult(ticket: PendingHandoffTicket): ExecutedTicketResult {
  const { brief, assignmentStarted, previousPlanId, commentStarted, finished, hasTribalKnowledgeGap, ...result } = ticket;
  return result;
}

function createPendingPlan(params: {
  executor: JiraUser;
  outgoingUser: JiraUser;
  projectKey?: string;
  siteBaseUrl?: string;
  planned: PendingHandoffTicket[];
  input: ExecuteHandoffInput;
}): ExecutedHandoffPlan {
  const { executor, outgoingUser, projectKey, siteBaseUrl, planned, input } = params;
  return {
    id: `plan-${Date.now()}-${randomUUID().slice(0, 8)}`,
    executedAt: new Date().toISOString(),
    executedByAccountId: executor.accountId,
    outgoingAccountId: outgoingUser.accountId,
    outgoingDisplayName: outgoingUser.displayName,
    projectKey,
    siteBaseUrl,
    totalTickets: planned.length,
    reassignedCount: 0,
    criticalOrHighRiskCount: planned.filter((ticket) => ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High').length,
    tribalKnowledgeGapCount: planned.filter((ticket) => ticket.hasTribalKnowledgeGap).length,
    twgIngested: false,
    notes: input.handoffNotes,
    leaveStartDate: input.leaveStartDate?.trim() || undefined,
    returnDate: input.returnDate?.trim() || undefined,
    pendingExecution: { spaceId: input.spaceId, tickets: planned },
    tickets: planned.map(ticketResult),
  };
}

function jiraRejectedWrite(error: unknown): boolean {
  const status = (error as { status?: number } | undefined)?.status;
  return status !== undefined && [400, 401, 403, 404, 422].includes(status);
}

async function executePendingTicket(plan: ExecutedHandoffPlan, initial: PendingHandoffTicket) {
  if (initial.finished) return initial;
  return withHandoffLock(`issue:${initial.issueKey}`, async () => {
    const ticket = (await getExecutionTicket(plan.id, initial.issueKey)) ?? { ...initial };
    if (ticket.finished) return ticket;
    const live = await fetchIssueAssignment(ticket.issueKey).catch((error: unknown) => {
      if (!jiraRejectedWrite(error)) throw error;
      return undefined;
    });
    if (!live) {
      ticket.assignmentUnverified = Boolean(ticket.assignmentStarted && !ticket.reassigned);
      ticket.error = ticket.assignmentUnverified
        ? 'Jira access changed before Baton could confirm the assignment. Verify this issue in Jira.'
        : 'This issue is no longer accessible. Review its Jira permissions.';
      ticket.finished = true;
      await saveExecutionTicket(plan.id, ticket);
      return ticket;
    }
    let assignedNow = false;
    if (!ticket.reassigned) {
      const activePlanId = await getActiveIssuePlanId(ticket.issueKey) ?? null;
      if (ticket.assignmentStarted && ticket.previousPlanId !== undefined && activePlanId !== ticket.previousPlanId) {
        ticket.error = 'A newer handoff owns this issue. Review the assignment in Jira.';
        ticket.finished = true;
        await saveExecutionTicket(plan.id, ticket);
        return ticket;
      }
      const alreadyApplied = ticket.assignmentStarted && live.accountId === ticket.newAssigneeAccountId;
      if (alreadyApplied) {
        ticket.reassigned = true;
      } else if (live.done || live.accountId !== ticket.previousAssigneeAccountId) {
        ticket.error = 'Jira status or assignee changed. Review the issue before handing it off.';
      } else {
        ticket.assignmentStarted = true;
        ticket.previousPlanId = activePlanId;
        await saveExecutionTicket(plan.id, ticket);
        try {
          await reassignJiraIssue(ticket.issueKey, ticket.newAssigneeAccountId);
          ticket.reassigned = true;
          assignedNow = true;
        } catch (err) {
          if (!jiraRejectedWrite(err)) throw err;
          ticket.error = err instanceof Error ? err.message : 'Jira rejected the assignee.';
        }
      }
      await saveExecutionTicket(plan.id, ticket, ticket.reassigned);
    }

    if (ticket.reassigned && !ticket.commentPosted && !assignedNow &&
        (live.accountId !== ticket.newAssigneeAccountId || await getActiveIssuePlanId(ticket.issueKey) !== plan.id)) {
      ticket.error = 'The current Jira assignment no longer matches this handoff. Baton did not post the brief.';
    } else if (ticket.reassigned && !ticket.commentPosted) {
      const marker = `[Baton plan ${plan.id}]`;
      if (ticket.commentStarted && await hasHandoffComment(ticket.issueKey, marker, plan.executedAt)) {
        ticket.commentPosted = true;
      } else {
        ticket.commentStarted = true;
        await saveExecutionTicket(plan.id, ticket);
        try {
          const notes = plan.notes?.trim();
          const text = [ticket.brief, ...(notes ? [`Manager Notes: ${notes}`] : []), marker].join('\n\n');
          await postJiraComment(ticket.issueKey, text);
          ticket.commentPosted = true;
        } catch (err) {
          if (!jiraRejectedWrite(err)) throw err;
          ticket.error = err instanceof Error ? err.message : 'Jira rejected the continuity comment.';
        }
      }
    }
    ticket.finished = true;
    await saveExecutionTicket(plan.id, ticket);
    return ticket;
  });
}

const MIN_TICKET_TIME_MS = 6_000;

function canStartHandoffWork(): boolean {
  return getAppContext().invocationRemainingTimeInMillis() > MIN_TICKET_TIME_MS;
}

export async function resumeBatchHandoff(planId: string, authenticatedExecutor?: JiraUser): Promise<ExecutedHandoffPlan> {
  const executor = authenticatedExecutor ?? await getCurrentUser();
  return withHandoffLock(`plan:${planId}`, async () => {
    const plan = await getRawHandoffPlanById(planId);
    if (!plan || plan.executedByAccountId !== executor.accountId) {
      throw new Error('This handoff is unavailable to the current user.');
    }
    if (!plan.pendingExecution) {
      return publishPendingDossier(plan, true);
    }

    const { spaceId, tickets } = plan.pendingExecution;
    const outcomes = await mapWithConcurrency(tickets, 4, async (ticket) => {
      try {
        if (!ticket.finished && !canStartHandoffWork()) {
          const receipt = await getExecutionTicket(plan.id, ticket.issueKey);
          return { ticket: receipt ?? ticket, paused: !receipt?.finished };
        }
        return { ticket: await executePendingTicket(plan, ticket) };
      } catch (error) {
        return { error };
      }
    });
    const interrupted = outcomes.find((outcome) => 'error' in outcome);
    if (interrupted) {
      throw new Error('Handoff interrupted. Open Handoff History and select Resume to reconcile Jira and continue.', {
        cause: interrupted.error,
      });
    }

    const result: ExecutedHandoffPlan = {
      ...plan,
      pendingExecution: undefined,
      pendingDossierSpaceId: spaceId,
      tickets: outcomes.flatMap((outcome) => outcome.ticket ? [ticketResult(outcome.ticket)] : []),
    };
    result.reassignedCount = result.tickets.filter((ticket) => ticket.reassigned).length;
    if (outcomes.some((outcome) => outcome.paused)) {
      return { ...result, pendingDossierSpaceId: undefined, executionPending: true };
    }
    if (!result.reassignedCount && !result.tickets.some((ticket) => ticket.assignmentUnverified)) {
      await discardPendingHandoff(plan);
      await clearExecutionTickets(plan.id, tickets).catch(() => undefined);
      return result;
    }

    if (!result.reassignedCount) result.pendingDossierSpaceId = undefined;
    await saveHandoffPlan(result);
    await clearExecutionTickets(plan.id, tickets).catch(() => undefined);
    return publishPendingDossier(result);
  });
}

async function publishPendingDossier(result: ExecutedHandoffPlan, recovering = false): Promise<ExecutedHandoffPlan> {
  if (result.pendingDossierSpaceId && !canStartHandoffWork()) {
    return { ...result, pendingDossierSpaceId: undefined, executionPending: true };
  }
  if (result.pendingDossierSpaceId) {
    const studioUrl = getStudioUrl(result.siteBaseUrl);
    const dossier = await publishConfluenceHandoffDossier({
      spaceId: result.pendingDossierSpaceId,
      titleSuffix: result.id,
      studioUrl: studioUrl ? `${studioUrl}?dossierPlan=${encodeURIComponent(result.id)}` : undefined,
      ...(recovering ? { recoverExisting: true } : {}),
    });
    if (dossier?.url) {
      result.confluenceDossierUrl = await resolveAbsoluteSiteUrl(dossier.url, result.siteBaseUrl);
      result.confluenceDossierTitle = dossier.title;
      result.pendingDossierSpaceId = undefined;
      result.confluenceDossierError = undefined;
    } else {
      result.confluenceDossierError = 'Confluence dossier could not be published. Check the space permissions and resume from Handoff History.';
    }
    result.updatedAt = new Date().toISOString();
    await saveHandoffPlan(result);
  }
  if (!canStartHandoffWork()) return result;
  try {
    const latest = result.twgRevision ? await getHandoffPlanById(result.id) : result;
    const ingestion = await ingestHandoffPlansToTeamworkGraph(latest ? [latest] : [], { siteBaseUrl: result.siteBaseUrl });
    if (ingestion.ingested) {
      result.twgIngested = true;
      result.twgEntityId = ingestion.entityIds[0];
    }
  } catch (err) {
    console.warn('Baton: Teamwork Graph plan ingestion skipped', err);
  }
  return result;
}
