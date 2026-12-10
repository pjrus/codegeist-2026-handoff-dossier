import {
  createConfluenceRunbookStub,
  fetchConfluencePageDetailsById,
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
  createBackupDocReviewJiraTask,
  createContinuityGapJiraTask,
  fetchIssuesByKeys,
  fetchOpenIssuesForProject,
  fetchOpenIssuesForUser,
  fetchSingleIssue,
  findOpenContinuityGapTask,
  getCurrentUser,
  getSiteBaseUrl,
  linkConfluencePageToJiraIssue,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
  resolveAbsoluteSiteUrl,
} from './jiraClient';
import {
  buildContinuityBriefText,
  computeRiskScore,
  computeTeamResilienceScore,
  computeWalkAwayRiskScore,
  detectTribalKnowledgeGaps,
  hasTribalKnowledgeGap,
  isSoloMaintainedBy,
  rankReplacementCandidates,
  rankTeamMemberBackup,
} from './scoring';
import { mapWithConcurrency } from './queryUtils';
import { fetchTeamworkGraphContext, ingestHandoffPlansToTeamworkGraph } from './twgClient';
import {
  AcknowledgeHandoffResult,
  ActiveTicketHandoff,
  AnalyzedTicket,
  BulkDraftRunbooksResult,
  BusFactorMemberRow,
  ConfluencePageContinuity,
  ConfluencePageSnapshot,
  CreateContinuityGapTaskInput,
  CreateContinuityGapTaskResult,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  GapRemediationResult,
  HandoffAcknowledgment,
  HandoffPreview,
  JiraIssueSnapshot,
  JiraUser,
  ReclaimResult,
  RollbackResult,
  TeamBusFactorReport,
  WelcomeBackDiff,
  WelcomeBackTicketDiff,
} from './types';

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

