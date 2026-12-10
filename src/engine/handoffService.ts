import {
  fetchConfluencePagesForUser,
  listConfluenceSpaces,
  publishConfluenceHandoffDossier,
} from './confluenceClient';
import { getHandoffPlanById, listHandoffHistory, saveHandoffPlan } from './historyStore';
import {
  countOpenWipByAssignee,
  fetchOpenIssuesForUser,
  fetchSingleIssue,
  getCurrentUser,
  listAssignableUsers,
  listJiraProjects,
  postJiraComment,
  reassignJiraIssue,
} from './jiraClient';
import {
  buildContinuityBriefText,
  computeRiskScore,
  detectTribalKnowledgeGaps,
  rankReplacementCandidates,
} from './scoring';
import { fetchTeamworkGraphSignals, ingestHandoffPlanToTeamworkGraph } from './twgClient';
import {
  AnalyzedTicket,
  ExecuteHandoffInput,
  ExecutedHandoffPlan,
  ExecutedTicketResult,
  HandoffPreview,
  JiraUser,
  ReclaimResult,
  WelcomeBackDiff,
  WelcomeBackTicketDiff,
} from './types';

export async function getStudioBootstrapData(scopedProjectKey?: string) {
  const [currentUser, projects, users, confluenceSpaces, history] = await Promise.all([
    getCurrentUser(),
    listJiraProjects(),
    listAssignableUsers(scopedProjectKey),
    listConfluenceSpaces(),
    listHandoffHistory(10),
  ]);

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

  const [issues, teammates, wipByAccountId, confluenceResult, twgEdges] = await Promise.all([
    fetchOpenIssuesForUser(outgoingAccountId, projectKey),
    listAssignableUsers(projectKey),
    countOpenWipByAssignee(projectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphSignals(outgoingAccountId),
  ]);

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
      const linkedPages = issue.remoteConfluencePageIds
        .map((id) => pageById.get(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));

      const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
      const isActiveOrHigh =
        issue.statusCategory.toLowerCase() === 'indeterminate' ||
        ['highest', 'high', 'blocker', 'critical'].includes(issue.priority.toLowerCase());
      const hasTribalKnowledgeGap = linkedPages.length === 0 && isActiveOrHigh;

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
        hasTribalKnowledgeGap,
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
    twgSignalCount: twgEdges.length,
    confluenceAvailable: confluenceResult.available,
    singleUserMode,
    tickets: analyzedTickets,
    gaps,
    soloDocs,
    availableTeammates: singleUserMode ? [currentUser] : otherTeammates,
  };
}

export async function getTicketContinuityBrief(issueKey: string): Promise<{
  analyzed: AnalyzedTicket;
  briefText: string;
}> {
  const issue = await fetchSingleIssue(issueKey);
  const outgoingAccountId = issue.assignee?.accountId ?? (await getCurrentUser()).accountId;
  const outgoingUser = issue.assignee ?? {
    accountId: outgoingAccountId,
    displayName: 'Unassigned',
  };

  const [teammates, wipByAccountId, confluenceResult, twgEdges] = await Promise.all([
    listAssignableUsers(issue.projectKey),
    countOpenWipByAssignee(issue.projectKey),
    fetchConfluencePagesForUser(outgoingAccountId),
    fetchTeamworkGraphSignals(outgoingAccountId),
  ]);

  const pageById = new Map(confluenceResult.pages.map((p) => [p.id, p]));
  const linkedPages = issue.remoteConfluencePageIds
    .map((id) => pageById.get(id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p));

  const { riskScore, riskLevel, riskFactors } = computeRiskScore(issue, linkedPages.length);
  const isActiveOrHigh =
    issue.statusCategory.toLowerCase() === 'indeterminate' ||
    ['highest', 'high', 'blocker', 'critical'].includes(issue.priority.toLowerCase());
  const hasTribalKnowledgeGap = linkedPages.length === 0 && isActiveOrHigh;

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
    hasTribalKnowledgeGap,
    recommendedReplacements,
    defaultReplacementAccountId: recommendedReplacements[0]?.accountId,
  };

  const topCandidateName = recommendedReplacements[0]?.displayName ?? 'Incoming Owner';
  const briefText = buildContinuityBriefText(analyzed, outgoingUser, topCandidateName);
  return { analyzed, briefText };
}

