import { randomUUID } from 'node:crypto';
import {
  fetchConfluencePagesForUser,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from './confluenceClient';
import {
  clearActiveIssuePointer,
  findLatestActivePlanForIssue,
  markPlanTwgIngested,
  queryHandoffPlans,
  saveHandoffPlan,
} from './historyStore';
import {
  isPlanParticipant,
  listVisibleHandoffHistory,
} from './handoffLifecycleService';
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

export async function getStudioBootstrapData(scopedProjectKey?: string) {
  const [currentUser, projects, users, confluenceSpaces, firstHistoryPage] =
    await Promise.all([
      getCurrentUser(),
      listJiraProjects(),
      scopedProjectKey ? listAssignableUsers(scopedProjectKey) : listAssignableUsers(),
      listConfluenceSpaces(),
      queryHandoffPlans({ limit: 50 }),
    ]);

  const visibleProjectKeys = new Set(projects.map((p) => p.key));
  const history = await listVisibleHandoffHistory(
    10,
    currentUser.accountId,
    visibleProjectKeys,
    firstHistoryPage
  );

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

  const normalizedProjectKey = normalizeProjectKey(projectKey);
  const [issueSearch, teammates, wipByAccountId, confluenceResult, twgContext] = await Promise.all([
    fetchOpenIssuesForUser(outgoingAccountId, normalizedProjectKey),
    listAssignableUsers(normalizedProjectKey),
    countOpenWipByAssignee(normalizedProjectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphContext(outgoingAccountId),
  ]);
  const { issues, truncated } = issueSearch;
  const twgEdges = twgContext.edges;

  const outgoingUser =
    teammates.find((u) => u.accountId === outgoingAccountId) ??
    issues.find((i) => i.assignee?.accountId === outgoingAccountId)?.assignee ??
    (outgoingAccountId === currentUser.accountId
      ? currentUser
      : { accountId: outgoingAccountId, displayName: 'Selected User' });

  const otherTeammates = teammates.filter((t) => t.accountId !== outgoingAccountId);
  const singleUserMode = otherTeammates.length === 0;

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
            teammates,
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
    confluenceAvailable: confluenceResult.available,
    singleUserMode,
    truncated,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [currentUser] : otherTeammates,
    wipByAccountId,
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
        outgoingAccountId
          ? fetchConfluencePagesForUser(outgoingAccountId)
          : Promise.resolve({ available: false, pages: [] as ConfluencePageSnapshot[] }),
        outgoingAccountId
          ? fetchTeamworkGraphContext(outgoingAccountId)
          : Promise.resolve({ edges: [], connectedWorkItemCount: 0, connected: false }),
        findLatestActivePlanForIssue(normalizedKey).catch(() => undefined),
      ]);
    teammates = fetchedTeammates;
    wipByAccountId = fetchedWip;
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
    if (ticketEntry) {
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

export async function executeSingleTicketHandoff(params: {
  issueKey: string;
  newAssigneeAccountId: string;
  newAssigneeDisplayName?: string;
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
}): Promise<ExecutedTicketResult> {
  const normalizedKey = normalizeIssueKey(params.issueKey);
  const [issue, currentUser] = await Promise.all([
    fetchSingleIssue(normalizedKey),
    getCurrentUser(),
  ]);
  const outgoingUser = issue.assignee ?? {
    accountId: '',
    displayName: 'Unassigned',
  };
  const canonicalKey = normalizeIssueKey(issue.key || normalizedKey);

  const confluenceResult =
    issue.remoteConfluencePageIds.length > 0 && outgoingUser.accountId
      ? await fetchConfluencePagesForUser(outgoingUser.accountId)
      : { available: true, pages: [] as ConfluencePageSnapshot[] };

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const linkedPages = resolveLinkedConfluencePages(issue, pageById);
  const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
  const analyzed: AnalyzedTicket = {
    issue,
    riskScore,
    riskLevel,
    riskFactors,
    linkedPages,
    hasTribalKnowledgeGap: hasTribalKnowledgeGap(issue, linkedPages.length),
    recommendedReplacements: [],
  };

  let newAssigneeDisplayName = params.newAssigneeDisplayName?.trim();
  if (!newAssigneeDisplayName) {
    if (params.newAssigneeAccountId === currentUser.accountId) {
      newAssigneeDisplayName = currentUser.displayName;
    } else {
      const teammates = await listAssignableUsers(issue.projectKey).catch(() => []);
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
    await reassignJiraIssue(canonicalKey, params.newAssigneeAccountId);
    reassigned = true;
    await clearActiveIssuePointer(canonicalKey).catch(() => undefined);
    await postJiraComment(canonicalKey, briefText);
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
 * Lightweight context builder for `executeBatchHandoff`:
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

  const ticketByKey = new Map(
    preview.tickets.map((t) => [normalizeIssueKey(t.issue.key), t])
  );
  const teammateById = new Map(preview.availableTeammates.map((u) => [u.accountId, u]));
  const deduplicatedSelections = new Map<string, (typeof input.assignments)[number]>();
  for (const s of input.assignments) {
    const normalizedKey = normalizeIssueKey(s.issueKey ?? '');
    if (s.newAssigneeAccountId && ticketByKey.has(normalizedKey)) {
      deduplicatedSelections.set(normalizedKey, { ...s, issueKey: normalizedKey });
    }
  }
  const validSelections = Array.from(deduplicatedSelections.values());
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
      const canonicalKey = analyzed.issue.key;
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
        await reassignJiraIssue(canonicalKey, selection.newAssigneeAccountId);
        reassigned = true;
        await postJiraComment(canonicalKey, briefText);
        commentPosted = true;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      return {
        issueKey: canonicalKey,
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
      projectKey: preview.projectKey,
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
    projectKey: preview.projectKey,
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

  // Persist to KVS before Teamwork Graph ingestion so a slow/timed-out TWG call
  // never leaves already-reassigned Jira tickets without a History/Rollback record.
  await saveHandoffPlan(plan);

  try {
    const ingestion = await ingestHandoffPlansToTeamworkGraph([plan], { siteBaseUrl });
    if (ingestion.ingested) {
      plan.twgIngested = true;
      plan.twgEntityId = ingestion.entityIds[0];
      if (plan.twgEntityId) {
        await markPlanTwgIngested(plan.id, plan.twgEntityId).catch(() => undefined);
      }
    }
  } catch (err) {
    console.warn('Baton: Teamwork Graph plan ingestion skipped', err);
  }

  return plan;
}
