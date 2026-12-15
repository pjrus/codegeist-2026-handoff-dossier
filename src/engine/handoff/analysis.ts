import { readThresholds, thresholdsByProject } from './thresholds';
import { fetchConfluencePagesForUser } from '../confluenceClient';
import { findActivePlansForUsers, findLatestActivePlanForIssue } from '../historyStore';
import { filterVisiblePlans, isPlanParticipant } from '../handoffLifecycleService';
import {
  countOpenWipByAssignee,
  fetchOpenIssuesForUser,
  fetchSingleIssue,
  fetchLatestJiraComment,
  getCurrentUser,
  listAssignableUsers,
  assignableUsersByProject,
} from '../jiraClient';
import {
  aggregateBackupCandidates,
  buildContinuityBriefText,
  buildProjectCollaboratorIndex,
  computeRiskScore,
  detectTribalKnowledgeGaps,
  hasTribalKnowledgeGap,
  isActiveHandoff,
  rankReplacementCandidates,
  selectDefaultReplacement,
} from '../scoring';
import { normalizeIssueKey, normalizeProjectKey } from '../queryUtils';
import { fetchTeamworkGraphContext } from '../twgClient';
import {
  ActiveLeaveTeammate,
  ActiveTicketHandoff,
  AnalyzedTicket,
  ConfluencePageSnapshot,
  ExecutedHandoffPlan,
  HandoffPreview,
  JiraUser,
  TwgCollaborationEdge,
} from '../types';
import { resolveLinkedConfluencePages } from './linkedPages';

const MAX_RECOMMENDED_REPLACEMENTS = 20;

function extractActiveLeaveTeammates(
  plans: ExecutedHandoffPlan[],
  outgoingAccountId: string
): {
  activeLeaveTeammates: ActiveLeaveTeammate[];
  unavailableByAccountId: Map<string, { returnDate?: string }>;
} {
  const activeLeaveTeammates: ActiveLeaveTeammate[] = [];
  const unavailableByAccountId = new Map<string, { returnDate?: string }>();
  for (const plan of plans) {
    if (!isActiveHandoff(plan)) continue;
    const accountId = plan.outgoingAccountId?.trim();
    if (!accountId || accountId === outgoingAccountId || unavailableByAccountId.has(accountId)) {
      continue;
    }
    unavailableByAccountId.set(accountId, { returnDate: plan.returnDate });
    activeLeaveTeammates.push({
      accountId,
      displayName: plan.outgoingDisplayName,
      planId: plan.id,
      ...(plan.returnDate ? { returnDate: plan.returnDate } : {}),
    });
  }
  return { activeLeaveTeammates, unavailableByAccountId };
}

