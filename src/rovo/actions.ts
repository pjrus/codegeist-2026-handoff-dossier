import {
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  executeBatchHandoff,
  executeSingleTicketHandoff,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
  publishDraftHandoffDossier,
} from '../engine/handoffService';

export async function analyzeUserHandoffAction(payload?: {
  accountId?: string;
  projectKey?: string;
}) {
  try {
    const preview = await analyzeUserHandoff(
      payload?.accountId || 'current',
      payload?.projectKey || undefined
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
        truncated: Boolean(preview.truncated),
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
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to analyze user handoff.' };
  }
}

export async function getTicketContinuityBriefAction(payload?: { issueKey?: string }) {
  if (!payload?.issueKey?.trim()) {
    return { error: 'issueKey is required (for example, BATON-12).' };
  }
  try {
    const { analyzed, briefText } = await getTicketContinuityBrief(payload.issueKey.trim());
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
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to fetch ticket brief.' };
  }
}

export async function getHandoffHistoryAction(payload?: { limit?: number }) {
  try {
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
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to load handoff history.' };
  }
}

export async function getWelcomeBackBriefAction(payload?: { planId?: string }) {
  try {
    return await getWelcomeBackDiff(payload?.planId || undefined);
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to generate Welcome Back brief.' };
  }
}

export async function getTeamBusFactorAction(payload?: { projectKey?: string }) {
  try {
    const report = await analyzeTeamBusFactor(payload?.projectKey || undefined);
    return {
      projectKey: report.projectKey ?? 'ALL',
      teamResilienceScore: report.teamResilienceScore,
      scannedMemberCount: report.scannedMemberCount,
      criticalSpofCount: report.criticalSpofCount,
      totalUndocumentedTickets: report.totalUndocumentedTickets,
      totalSoloDocs: report.totalSoloDocs,
      unassignedHighRiskCount: report.unassignedHighRiskCount,
      singleUserConcentration: report.singleUserConcentration,
      members: report.members.map((m) => ({
        displayName: m.displayName,
        accountId: m.accountId,
        walkAwayRiskScore: m.walkAwayRiskScore,
        status: m.status,
        openTicketCount: m.openTicketCount,
        criticalOrHighCount: m.criticalOrHighCount,
        undocumentedTicketCount: m.undocumentedTicketCount,
        soloMaintainedDocCount: m.soloMaintainedDocCount,
        topBackup: m.topBackup?.displayName ?? null,
        riskDrivers: m.riskDrivers,
      })),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to run Bus Factor scan.' };
  }
}

export async function executeTicketHandoffAction(payload?: {
  issueKey?: string;
  newAssigneeAccountId?: string;
  handoffNotes?: string;
}) {
  if (!payload?.issueKey?.trim()) {
    return { error: 'issueKey is required to execute a ticket handoff.' };
  }
  if (!payload?.newAssigneeAccountId?.trim()) {
    return { error: 'newAssigneeAccountId is required to reassign the ticket.' };
  }
  try {
    return await executeSingleTicketHandoff({
      issueKey: payload.issueKey.trim(),
      newAssigneeAccountId: payload.newAssigneeAccountId.trim(),
      handoffNotes: payload.handoffNotes,
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Ticket handoff failed.' };
  }
}

export async function publishHandoffDossierAction(payload?: {
  accountId?: string;
  spaceId?: string;
  projectKey?: string;
  executeReassignments?: boolean;
}) {
  if (!payload?.spaceId?.trim()) {
    return { error: 'spaceId is required to publish a Confluence Handoff Dossier.' };
  }
  try {
    const preview = await analyzeUserHandoff(
      payload.accountId || 'current',
      payload.projectKey || undefined
    );

    // Non-destructive draft by default unless executeReassignments is explicitly confirmed
    if (!payload.executeReassignments) {
      return await publishDraftHandoffDossier({
        preview,
        spaceId: payload.spaceId.trim(),
      });
    }

    const assignments = preview.tickets
      .filter((t) => Boolean(t.defaultReplacementAccountId))
      .map((t) => ({
        issueKey: t.issue.key,
        newAssigneeAccountId: t.defaultReplacementAccountId!,
      }));

    return await executeBatchHandoff(
      {
        outgoingAccountId: preview.outgoingUser.accountId,
        projectKey: payload.projectKey,
        spaceId: payload.spaceId.trim(),
        assignments,
      },
      preview
    );
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Failed to publish Handoff Dossier.' };
  }
}