function canUserViewPlan(
  plan: ExecutedHandoffPlan,
  userAccountId: string,
  visibleProjectKeys: Set<string>
): boolean {
  if (
    plan.outgoingAccountId === userAccountId ||
    plan.executedByAccountId === userAccountId ||
    plan.tickets.some((t) => t.newAssigneeAccountId === userAccountId)
  ) {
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
    .slice(0, capped);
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
    .slice(0, 10);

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
      const effectiveLinkedCount = issue.docsChecked === false ? 1 : linkedPages.length;
      const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, effectiveLinkedCount);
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

export async function getTicketContinuityBrief(issueKey: string): Promise<{
  analyzed: AnalyzedTicket;
  briefText: string;
  activeHandoff?: ActiveTicketHandoff;
}> {
  const issue = await fetchSingleIssue(issueKey);
  const outgoingAccountId = issue.assignee?.accountId ?? (await getCurrentUser()).accountId;
  const outgoingUser = issue.assignee ?? {
    accountId: outgoingAccountId,
    displayName: 'Unassigned',
  };

  const [teammates, wipByAccountId, confluenceResult, twgContext, activePlan] = await Promise.all([
    listAssignableUsers(issue.projectKey),
    countOpenWipByAssignee(issue.projectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphContext(outgoingAccountId),
    findLatestActivePlanForIssue(issueKey).catch(() => undefined),
  ]);
  const twgEdges = twgContext.edges;

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const linkedPages = resolveLinkedConfluencePages(issue, pageById);

  const effectiveLinkedCount = issue.docsChecked === false ? 1 : linkedPages.length;
  const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, effectiveLinkedCount);
  const hasGap = hasTribalKnowledgeGap(issue, linkedPages.length);

  const recommendedReplacements = rankReplacementCandidates(
    issue,
    linkedPages,
    [issue],
    teammates,
    twgEdges,
    wipByAccountId,
    outgoingAccountId
  );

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
  const { analyzed } = await getTicketContinuityBrief(params.issueKey);
  const currentUser = await getCurrentUser();
  const outgoingUser = analyzed.issue.assignee ?? currentUser;
  const candidate = analyzed.recommendedReplacements.find(
    (c) => c.accountId === params.newAssigneeAccountId
  );

  let newAssigneeDisplayName =
    params.newAssigneeDisplayName?.trim() || candidate?.displayName;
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
    const effectiveLinkedCount = issue.docsChecked === false ? 1 : linkedPages.length;
    const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, effectiveLinkedCount);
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

  const selectedAnalyzed = validSelections.map((s) => ticketByKey.get(s.issueKey)!);
  const selectedCriticalOrHigh = selectedAnalyzed.filter(
    (t) => t.riskLevel === 'Critical' || t.riskLevel === 'High'
  ).length;
  const selectedTribalGaps = selectedAnalyzed.filter((t) => t.hasTribalKnowledgeGap).length;

  const randomSuffix = Math.random().toString(36).slice(2, 6);
  const planId = `plan-${Date.now()}-${randomSuffix}`;
  const plan: ExecutedHandoffPlan = {
    id: planId,
    executedAt: new Date().toISOString(),
    executedByAccountId: executor.accountId,
    outgoingAccountId: preview.outgoingUser.accountId,
    outgoingDisplayName: preview.outgoingUser.displayName,
    projectKey: input.projectKey,
    totalTickets: executedTickets.length,
    reassignedCount: executedTickets.filter((t) => t.reassigned).length,
    criticalOrHighRiskCount: selectedCriticalOrHigh,
    tribalKnowledgeGapCount: selectedTribalGaps,
    confluenceDossierUrl,
    confluenceDossierTitle: dossier?.title,
    confluenceDossierError,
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
  const plan = planId
    ? await getHandoffPlanById(planId)
    : (await listHandoffHistory(1))[0];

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
        summary: t.summary,
        currentStatus: 'Unknown',
        isDone: false,
        currentAssigneeName: t.newAssigneeDisplayName,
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
  const [plan, siteBaseUrl] = await Promise.all([
    getHandoffPlanById(params.planId),
    getSiteBaseUrl(),
  ]);
  if (!plan) {
    throw new Error(`Handoff plan ${params.planId} not found.`);
  }
  if (plan.rolledBackAt) {
    throw new Error(`Handoff plan ${plan.id} was rolled back and cannot be reclaimed.`);
  }

  const diff = await getWelcomeBackDiff(plan.id);
  const openKeys = diff.tickets.filter((t) => !t.isDone).map((t) => t.issueKey);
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
  if (reclaimedKeys.length > 0 && failedKeys.length === 0) {
    const mergedReclaimedSet = new Set([...(plan.reclaimedIssueKeys ?? []), ...reclaimedKeys]);
    const allOpenReclaimed = openKeys.every((k) => mergedReclaimedSet.has(k));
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

/**
 * Proactive Bus Factor Radar: scans open Jira issues across a project (or site),
 * inspects solo-maintained Confluence pages for active owners (capped for speed),
 * and computes deterministic Walk-Away Risk Scores per teammate + Unassigned bucket.
 */
export async function analyzeTeamBusFactor(projectKey?: string): Promise<TeamBusFactorReport> {
  const [currentUser, teammates, projectIssues] = await Promise.all([
    getCurrentUser(),
    listAssignableUsers(projectKey),
    fetchOpenIssuesForProject(projectKey, 80),
  ]);

  const userMap = new Map<string, JiraUser>();
  userMap.set(currentUser.accountId, currentUser);
  for (const t of teammates) {
    if (t.accountId) userMap.set(t.accountId, t);
  }
  for (const issue of projectIssues) {
    if (issue.assignee?.accountId && !userMap.has(issue.assignee.accountId)) {
      userMap.set(issue.assignee.accountId, issue.assignee);
    }
  }

  // Group open issues by assignee (and track Unassigned separately)
  const issuesByUser = new Map<string, JiraIssueSnapshot[]>();
  const unassignedIssues: JiraIssueSnapshot[] = [];
  const wipByAccountId: Record<string, number> = {};

  for (const issue of projectIssues) {
    const assigneeId = issue.assignee?.accountId;
    if (!assigneeId) {
      unassignedIssues.push(issue);
      continue;
    }
    wipByAccountId[assigneeId] = (wipByAccountId[assigneeId] ?? 0) + 1;
    const list = issuesByUser.get(assigneeId) ?? [];
    list.push(issue);
    issuesByUser.set(assigneeId, list);
  }

  // Scan top 12 assignable users (prioritizing those with open tickets first)
  const sortedUsers = Array.from(userMap.values())
    .sort((a, b) => (issuesByUser.get(b.accountId)?.length ?? 0) - (issuesByUser.get(a.accountId)?.length ?? 0))
    .slice(0, 12);

  const allTeammatesList = Array.from(userMap.values());
  const totalProjectTickets = projectIssues.length;

  // Fetch Confluence solo-doc counts for all scanned users (up to 12) with bounded concurrency
  const confluenceUserIds = Array.from(new Set(sortedUsers.map((u) => u.accountId)));
  const confluenceResults = new Map<string, { soloDocTitles: string[] }>();

  await mapWithConcurrency(confluenceUserIds, 4, async (accountId) => {
    try {
      const res = await fetchConfluencePagesForUser(accountId);
      const soloDocs = res.pages.filter((page) => isSoloMaintainedBy(page, accountId));
      confluenceResults.set(accountId, {
        soloDocTitles: soloDocs.map((d) => d.title),
      });
    } catch {
      confluenceResults.set(accountId, { soloDocTitles: [] });
    }
  });

  const members: BusFactorMemberRow[] = sortedUsers.map((user) => {
    const ownedIssues = issuesByUser.get(user.accountId) ?? [];
    let criticalOrHighCount = 0;
    let blockedOrBlockingCount = 0;
    const undocumentedTicketKeys: string[] = [];

    for (const issue of ownedIssues) {
      const linkedCount =
        issue.docsChecked === false ? 1 : issue.remoteConfluencePageIds.length;
      const { riskLevel } = computeRiskScore(issue, linkedCount);
      if (riskLevel === 'Critical' || riskLevel === 'High') {
        criticalOrHighCount += 1;
      }
      if (issue.links.some((l) => l.isBlocker)) {
        blockedOrBlockingCount += 1;
      }
      if (hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)) {
        undocumentedTicketKeys.push(issue.key);
      }
    }

    const soloDocTitles = confluenceResults.get(user.accountId)?.soloDocTitles ?? [];

    // Estimate top backup across ALL of the teammate's owned issues + WIP balance
    const topBackup = rankTeamMemberBackup(
      ownedIssues,
      allTeammatesList,
      wipByAccountId,
      user.accountId
    );

    const hasStrongBackup = Boolean(topBackup && topBackup.score >= 8);
    const shareOfProjectTickets =
      totalProjectTickets > 0 ? ownedIssues.length / totalProjectTickets : 0;

    const { walkAwayRiskScore, status, riskDrivers, riskBreakdown } = computeWalkAwayRiskScore({
      openTicketCount: ownedIssues.length,
      criticalOrHighCount,
      blockedOrBlockingCount,
      undocumentedTicketCount: undocumentedTicketKeys.length,
      soloMaintainedDocCount: soloDocTitles.length,
      hasStrongBackup,
      shareOfProjectTickets,
      totalProjectTickets,
    });

    return {
      accountId: user.accountId,
      displayName: user.displayName,
      walkAwayRiskScore,
      status,
      openTicketCount: ownedIssues.length,
      criticalOrHighCount,
      blockedOrBlockingCount,
      undocumentedTicketCount: undocumentedTicketKeys.length,
      soloMaintainedDocCount: soloDocTitles.length,
      undocumentedTicketKeys,
      soloDocTitles,
      topBackup,
      riskDrivers,
      riskBreakdown,
    };
  });

  // Add an Unassigned high-risk bucket if any unassigned issues exist
  let unassignedHighRiskCount = 0;
  if (unassignedIssues.length > 0) {
    let blockedCount = 0;
    const undocKeys: string[] = [];
    for (const issue of unassignedIssues) {
      const linkedCount =
        issue.docsChecked === false ? 1 : issue.remoteConfluencePageIds.length;
      const { riskLevel } = computeRiskScore(issue, linkedCount);
      if (riskLevel === 'Critical' || riskLevel === 'High') {
        unassignedHighRiskCount += 1;
      }
      if (issue.links.some((l) => l.isBlocker)) blockedCount += 1;
      if (hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)) {
        undocKeys.push(issue.key);
      }
    }
    const { walkAwayRiskScore, status, riskDrivers, riskBreakdown } = computeWalkAwayRiskScore({
      openTicketCount: unassignedIssues.length,
      criticalOrHighCount: unassignedHighRiskCount,
      blockedOrBlockingCount: blockedCount,
      undocumentedTicketCount: undocKeys.length,
      soloMaintainedDocCount: 0,
      hasStrongBackup: false,
      shareOfProjectTickets:
        totalProjectTickets > 0 ? unassignedIssues.length / totalProjectTickets : 0,
      totalProjectTickets,
    });
    members.push({
      accountId: 'unassigned',
      displayName: 'Unassigned Queue',
      isUnassigned: true,
      walkAwayRiskScore,
      status,
      openTicketCount: unassignedIssues.length,
      criticalOrHighCount: unassignedHighRiskCount,
      blockedOrBlockingCount: blockedCount,
      undocumentedTicketCount: undocKeys.length,
      soloMaintainedDocCount: 0,
      undocumentedTicketKeys: undocKeys,
      soloDocTitles: [],
      riskDrivers: ['No owner assigned', ...riskDrivers],
      riskBreakdown: [{ label: 'Unassigned tickets with no owner', points: 0 }, ...riskBreakdown],
    });
  }

  members.sort((a, b) => b.walkAwayRiskScore - a.walkAwayRiskScore);

  const nonUnassignedMembers = members.filter((m) => !m.isUnassigned);
  const activeMembersWithLoad = nonUnassignedMembers.filter(
    (m) => m.openTicketCount > 0 || m.soloMaintainedDocCount > 0
  );
  const singleUserConcentration =
    nonUnassignedMembers.length <= 1 && (activeMembersWithLoad.length > 0 || totalProjectTickets > 0);

  const teamResilienceScore = computeTeamResilienceScore(
    members.filter((m) => m.openTicketCount > 0 || m.soloMaintainedDocCount > 0).map((m) => m.walkAwayRiskScore)
  );

  return {
    generatedAt: new Date().toISOString(),
    projectKey,
    teamResilienceScore,
    scannedMemberCount: nonUnassignedMembers.length,
    criticalSpofCount: members.filter((m) => m.status === 'Critical SPOF').length,
    totalUndocumentedTickets: members.reduce((sum, m) => sum + m.undocumentedTicketCount, 0),
    totalSoloDocs: members.reduce((sum, m) => sum + m.soloMaintainedDocCount, 0),
    unassignedHighRiskCount,
    singleUserConcentration,
    members,
  };
}

/**
 * Preview-then-Create consolidated Jira Task to mitigate a teammate's Bus Factor / Tribal Knowledge gaps,
 * with automatic duplicate prevention via `baton-continuity-gap` + owner label check.
 */
export async function createContinuityGapMitigationTask(
  input: CreateContinuityGapTaskInput
): Promise<CreateContinuityGapTaskResult> {
  const existing = await findOpenContinuityGapTask(input.projectKey, input.targetAccountId);
  if (existing) {
    return {
      created: false,
      duplicateFound: true,
      issueKey: existing.key,
      summary: existing.summary,
      message: `An open continuity mitigation task already exists (${existing.key}) for ${input.targetDisplayName}.`,
    };
  }

  const descriptionLines: string[] = [
    `Proactive Bus Factor mitigation task created by Baton — Work Handoff & Continuity.`,
    `At-risk owner: ${input.targetDisplayName}`,
    '',
  ];

  if (input.undocumentedTicketKeys.length > 0) {
    descriptionLines.push(
      `Undocumented Active/High-Risk Jira Tickets (${input.undocumentedTicketKeys.length}):`
    );
    for (const key of input.undocumentedTicketKeys) {
      descriptionLines.push(`- [ ] Link Confluence spec/runbook for ${key}`);
    }
    descriptionLines.push('');
  }

  if (input.soloDocTitles.length > 0) {
    descriptionLines.push(
      `Solo-Maintained Confluence Pages (${input.soloDocTitles.length}):`
    );
    for (const title of input.soloDocTitles) {
      descriptionLines.push(`- [ ] Assign backup co-editor for "${title}"`);
    }
    descriptionLines.push('');
  }

  if (input.notes && input.notes.trim().length > 0) {
    descriptionLines.push(`Manager Notes: ${input.notes.trim()}`);
  }

  const created = await createContinuityGapJiraTask({
    projectKey: input.projectKey,
    targetAccountId: input.targetAccountId,
    assigneeAccountId: input.assigneeAccountId,
    summary: input.summary,
    descriptionLines,
  });

  return {
    created: true,
    duplicateFound: false,
    issueKey: created.key,
    summary: input.summary,
    message: `Created ${created.key} to close continuity gaps for ${input.targetDisplayName}.`,
  };
}

/**
 * Drafts a structured Confluence Runbook stub pre-populated with a Jira issue's context,
 * blockers, and recent comments, then attaches it back to the Jira issue via Remote Link.
 */
export async function draftAndLinkRunbookForTicket(params: {
  issueKey: string;
  spaceId: string;
  siteBaseUrl?: string;
}): Promise<GapRemediationResult> {
  const issue = await fetchSingleIssue(params.issueKey);
  const blockers = issue.links
    .filter((l) => l.isBlocker)
    .map((l) => `${l.type} ${l.linkedIssueKey}: ${l.linkedIssueSummary}`);

  const page = await createConfluenceRunbookStub({
    spaceId: params.spaceId,
    issueKey: issue.key,
    summary: issue.summary,
    priority: issue.priority,
    status: issue.status,
    dueDate: issue.dueDate,
    ownerName: issue.assignee?.displayName ?? 'Unassigned',
    blockers,
    comments: issue.comments.map((c) => ({
      author: c.authorDisplayName,
      excerpt: c.excerpt,
    })),
  });

  const absolutePageUrl = await resolveAbsoluteSiteUrl(
    page.url || `/wiki/pages/${page.id}`,
    params.siteBaseUrl
  );

  await linkConfluencePageToJiraIssue({
    issueKey: issue.key,
    pageId: page.id,
    pageTitle: page.title,
    pageUrl: absolutePageUrl,
    siteBaseUrl: params.siteBaseUrl,
  });

  try {
    await postJiraComment(
      issue.key,
      `[Baton Knowledge Gap Closed]\nAuto-drafted and linked Confluence runbook: ${page.title}\n${absolutePageUrl}`
    );
  } catch {
    // Non-fatal if comment fails
  }

  return {
    success: true,
    action: 'draft_runbook',
    targetId: issue.key,
    pageId: page.id,
    pageTitle: page.title,
    pageUrl: absolutePageUrl,
    message: `Drafted & linked Confluence runbook for ${issue.key}.`,
  };
}

export async function bulkDraftAndLinkRunbooks(params: {
  issueKeys: string[];
  spaceId: string;
}): Promise<BulkDraftRunbooksResult> {
  const MAX_BULK_RUNBOOKS = 10;
  const batchKeys = params.issueKeys.slice(0, MAX_BULK_RUNBOOKS);
  const skippedCount = Math.max(0, params.issueKeys.length - batchKeys.length);
  const succeeded: Array<{ issueKey: string; pageTitle: string; pageUrl: string }> = [];
  const failed: Array<{ issueKey: string; error: string }> = [];
  const siteBaseUrl = await getSiteBaseUrl();

  await mapWithConcurrency(batchKeys, 4, async (issueKey) => {
    try {
      const res = await draftAndLinkRunbookForTicket({
        issueKey,
        spaceId: params.spaceId,
        siteBaseUrl,
      });
      succeeded.push({
        issueKey,
        pageTitle: res.pageTitle ?? issueKey,
        pageUrl: res.pageUrl ?? '',
      });
    } catch (err) {
      failed.push({
        issueKey,
        error: err instanceof Error ? err.message : 'Draft failed',
      });
    }
  });

  const parts: string[] = [
    `Drafted & linked ${succeeded.length} Confluence runbook${succeeded.length === 1 ? '' : 's'}`,
  ];
  if (failed.length > 0) parts.push(`${failed.length} failed`);
  if (skippedCount > 0) {
    parts.push(`${skippedCount} remaining (max ${MAX_BULK_RUNBOOKS} per batch — run again to finish)`);
  }

  return {
    succeeded,
    failed,
    message: `${parts.join(' · ')}.`,
  };
}

export async function linkExistingDocToTicket(params: {
  issueKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
}): Promise<GapRemediationResult> {
  await linkConfluencePageToJiraIssue(params);
  return {
    success: true,
    action: 'link_existing',
    targetId: params.issueKey,
    pageId: params.pageId,
    pageTitle: params.pageTitle,
    pageUrl: params.pageUrl,
    message: `Linked "${params.pageTitle}" to ${params.issueKey}.`,
  };
}

export async function nudgeOwnerForTicketDoc(params: {
  issueKey: string;
  outgoingDisplayName: string;
}): Promise<GapRemediationResult> {
  await postJiraComment(
    params.issueKey,
    `[Baton Documentation Request]\nHi ${params.outgoingDisplayName} — this high-priority commitment currently has no linked Confluence specification or runbook. Please link an existing doc or capture critical context before handoff so your backup owner can ship with confidence.`
  );
  return {
    success: true,
    action: 'nudge_owner',
    targetId: params.issueKey,
    message: `Posted a documentation nudge comment on ${params.issueKey}.`,
  };
}

export async function assignBackupDocReview(params: {
  projectKey: string;
  pageId: string;
  pageTitle: string;
  pageUrl: string;
  assigneeAccountId: string;
  outgoingDisplayName: string;
  notes?: string;
}): Promise<GapRemediationResult> {
  const created = await createBackupDocReviewJiraTask(params);
  return {
    success: true,
    action: 'backup_review',
    targetId: params.pageId,
    createdIssueKey: created.key,
    pageId: params.pageId,
    pageTitle: params.pageTitle,
    pageUrl: params.pageUrl,
    message: `Created backup review task ${created.key} for "${params.pageTitle}".`,
  };
}

/**
 * Computes live continuity metadata for the Confluence Page Byline popover:
 * Bus Factor (unique contributor count), staleness (> 60 days), and assignable
 * Jira projects/users for 1-click Backup Doc Reviewer task creation.
 */
export async function getConfluencePageContinuity(
  pageId: string
): Promise<ConfluencePageContinuity> {
  const [page, projects, users] = await Promise.all([
    fetchConfluencePageDetailsById(pageId),
    listJiraProjects().catch(() => []),
    listAssignableUsers().catch(() => []),
  ]);

  if (!page) {
    throw new Error(`Unable to inspect Confluence page ${pageId}.`);
  }

  const lastMs = page.lastUpdated ? new Date(page.lastUpdated).getTime() : NaN;
  const daysSinceUpdated = Number.isNaN(lastMs)
    ? 0
    : Math.max(0, Math.floor((Date.now() - lastMs) / (1000 * 60 * 60 * 24)));
  const busFactor = Math.max(1, page.contributors.length);

  return {
    pageId: page.pageId,
    title: page.title,
    spaceKey: page.spaceKey,
    url: page.url,
    lastUpdated: page.lastUpdated,
    daysSinceUpdated,
    isStale: daysSinceUpdated >= 60,
    busFactor,
    isSoloMaintained: busFactor <= 1,
    contributors: page.contributors,
    projects,
    users,
  };
}
