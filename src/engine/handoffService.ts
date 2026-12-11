import { randomUUID } from 'node:crypto';
import {
  fetchConfluencePagesForUser,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from './confluenceClient';
import {
  findLatestActivePlanForIssue,
  getHandoffPlanById,
  listAcknowledgmentsForPlan,
  listHandoffHistory as listStoredHandoffHistory,
  saveHandoffPlan,
  saveTicketAcknowledgment,
} from './historyStore';
import {
  countOpenWipByAssignee,
  fetchIssuesByKeys,
  fetchOpenIssuesForUser,
  fetchSingleIssue,
  getCurrentUser,
  getSiteBaseUrl,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
  resolveAbsoluteSiteUrl,
} from './jiraClient';
import {
  buildContinuityBriefText,
  computeRiskScore,
  detectTribalKnowledgeGaps,
  hasTribalKnowledgeGap,
  rankReplacementCandidates,
} from './scoring';
import { mapWithConcurrency } from './queryUtils';
import { fetchTeamworkGraphContext, ingestHandoffPlansToTeamworkGraph } from './twgClient';
import {
  AcknowledgeHandoffResult,
  ActiveTicketHandoff,
  AnalyzedTicket,
  ConfluencePageSnapshot,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  HandoffAcknowledgment,
  HandoffPreview,
  JiraIssueSnapshot,
  JiraUser,
  ReclaimResult,
  RollbackResult,
  TwgCollaborationEdge,
  WelcomeBackDiff,
  WelcomeBackTicketDiff,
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

function isPlanParticipant(plan: ExecutedHandoffPlan, userAccountId: string): boolean {
  return (
    plan.outgoingAccountId === userAccountId ||
    plan.executedByAccountId === userAccountId ||
    plan.tickets.some((t) => t.newAssigneeAccountId === userAccountId)
  );
}

function canUserViewPlan(
  plan: ExecutedHandoffPlan,
  userAccountId: string,
  visibleProjectKeys: Set<string>
): boolean {
  if (isPlanParticipant(plan, userAccountId)) {
    return true;
  }
  if (plan.projectKey) {
    return visibleProjectKeys.has(plan.projectKey);
  }
  const ticketProjects = Array.from(
    new Set(
      plan.tickets
        .map((t) => t.issueKey.split('-')[0])
        .filter((k): k is string => Boolean(k))
    )
  );
  return ticketProjects.length > 0 && ticketProjects.every((pk) => visibleProjectKeys.has(pk));
}

/**
 * Redacts private handoff fields (manager notes, leave dates, and stored ticket summaries
 * that could bypass Jira Issue Security Levels) when a viewer is only authorized via
 * project visibility rather than being a direct participant in the handoff plan.
 */
function redactPlanForViewer(
  plan: ExecutedHandoffPlan,
  userAccountId: string
): ExecutedHandoffPlan {
  if (isPlanParticipant(plan, userAccountId)) {
    return plan;
  }
  return {
    ...plan,
    notes: undefined,
    leaveStartDate: undefined,
    returnDate: undefined,
    tickets: plan.tickets.map((t) => ({
      ...t,
      summary: '(Restricted — participant view only)',
    })),
  };
}

/**
 * Lists recent Handoff Plans visible to the current Jira user (filtering out private
 * project handoffs that the caller does not have permission to view).
 */
export async function listHandoffHistory(limit = 10): Promise<ExecutedHandoffPlan[]> {
  const capped = Math.max(1, Math.min(50, limit));
  const [currentUser, visibleProjects, storedPlans] = await Promise.all([
    getCurrentUser(),
    listJiraProjects().catch(() => []),
    listStoredHandoffHistory(Math.min(50, Math.max(capped * 2, 20))),
  ]);
  const visibleProjectKeys = new Set(visibleProjects.map((p) => p.key));
  return storedPlans
    .filter((plan) => canUserViewPlan(plan, currentUser.accountId, visibleProjectKeys))
    .slice(0, capped)
    .map((plan) => redactPlanForViewer(plan, currentUser.accountId));
}

export async function getStudioBootstrapData(scopedProjectKey?: string) {
  const [currentUser, projects, users, confluenceSpaces, storedHistory] = await Promise.all([
    getCurrentUser(),
    listJiraProjects(),
    listAssignableUsers(scopedProjectKey),
    listConfluenceSpaces(),
    listStoredHandoffHistory(20),
  ]);

  const visibleProjectKeys = new Set(projects.map((p) => p.key));
  const history = storedHistory
    .filter((plan) => canUserViewPlan(plan, currentUser.accountId, visibleProjectKeys))
    .slice(0, 10)
    .map((plan) => redactPlanForViewer(plan, currentUser.accountId));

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
    history,
  };
}

export async function analyzeUserHandoff(
  requestedAccountId: string,
  projectKey?: string
): Promise<HandoffPreview> {
  const currentUser = await getCurrentUser();
  const outgoingAccountId =
    !requestedAccountId || requestedAccountId === 'current'
      ? currentUser.accountId
      : requestedAccountId;

  const [issueSearch, teammates, wipByAccountId, confluenceResult, twgContext] = await Promise.all([
    fetchOpenIssuesForUser(outgoingAccountId, projectKey),
    listAssignableUsers(projectKey),
    countOpenWipByAssignee(projectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphContext(outgoingAccountId),
  ]);
  const { issues, truncated } = issueSearch;
  const twgEdges = twgContext.edges;

  const outgoingUser =
    teammates.find((u) => u.accountId === outgoingAccountId) ??
    (outgoingAccountId === currentUser.accountId
      ? currentUser
      : { accountId: outgoingAccountId, displayName: 'Selected User' });

  const otherTeammates = teammates.filter((t) => t.accountId !== outgoingAccountId);
  const singleUserMode = otherTeammates.length === 0;

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));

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
            teammates,
            twgEdges,
            wipByAccountId,
            outgoingAccountId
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
    projectKey,
    totalOpenTickets: analyzedTickets.length,
    criticalOrHighRiskCount,
    tribalKnowledgeGapCount: gaps.filter((g) => g.kind === 'undocumented_ticket').length,
    soloMaintainedDocCount: soloDocs.length,
    twgSignalCount: twgEdges.length + twgContext.connectedWorkItemCount,
    confluenceAvailable: confluenceResult.available,
    singleUserMode,
    truncated,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [currentUser] : otherTeammates,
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
  const includeRecommendations = options?.includeRecommendations ?? true;
  const issue = await fetchSingleIssue(issueKey);
  const outgoingAccountId = issue.assignee?.accountId ?? (await getCurrentUser()).accountId;
  const outgoingUser = issue.assignee ?? {
    accountId: outgoingAccountId,
    displayName: 'Unassigned',
  };

  let teammates: JiraUser[] = [];
  let wipByAccountId: Record<string, number> = {};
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
        fetchConfluencePagesForUser(outgoingAccountId),
        fetchTeamworkGraphContext(outgoingAccountId),
        findLatestActivePlanForIssue(issueKey).catch(() => undefined),
      ]);
    teammates = fetchedTeammates;
    wipByAccountId = fetchedWip;
    confluenceResult = fetchedConfluence;
    twgEdges = twgContext.edges;
    activePlan = foundPlan;
  } else {
    const [fetchedConfluence, foundPlan] = await Promise.all([
      issue.remoteConfluencePageIds.length > 0
        ? fetchConfluencePagesForUser(outgoingAccountId)
        : Promise.resolve({ available: true, pages: [] as ConfluencePageSnapshot[] }),
      findLatestActivePlanForIssue(issueKey).catch(() => undefined),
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
        outgoingAccountId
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
    const ticketEntry = activePlan.tickets.find((t) => t.issueKey === issueKey && t.reassigned);
    if (ticketEntry) {
      const ack = activePlan.acknowledgments?.[issueKey];
      activeHandoff = {
        planId: activePlan.id,
        outgoingAccountId: activePlan.outgoingAccountId,
        outgoingDisplayName: activePlan.outgoingDisplayName,
        incomingAccountId: ticketEntry.newAssigneeAccountId,
        incomingDisplayName: ticketEntry.newAssigneeDisplayName,
        handedOffAt: activePlan.executedAt,
        leaveStartDate: activePlan.leaveStartDate,
        returnDate: activePlan.returnDate,
        acknowledged: Boolean(ack),
        acknowledgment: ack,
      };
    }
  }

  return { analyzed, briefText, activeHandoff };
}

export async function executeSingleTicketHandoff(params: {
  issueKey: string;
  newAssigneeAccountId: string;
  newAssigneeDisplayName?: string;
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
}): Promise<ExecutedTicketResult> {
  const [{ analyzed }, currentUser] = await Promise.all([
    getTicketContinuityBrief(params.issueKey, { includeRecommendations: false }),
    getCurrentUser(),
  ]);
  const outgoingUser = analyzed.issue.assignee ?? currentUser;

  let newAssigneeDisplayName = params.newAssigneeDisplayName?.trim();
  if (!newAssigneeDisplayName) {
    if (params.newAssigneeAccountId === currentUser.accountId) {
      newAssigneeDisplayName = currentUser.displayName;
    } else {
      const teammates = await listAssignableUsers(analyzed.issue.projectKey).catch(() => []);
      newAssigneeDisplayName =
        teammates.find((u) => u.accountId === params.newAssigneeAccountId)?.displayName ??
        params.newAssigneeAccountId;
    }
  }

  const briefText = buildContinuityBriefText(
    analyzed,
    outgoingUser,
    newAssigneeDisplayName,
    params.handoffNotes,
    {
      leaveStartDate: params.leaveStartDate,
      returnDate: params.returnDate,
    }
  );

  let reassigned = false;
  let commentPosted = false;
  let error: string | undefined;

  try {
    await reassignJiraIssue(params.issueKey, params.newAssigneeAccountId);
    reassigned = true;
    await postJiraComment(params.issueKey, briefText);
    commentPosted = true;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return {
    issueKey: analyzed.issue.key,
    summary: analyzed.issue.summary,
    riskLevel: analyzed.riskLevel,
    riskScore: analyzed.riskScore,
    newAssigneeAccountId: params.newAssigneeAccountId,
    newAssigneeDisplayName,
    reassigned,
    commentPosted,
    error,
  };
}

/**
 * Non-destructive Confluence Handoff Dossier publisher (used by Rovo when the user
 * asks for a dossier without explicitly confirming Jira reassignments).
 */
export async function publishDraftHandoffDossier(params: {
  preview: HandoffPreview;
  spaceId: string;
  handoffNotes?: string;
}): Promise<{
  mode: 'draft';
  outgoingUser: string;
  totalOpenTickets: number;
  confluenceDossierUrl?: string;
  confluenceDossierTitle?: string;
  message: string;
}> {
  const { preview, spaceId, handoffNotes } = params;
  const draftTickets: ExecutedTicketResult[] = preview.tickets.map((t) => ({
    issueKey: t.issue.key,
    summary: t.issue.summary,
    riskLevel: t.riskLevel,
    riskScore: t.riskScore,
    newAssigneeAccountId: t.defaultReplacementAccountId ?? '',
    newAssigneeDisplayName:
      t.recommendedReplacements[0]?.displayName ?? 'Pending manager selection',
    reassigned: false,
    commentPosted: false,
    error: 'Draft only (not reassigned)',
  }));

  const [dossier, siteBaseUrl] = await Promise.all([
    publishConfluenceHandoffDossier({
      spaceId,
      preview,
      executedTickets: draftTickets,
      handoffNotes,
    }),
    getSiteBaseUrl(),
  ]);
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
 * Lightweight context builder for `executeBatchHandoff` when no `existingPreview` was passed:
 * fetches ONLY the selected issue keys (skipping team WIP counts, Teamwork Graph queries,
 * and replacement ranking) so large batch executions stay safely under Forge's 25s timeout.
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
    .map((s) => s.issueKey.trim());

  const [fetchedIssues, teammates, confluenceResult] = await Promise.all([
    fetchIssuesByKeys(requestedKeys, { includeRemoteLinks: true }),
    listAssignableUsers(input.projectKey),
    input.spaceId
      ? fetchConfluencePagesForUser(outgoingAccountId)
      : Promise.resolve({ available: false, pages: [] as ConfluencePageSnapshot[] }),
  ]);

  const openSelectedIssues = fetchedIssues.filter(
    (issue) =>
      issue.statusCategory.toLowerCase() !== 'done' &&
      (!issue.assignee?.accountId || issue.assignee.accountId === outgoingAccountId) &&
      (!input.projectKey || issue.projectKey === input.projectKey)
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
    projectKey: input.projectKey,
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
  input: ExecuteHandoffInput,
  existingPreview?: HandoffPreview
): Promise<ExecutedHandoffPlan> {
  const [executor, siteBaseUrl] = await Promise.all([getCurrentUser(), getSiteBaseUrl()]);
  const preview = existingPreview ?? (await buildLightweightExecutionPreview(input, executor));

  const ticketByKey = new Map(preview.tickets.map((t) => [t.issue.key, t]));
  const teammateById = new Map(preview.availableTeammates.map((u) => [u.accountId, u]));
  const validSelections = input.assignments.filter(
    (s) => Boolean(s.newAssigneeAccountId) && ticketByKey.has(s.issueKey)
  );
  if (validSelections.length === 0) {
    throw new Error(
      'No selected open tickets remain to hand off. Refresh the preview and try again.'
    );
  }

  const leaveStartDate = input.leaveStartDate?.trim() || undefined;
  const returnDate = input.returnDate?.trim() || undefined;

  // Bounded concurrency (4 in-flight) keeps large 30+ ticket handoffs well inside Forge's 25s timeout
  const executedTickets: ExecutedTicketResult[] = await mapWithConcurrency(
    validSelections,
    4,
    async (selection) => {
      const analyzed = ticketByKey.get(selection.issueKey)!;
      const targetName =
        selection.newAssigneeDisplayName ??
        teammateById.get(selection.newAssigneeAccountId)?.displayName ??
        selection.newAssigneeAccountId;

      const briefText = buildContinuityBriefText(
        analyzed,
        preview.outgoingUser,
        targetName,
        input.handoffNotes,
        { leaveStartDate, returnDate }
      );

      let reassigned = false;
      let commentPosted = false;
      let error: string | undefined;

      try {
        await reassignJiraIssue(selection.issueKey, selection.newAssigneeAccountId);
        reassigned = true;
        await postJiraComment(selection.issueKey, briefText);
        commentPosted = true;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      return {
        issueKey: analyzed.issue.key,
        summary: analyzed.issue.summary,
        riskLevel: analyzed.riskLevel,
        riskScore: analyzed.riskScore,
        newAssigneeAccountId: selection.newAssigneeAccountId,
        newAssigneeDisplayName: targetName,
        reassigned,
        commentPosted,
        error,
      };
    }
  );

  const reassignedCount = executedTickets.filter((t) => t.reassigned).length;
  const selectedAnalyzed = validSelections.map((s) => ticketByKey.get(s.issueKey)!);
  const selectedCriticalOrHigh = selectedAnalyzed.filter(
    (t) => t.riskLevel === 'Critical' || t.riskLevel === 'High'
  ).length;
  const selectedTribalGaps = selectedAnalyzed.filter((t) => t.hasTribalKnowledgeGap).length;

  const planId = `plan-${Date.now()}-${randomUUID().slice(0, 8)}`;

  // If zero tickets were reassigned, skip Confluence publishing, Teamwork Graph ingestion,
  // and KVS history saving so failed permission attempts don't pollute workspaces.
  if (reassignedCount === 0) {
    return {
      id: planId,
      executedAt: new Date().toISOString(),
      executedByAccountId: executor.accountId,
      outgoingAccountId: preview.outgoingUser.accountId,
      outgoingDisplayName: preview.outgoingUser.displayName,
      projectKey: input.projectKey,
      totalTickets: executedTickets.length,
      reassignedCount: 0,
      criticalOrHighRiskCount: selectedCriticalOrHigh,
      tribalKnowledgeGapCount: selectedTribalGaps,
      siteBaseUrl,
      twgIngested: false,
      twgEntityId: undefined,
      leaveStartDate,
      returnDate,
      notes: input.handoffNotes,
      tickets: executedTickets,
    };
  }

  let dossier: { id: string; title: string; url: string } | undefined;
  let confluenceDossierUrl: string | undefined;
  let confluenceDossierError: string | undefined;
  if (input.spaceId) {
    dossier = await publishConfluenceHandoffDossier({
      spaceId: input.spaceId,
      preview,
      executedTickets,
      handoffNotes: input.handoffNotes,
      leaveStartDate,
      returnDate,
    });
    if (dossier?.url) {
      confluenceDossierUrl = await resolveAbsoluteSiteUrl(dossier.url, siteBaseUrl);
    } else {
      confluenceDossierError =
        'Confluence Handoff Dossier could not be published — check Confluence space permissions.';
    }
  }

  const plan: ExecutedHandoffPlan = {
    id: planId,
    executedAt: new Date().toISOString(),
    executedByAccountId: executor.accountId,
    outgoingAccountId: preview.outgoingUser.accountId,
    outgoingDisplayName: preview.outgoingUser.displayName,
    projectKey: input.projectKey,
    totalTickets: executedTickets.length,
    reassignedCount,
    criticalOrHighRiskCount: selectedCriticalOrHigh,
    tribalKnowledgeGapCount: selectedTribalGaps,
    confluenceDossierUrl,
    confluenceDossierTitle: dossier?.title,
    confluenceDossierError,
    siteBaseUrl,
    twgIngested: false,
    twgEntityId: undefined,
    leaveStartDate,
    returnDate,
    notes: input.handoffNotes,
    tickets: executedTickets,
  };

  try {
    const ingestion = await ingestHandoffPlansToTeamworkGraph([plan], { siteBaseUrl });
    if (ingestion.ingested) {
      plan.twgIngested = true;
      plan.twgEntityId = ingestion.entityIds[0];
    }
  } catch (err) {
    console.warn('Baton: Teamwork Graph plan ingestion skipped', err);
  }

  await saveHandoffPlan(plan);
  return plan;
}

/**
 * Records incoming owner acknowledgment sign-off for a handed-off ticket on its active plan.
 * Verifies Jira issue access and participant authorization, and writes to a per-ticket KVS key
 * so concurrent acknowledgments never overwrite each other.
 */
export async function acknowledgeTicketHandoff(params: {
  issueKey: string;
  planId?: string;
}): Promise<AcknowledgeHandoffResult> {
  const issueKey = params.issueKey.trim();
  if (!issueKey) {
    throw new Error('issueKey is required to acknowledge a handoff.');
  }

  const [currentUser, plan, siteBaseUrl] = await Promise.all([
    getCurrentUser(),
    params.planId
      ? getHandoffPlanById(params.planId)
      : findLatestActivePlanForIssue(issueKey),
    getSiteBaseUrl(),
  ]);

  if (!plan) {
    throw new Error(`No active handoff plan found for issue ${issueKey}.`);
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be acknowledged.`);
  }
  const ticketEntry = plan.tickets.find((t) => t.issueKey === issueKey);
  if (!ticketEntry) {
    throw new Error(`Issue ${issueKey} is not part of handoff plan ${plan.id}.`);
  }

  // Enforce participant authorization + live Jira issue read access
  const isAuthorizedParticipant =
    currentUser.accountId === ticketEntry.newAssigneeAccountId ||
    currentUser.accountId === plan.executedByAccountId ||
    currentUser.accountId === plan.outgoingAccountId;
  if (!isAuthorizedParticipant) {
    throw new Error(
      `Only the assigned backup owner (${ticketEntry.newAssigneeDisplayName}) or handoff coordinator can acknowledge ${issueKey}.`
    );
  }
  await fetchSingleIssue(issueKey);

  const acknowledgment: HandoffAcknowledgment = {
    issueKey,
    acknowledgedByAccountId: currentUser.accountId,
    acknowledgedByDisplayName: currentUser.displayName,
    acknowledgedAt: new Date().toISOString(),
  };

  await saveTicketAcknowledgment(plan.id, acknowledgment);
  const acknowledgments = await listAcknowledgmentsForPlan(plan.id, {
    ...(plan.acknowledgments ?? {}),
    [issueKey]: acknowledgment,
  });

  const updatedPlan: ExecutedHandoffPlan = {
    ...plan,
    acknowledgments,
  };
  await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);

  const reassignedTickets = plan.tickets.filter((t) => t.reassigned);
  const trackedTickets = reassignedTickets.length > 0 ? reassignedTickets : plan.tickets;
  const trackedKeys = new Set(trackedTickets.map((t) => t.issueKey));
  const acknowledgedCount = Object.keys(acknowledgments).filter((k) => trackedKeys.has(k)).length;

  return {
    planId: plan.id,
    issueKey,
    acknowledgment,
    acknowledgedCount,
    totalHandedOffCount: trackedTickets.length,
  };
}

/**
 * Safely reverts all reassigned Jira issues in a handoff plan back to the outgoing owner
 * and records rollback metadata on the plan in Forge KVS.
 */
export async function rollbackHandoffPlan(planId: string): Promise<RollbackResult> {
  const [plan, currentUser, siteBaseUrl] = await Promise.all([
    getHandoffPlanById(planId),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (!plan) {
    throw new Error(`Handoff plan ${planId} not found.`);
  }
  const canRollback =
    currentUser.accountId === plan.executedByAccountId ||
    currentUser.accountId === plan.outgoingAccountId;
  if (!canRollback) {
    throw new Error(
      `Only the handoff coordinator or outgoing owner can roll back handoff plan ${plan.id}.`
    );
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${planId} was already rolled back.`);
  }

  const targetTickets = plan.tickets.filter((t) => t.reassigned);
  if (targetTickets.length === 0) {
    throw new Error(`Handoff plan ${planId} has no reassigned tickets to roll back.`);
  }
  const revertedKeys: string[] = [];
  const failedKeys: Array<{ issueKey: string; error: string }> = [];

  await mapWithConcurrency(targetTickets, 4, async (ticket) => {
    try {
      await reassignJiraIssue(ticket.issueKey, plan.outgoingAccountId);
      revertedKeys.push(ticket.issueKey);
      try {
        await postJiraComment(
          ticket.issueKey,
          `[Baton Handoff Rolled Back]\nReverted assignee back to ${plan.outgoingDisplayName} by ${currentUser.displayName} (Handoff Plan ${plan.id}).`
        );
      } catch {
        // Non-fatal if rollback comment fails after assignee was successfully reverted
      }
    } catch (err) {
      failedKeys.push({
        issueKey: ticket.issueKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const rolledBackAt = new Date().toISOString();
  const partial = failedKeys.length > 0;

  if (!partial) {
    const updatedPlan: ExecutedHandoffPlan = {
      ...plan,
      rolledBackAt,
      rolledBackByAccountId: currentUser.accountId,
      rolledBackByDisplayName: currentUser.displayName,
    };
    await saveHandoffPlan(updatedPlan);
    await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);
  }

  return {
    planId: plan.id,
    revertedKeys,
    failedKeys,
    rolledBackAt,
    rolledBackByDisplayName: currentUser.displayName,
    partial,
  };
}

export async function getWelcomeBackDiff(planId?: string): Promise<WelcomeBackDiff> {
  let plan: ExecutedHandoffPlan | undefined;
  if (planId) {
    plan = await getHandoffPlanById(planId);
  } else {
    const [currentUser, visiblePlans] = await Promise.all([
      getCurrentUser(),
      listHandoffHistory(20),
    ]);
    plan =
      visiblePlans.find((p) => p.outgoingAccountId === currentUser.accountId) ??
      visiblePlans[0];
  }

  if (!plan) {
    throw new Error('No executed handoff plan found to generate a Welcome Back diff.');
  }

  if (planId) {
    const [currentUser, visibleProjects] = await Promise.all([
      getCurrentUser(),
      listJiraProjects().catch(() => []),
    ]);
    const visibleProjectKeys = new Set(visibleProjects.map((p) => p.key));
    if (!canUserViewPlan(plan, currentUser.accountId, visibleProjectKeys)) {
      throw new Error(`You do not have permission to view handoff plan ${plan.id}.`);
    }
  }

  const executedMs = new Date(plan.executedAt).getTime();
  const handedOffTickets = plan.tickets.filter((t) => t.reassigned);

  // Batch-fetch all handed-off tickets in 1 JQL request (skipping unused `/remotelink` calls)
  const liveByKey = new Map<string, JiraIssueSnapshot>();
  if (handedOffTickets.length > 0) {
    try {
      const liveIssues = await fetchIssuesByKeys(
        handedOffTickets.map((t) => t.issueKey),
        {
          includeRemoteLinks: false,
          fields: ['summary', 'status', 'assignee', 'comment'],
        }
      );
      for (const issue of liveIssues) {
        liveByKey.set(issue.key, issue);
      }
    } catch {
      // Fall through to graceful per-ticket fallback below
    }
  }

  const tickets: WelcomeBackTicketDiff[] = handedOffTickets.map((t) => {
    const live = liveByKey.get(t.issueKey);
    if (!live) {
      return {
        issueKey: t.issueKey,
        summary: '(Restricted or unavailable issue)',
        currentStatus: 'Unknown',
        isDone: false,
        currentAssigneeName: 'Restricted',
        newCommentsCount: 0,
      };
    }

    const newComments = live.comments.filter((c) => {
      const ts = new Date(c.created).getTime();
      return !Number.isNaN(ts) && ts > executedMs;
    });
    const isDone = live.statusCategory.toLowerCase() === 'done';
    return {
      issueKey: live.key,
      summary: live.summary,
      currentStatus: live.status,
      isDone,
      currentAssigneeName: live.assignee?.displayName ?? 'Unassigned',
      newCommentsCount: newComments.length,
      latestCommentExcerpt:
        newComments.length > 0 ? newComments[newComments.length - 1].excerpt : undefined,
    };
  });

  const resolvedCount = tickets.filter((t) => t.isDone).length;
  const stillOpenCount = tickets.length - resolvedCount;
  const totalNewComments = tickets.reduce((sum, t) => sum + t.newCommentsCount, 0);

  return {
    planId: plan.id,
    outgoingDisplayName: plan.outgoingDisplayName,
    executedAt: plan.executedAt,
    resolvedCount,
    stillOpenCount,
    totalNewComments,
    tickets,
  };
}

export async function reclaimHandoffTickets(params: {
  planId: string;
  issueKeys?: string[];
}): Promise<ReclaimResult> {
  const [plan, currentUser, siteBaseUrl] = await Promise.all([
    getHandoffPlanById(params.planId),
    getCurrentUser(),
    getSiteBaseUrl(),
  ]);
  if (!plan) {
    throw new Error(`Handoff plan ${params.planId} not found.`);
  }
  const canReclaim =
    currentUser.accountId === plan.outgoingAccountId ||
    currentUser.accountId === plan.executedByAccountId;
  if (!canReclaim) {
    throw new Error(
      `Only the outgoing owner (${plan.outgoingDisplayName}) or handoff coordinator can reclaim tickets for plan ${plan.id}.`
    );
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be reclaimed.`);
  }

  const handedOffKeys = plan.tickets.filter((t) => t.reassigned).map((t) => t.issueKey);
  const alreadyReclaimed = new Set(plan.reclaimedIssueKeys ?? []);
  const liveByKey = new Map<string, JiraIssueSnapshot>();

  if (handedOffKeys.length > 0) {
    const liveIssues = await fetchIssuesByKeys(handedOffKeys, {
      includeRemoteLinks: false,
      fields: ['status'],
    });
    for (const issue of liveIssues) {
      liveByKey.set(issue.key, issue);
    }
  }

  // Only reclaim live, non-Done tickets that have not already been reclaimed;
  // deleted or unavailable tickets are skipped so they cannot trap the plan forever.
  const openKeys = handedOffKeys.filter((key) => {
    if (alreadyReclaimed.has(key)) return false;
    const live = liveByKey.get(key);
    if (!live) return false;
    return live.statusCategory.toLowerCase() !== 'done';
  });

  const targetKeys =
    params.issueKeys && params.issueKeys.length > 0
      ? params.issueKeys.filter((k) => openKeys.includes(k))
      : openKeys;

  const reclaimedKeys: string[] = [];
  const failedKeys: string[] = [];

  await mapWithConcurrency(targetKeys, 4, async (key) => {
    try {
      await reassignJiraIssue(key, plan.outgoingAccountId);
      reclaimedKeys.push(key);
      try {
        await postJiraComment(
          key,
          `[Baton Welcome Back]\nReclaimed by ${plan.outgoingDisplayName} after returning from leave/transition (Handoff Plan ${plan.id}).`
        );
      } catch {
        // Non-fatal if welcome-back comment fails after assignee was already reclaimed
      }
    } catch {
      failedKeys.push(key);
    }
  });

  const reclaimedAt = new Date().toISOString();
  const mergedReclaimedSet = new Set([...(plan.reclaimedIssueKeys ?? []), ...reclaimedKeys]);
  const allOpenReclaimed =
    failedKeys.length === 0 && openKeys.every((k) => mergedReclaimedSet.has(k));

  if (reclaimedKeys.length > 0 || (openKeys.length === 0 && !plan.reclaimedAt)) {
    const updatedPlan: ExecutedHandoffPlan = {
      ...plan,
      reclaimedIssueKeys: Array.from(mergedReclaimedSet),
      reclaimedAt: allOpenReclaimed ? reclaimedAt : plan.reclaimedAt,
    };
    await saveHandoffPlan(updatedPlan);
    await ingestHandoffPlansToTeamworkGraph([updatedPlan], { siteBaseUrl }).catch(() => undefined);
  }

  return {
    planId: plan.id,
    reclaimedKeys,
    failedKeys,
    reclaimedAt,
  };
}

