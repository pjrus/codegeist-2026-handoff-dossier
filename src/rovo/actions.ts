import {
  analyzeUserHandoff,
  executeBatchHandoff,
  executeSingleTicketHandoff,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
} from '../engine/handoffService';

export async function analyzeUserHandoffAction(payload: {
  accountId?: string;
  projectKey?: string;
}) {
  const preview = await analyzeUserHandoff(
    payload.accountId || 'current',
    payload.projectKey || undefined
  );
  return {
    outgoingUser: preview.outgoingUser.displayName,
    projectKey: preview.projectKey ?? 'ALL',
    summary: {
      totalOpenTickets: preview.totalOpenTickets,
      criticalOrHighRiskCount: preview.criticalOrHighRiskCount,
      tribalKnowledgeGapCount: preview.tribalKnowledgeGapCount,
      soloMaintainedDocCount: preview.soloMaintainedDocCount,
      twgSignalCount: preview.twgSignalCount,
    },
    tickets: preview.tickets.map((t) => ({
      issueKey: t.issue.key,
      summary: t.issue.summary,
      status: t.issue.status,
      priority: t.issue.priority,
      dueDate: t.issue.dueDate ?? null,
      riskScore: t.riskScore,
      riskLevel: t.riskLevel,
      riskFactors: t.riskFactors.map((f) => `${f.label} (+${f.points})`),
      hasTribalKnowledgeGap: t.hasTribalKnowledgeGap,
      linkedConfluenceDocs: t.linkedPages.map((p) => ({ title: p.title, url: p.url })),
      topReplacement: t.recommendedReplacements[0] ?? null,
    })),
    tribalKnowledgeGaps: preview.gaps,
  };
}

export async function getTicketContinuityBriefAction(payload: { issueKey: string }) {
  if (!payload.issueKey) {
    return { error: 'issueKey is required' };
  }
  const { analyzed, briefText } = await getTicketContinuityBrief(payload.issueKey);
  return {
    issueKey: analyzed.issue.key,
    summary: analyzed.issue.summary,
    riskScore: analyzed.riskScore,
    riskLevel: analyzed.riskLevel,
    riskFactors: analyzed.riskFactors,
    hasTribalKnowledgeGap: analyzed.hasTribalKnowledgeGap,
    linkedConfluenceDocs: analyzed.linkedPages.map((p) => ({ title: p.title, url: p.url })),
    recommendedReplacements: analyzed.recommendedReplacements.slice(0, 3),
    briefText,
  };
}

export async function getHandoffHistoryAction(payload: { limit?: number }) {
  const history = await listHandoffHistory(payload?.limit ?? 10);
  return {
    count: history.length,
    plans: history.map((p) => ({
      id: p.id,
      executedAt: p.executedAt,
      outgoingUser: p.outgoingDisplayName,
      projectKey: p.projectKey ?? 'ALL',
      reassignedCount: p.reassignedCount,
      totalTickets: p.totalTickets,
      criticalOrHighRiskCount: p.criticalOrHighRiskCount,
      confluenceDossierUrl: p.confluenceDossierUrl ?? null,
      twgIngested: p.twgIngested,
    })),
  };
}

export async function getWelcomeBackBriefAction(payload: { planId?: string }) {
  return getWelcomeBackDiff(payload?.planId || undefined);
}

export async function executeTicketHandoffAction(payload: {
  issueKey: string;
  newAssigneeAccountId: string;
  handoffNotes?: string;
}) {
  return executeSingleTicketHandoff({
    issueKey: payload.issueKey,
    newAssigneeAccountId: payload.newAssigneeAccountId,
    handoffNotes: payload.handoffNotes,
  });
}

export async function publishHandoffDossierAction(payload: {
  accountId: string;
  spaceId: string;
  projectKey?: string;
}) {
  const preview = await analyzeUserHandoff(
    payload.accountId || 'current',
    payload.projectKey || undefined
  );
  const assignments = preview.tickets
    .filter((t) => Boolean(t.defaultReplacementAccountId))
    .map((t) => ({
      issueKey: t.issue.key,
      newAssigneeAccountId: t.defaultReplacementAccountId!,
    }));

  return executeBatchHandoff({
    outgoingAccountId: preview.outgoingUser.accountId,
    projectKey: payload.projectKey,
    spaceId: payload.spaceId,
    assignments,
  });
}