async function loadVisibleActiveLeave(
  candidateAccountIds: string[],
  outgoingAccountId: string,
  viewerAccountId: string
): Promise<{
  activeLeaveTeammates: ActiveLeaveTeammate[];
  unavailableByAccountId: Map<string, { returnDate?: string }>;
}> {
  try {
    const activePlans = await findActivePlansForUsers(candidateAccountIds);
    const visiblePlans = await filterVisiblePlans(activePlans, viewerAccountId);
    return extractActiveLeaveTeammates(visiblePlans, outgoingAccountId);
  } catch {
    return { activeLeaveTeammates: [], unavailableByAccountId: new Map() };
  }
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
  const usersByProject = await assignableUsersByProject(
    new Set(issues.map(issue => issue.projectKey)), normalizedProjectKey, teammates
  );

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
  const { activeLeaveTeammates: relevantActiveLeaveTeammates, unavailableByAccountId } =
    await loadVisibleActiveLeave(
      otherTeammates.map((u) => u.accountId),
      outgoingAccountId,
      currentUser.accountId
    );
  const singleUserMode = otherTeammates.length === 0 && issues.length > 0 &&
    issues.every((issue) => usersByProject.get(issue.projectKey)?.some((user) => user.accountId === currentUser.accountId));

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const collaboratorIndex = buildProjectCollaboratorIndex(issues);

  const thresholds = await thresholdsByProject(issues);
  const analyzedTickets: AnalyzedTicket[] = issues
    .map((issue) => {
      const linkedPages = resolveLinkedConfluencePages(issue, pageById);
      const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length, undefined, thresholds.get(issue.projectKey)?.urgencyDays);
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
            { collaboratorIndex, unavailableByAccountId }
          );

      return {
        issue,
        riskScore,
        riskLevel,
        riskFactors,
        linkedPages,
        hasTribalKnowledgeGap: hasGap,
        recommendedReplacements,
        defaultReplacementAccountId: singleUserMode
          ? recommendedReplacements[0]?.accountId
          : selectDefaultReplacement(recommendedReplacements),
      };
    })
    .sort((a, b) => b.riskScore - a.riskScore);

  // Aggregate before trimming the dropdowns. An eligible cross-project backup
  // can fall outside one ticket's top 20.
  const rankedBackups = singleUserMode ? [] : aggregateBackupCandidates(
    analyzedTickets.map(ticket => ticket.recommendedReplacements)
  );
  for (const ticket of analyzedTickets) {
    ticket.recommendedReplacements = ticket.recommendedReplacements.slice(0, MAX_RECOMMENDED_REPLACEMENTS);
  }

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
    rankedBackups,
    uncheckedTicketCount: issues.filter(issue => issue.docsChecked === false).length,
    twgPartial: !twgContext.connected || twgContext.partial,
    confluenceAvailable: confluenceResult.available,
    confluencePartial: !confluenceResult.available || confluenceResult.truncated || undefined,
    singleUserMode,
    truncated,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [currentUser] : otherTeammates,
    ...(relevantActiveLeaveTeammates.length > 0
      ? { activeLeaveTeammates: relevantActiveLeaveTeammates }
      : {}),
    wipByAccountId,
    wipThreshold: normalizedProjectKey ? thresholds.get(normalizedProjectKey)?.wipThreshold : undefined,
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
  let unavailableByAccountId = new Map<string, { returnDate?: string }>();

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
        findLatestActivePlanForIssue(normalizedKey, issue.id).catch(() => undefined),
      ]);
    teammates = fetchedTeammates;
    wipByAccountId = fetchedWip.partial ? undefined : fetchedWip.counts;
    confluenceResult = fetchedConfluence;
    twgEdges = twgContext.edges;
    activePlan = foundPlan;
    unavailableByAccountId = (
      await loadVisibleActiveLeave(
        fetchedTeammates
          .filter((u) => u.accountId !== outgoingAccountId)
          .map((u) => u.accountId),
        outgoingAccountId,
        currentUser.accountId
      )
    ).unavailableByAccountId;
  } else {
    const [fetchedConfluence, foundPlan] = await Promise.all([
      issue.remoteConfluencePageIds.length > 0 && outgoingAccountId
        ? fetchConfluencePagesForUser(outgoingAccountId)
        : Promise.resolve({ available: true, pages: [] as ConfluencePageSnapshot[] }),
      findLatestActivePlanForIssue(normalizedKey, issue.id).catch(() => undefined),
    ]);
    confluenceResult = fetchedConfluence;
    activePlan = foundPlan;
  }

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const linkedPages = resolveLinkedConfluencePages(issue, pageById);

  const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length, undefined, (await readThresholds(issue.projectKey, issue.projectId)).urgencyDays);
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
        { maxResults: MAX_RECOMMENDED_REPLACEMENTS, unavailableByAccountId }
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
    defaultReplacementAccountId: selectDefaultReplacement(recommendedReplacements),
  };

  const topCandidateName =
    recommendedReplacements.find((c) => c.accountId === analyzed.defaultReplacementAccountId)?.displayName ??
    recommendedReplacements[0]?.displayName ??
    'Incoming Owner';
  const latest = issue.commentsTruncated ? await fetchLatestJiraComment(issue.key).catch(() => undefined) : undefined;
  const briefTicket = issue.commentsTruncated
    ? { ...analyzed, issue: { ...issue, comments: latest ? [latest] : [] } }
    : analyzed;
  const briefText = buildContinuityBriefText(briefTicket, outgoingUser, topCandidateName);

  let activeHandoff: ActiveTicketHandoff | undefined;
  if (activePlan) {
    const ticketEntry = activePlan.tickets.find(
      (t) => t.reassigned && (t.issueId ? t.issueId === issue.id : normalizeIssueKey(t.issueKey) === normalizedKey)
    );
    if (ticketEntry && ticketEntry.newAssigneeAccountId === issue.assignee?.accountId) {
      const ack =
        activePlan.acknowledgments?.[normalizeIssueKey(ticketEntry.issueKey)] ??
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