export async function executeSingleTicketHandoff(params: {
  issueKey: string;
  newAssigneeAccountId: string;
  handoffNotes?: string;
}): Promise<ExecutedTicketResult> {
  const { analyzed } = await getTicketContinuityBrief(params.issueKey);
  const outgoingUser = analyzed.issue.assignee ?? (await getCurrentUser());
  const candidate = analyzed.recommendedReplacements.find(
    (c) => c.accountId === params.newAssigneeAccountId
  );
  const newAssigneeDisplayName = candidate?.displayName ?? params.newAssigneeAccountId;

  const briefText = buildContinuityBriefText(
    analyzed,
    outgoingUser,
    newAssigneeDisplayName,
    params.handoffNotes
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

export async function executeBatchHandoff(
  input: ExecuteHandoffInput
): Promise<ExecutedHandoffPlan> {
  const [executor, preview] = await Promise.all([
    getCurrentUser(),
    analyzeUserHandoff(input.outgoingAccountId, input.projectKey),
  ]);

  const ticketByKey = new Map(preview.tickets.map((t) => [t.issue.key, t]));
  const teammateById = new Map(preview.availableTeammates.map((u) => [u.accountId, u]));
  const executedTickets: ExecutedTicketResult[] = [];

  for (const selection of input.assignments) {
    if (!selection.newAssigneeAccountId) continue;
    const analyzed = ticketByKey.get(selection.issueKey);
    if (!analyzed) continue;

    const targetName =
      selection.newAssigneeDisplayName ??
      teammateById.get(selection.newAssigneeAccountId)?.displayName ??
      selection.newAssigneeAccountId;

    const briefText = buildContinuityBriefText(
      analyzed,
      preview.outgoingUser,
      targetName,
      input.handoffNotes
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

    executedTickets.push({
      issueKey: analyzed.issue.key,
      summary: analyzed.issue.summary,
      riskLevel: analyzed.riskLevel,
      riskScore: analyzed.riskScore,
      newAssigneeAccountId: selection.newAssigneeAccountId,
      newAssigneeDisplayName: targetName,
      reassigned,
      commentPosted,
      error,
    });
  }

  let dossier: { id: string; title: string; url: string } | undefined;
  if (input.spaceId) {
    dossier = await publishConfluenceHandoffDossier({
      spaceId: input.spaceId,
      preview,
      executedTickets,
      handoffNotes: input.handoffNotes,
    });
  }

  const planId = `plan-${Date.now()}`;
  const plan: ExecutedHandoffPlan = {
    id: planId,
    executedAt: new Date().toISOString(),
    executedByAccountId: executor.accountId,
    outgoingAccountId: preview.outgoingUser.accountId,
    outgoingDisplayName: preview.outgoingUser.displayName,
    projectKey: input.projectKey,
    totalTickets: preview.totalOpenTickets,
    reassignedCount: executedTickets.filter((t) => t.reassigned).length,
    criticalOrHighRiskCount: preview.criticalOrHighRiskCount,
    tribalKnowledgeGapCount: preview.tribalKnowledgeGapCount,
    confluenceDossierUrl: dossier?.url,
    confluenceDossierTitle: dossier?.title,
    twgIngested: false,
    notes: input.handoffNotes,
    tickets: executedTickets,
  };

  const twgResult = await ingestHandoffPlanToTeamworkGraph(plan);
  plan.twgIngested = twgResult.ingested;
  plan.twgEntityId = twgResult.entityId;

  await saveHandoffPlan(plan);
  return plan;
}

export async function getWelcomeBackDiff(planId?: string): Promise<WelcomeBackDiff> {
  const plan = planId
    ? await getHandoffPlanById(planId)
    : (await listHandoffHistory(1))[0];

  if (!plan) {
    throw new Error('No executed handoff plan found to generate a Welcome Back diff.');
  }

  const executedMs = new Date(plan.executedAt).getTime();

  const tickets: WelcomeBackTicketDiff[] = await Promise.all(
    plan.tickets.map(async (t) => {
      try {
        const live = await fetchSingleIssue(t.issueKey);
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
      } catch {
        return {
          issueKey: t.issueKey,
          summary: t.summary,
          currentStatus: 'Unknown',
          isDone: false,
          currentAssigneeName: t.newAssigneeDisplayName,
          newCommentsCount: 0,
        };
      }
    })
  );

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
  const plan = await getHandoffPlanById(params.planId);
  if (!plan) {
    throw new Error(`Handoff plan ${params.planId} not found.`);
  }

  const diff = await getWelcomeBackDiff(plan.id);
  const openKeys = diff.tickets.filter((t) => !t.isDone).map((t) => t.issueKey);
  const targetKeys =
    params.issueKeys && params.issueKeys.length > 0
      ? params.issueKeys.filter((k) => openKeys.includes(k))
      : openKeys;

  const reclaimedKeys: string[] = [];
  const failedKeys: string[] = [];

  for (const key of targetKeys) {
    try {
      await reassignJiraIssue(key, plan.outgoingAccountId);
      await postJiraComment(
        key,
        `[Baton Welcome Back]\nReclaimed by ${plan.outgoingDisplayName} after returning from leave/transition (Handoff Plan ${plan.id}).`
      );
      reclaimedKeys.push(key);
    } catch {
      failedKeys.push(key);
    }
  }

  const reclaimedAt = new Date().toISOString();
  await saveHandoffPlan({ ...plan, reclaimedAt });

  return {
    planId: plan.id,
    reclaimedKeys,
    failedKeys,
    reclaimedAt,
  };
}

export { listHandoffHistory };
