import { handoffStatus } from '../engine/scoring';
import { requireActiveLicense } from '../license';
import {
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  prepareTicketHandoffInStudio,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
  publishDraftHandoffDossier,
} from '../engine/handoffService';

type LicenseContext = Parameters<typeof requireActiveLicense>[0];

export async function analyzeUserHandoffAction(payload?: {
  accountId?: string;
  projectKey?: string;
}, context?: LicenseContext) {
  try {
    requireActiveLicense(context);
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
        twgPartial: Boolean(preview.twgPartial),
        confluencePartial: Boolean(preview.confluencePartial),
        uncheckedTicketCount: preview.uncheckedTicketCount ?? 0,
        wipPartial: Boolean(preview.wipPartial),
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
        hasTribalKnowledgeGap: t.issue.docsChecked === false ? null : t.hasTribalKnowledgeGap,
        linkedConfluenceDocs: t.linkedPages.map((p) => ({ title: p.title, url: p.url })),
        topReplacement: t.recommendedReplacements[0] ?? null,
      })),
      tribalKnowledgeGaps: preview.gaps,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to analyze user handoff.' };
  }
}

export async function getTicketContinuityBriefAction(payload?: { issueKey?: string }, context?: LicenseContext) {
  if (typeof payload?.issueKey !== 'string' || !payload.issueKey.trim()) {
    return { error: 'issueKey is required (for example, BATON-12).' };
  }
  try {
    requireActiveLicense(context);
    const { analyzed, briefText } = await getTicketContinuityBrief(payload.issueKey.trim());
    return {
      issueKey: analyzed.issue.key,
      summary: analyzed.issue.summary,
      riskScore: analyzed.riskScore,
      riskLevel: analyzed.riskLevel,
      riskFactors: analyzed.riskFactors,
      hasTribalKnowledgeGap: analyzed.issue.docsChecked === false ? null : analyzed.hasTribalKnowledgeGap,
      linkedConfluenceDocs: analyzed.linkedPages.map((p) => ({ title: p.title, url: p.url })),
      recommendedReplacements: analyzed.recommendedReplacements.slice(0, 3),
      briefText,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to fetch ticket brief.' };
  }
}

export async function getHandoffHistoryAction(payload?: { limit?: number }, context?: LicenseContext) {
  try {
    requireActiveLicense(context);
    const history = await listHandoffHistory(payload?.limit ?? 10);
    return {
      count: history.length,
      plans: history.map((p) => ({
        id: p.id,
        ...handoffStatus(p),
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

export async function getWelcomeBackBriefAction(payload?: { planId?: string }, context?: LicenseContext) {
  try {
    requireActiveLicense(context);
    return await getWelcomeBackDiff(payload?.planId || undefined);
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to generate Welcome Back brief.' };
  }
}

export async function getTeamBusFactorAction(payload?: { projectKey?: string }, context?: LicenseContext) {
  try {
    requireActiveLicense(context);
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
      truncated: Boolean(report.truncated),
      docsTruncated: Boolean(report.docsTruncated),
      confluencePartial: Boolean(report.confluencePartial),
      membersTruncated: Boolean(report.membersTruncated),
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
}, context?: LicenseContext) {
  if (typeof payload?.issueKey !== 'string' || !payload.issueKey.trim()) {
    return { error: 'issueKey is required to execute a ticket handoff.' };
  }
  if (typeof payload?.newAssigneeAccountId !== 'string' || !payload.newAssigneeAccountId.trim()) {
    return { error: 'newAssigneeAccountId is required to reassign the ticket.' };
  }
  try {
    requireActiveLicense(context);
    return await prepareTicketHandoffInStudio({
      issueKey: payload.issueKey.trim(),
      newAssigneeAccountId: payload.newAssigneeAccountId.trim(),
      handoffNotes: typeof payload.handoffNotes === 'string' ? payload.handoffNotes.slice(0, 4000) : undefined,
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not open a handoff preview.' };
  }
}

export async function publishHandoffDossierAction(payload?: {
  accountId?: string;
  spaceId?: string;
  projectKey?: string;
}, context?: LicenseContext) {
  if (typeof payload?.spaceId !== 'string' || !payload.spaceId.trim()) {
    return { error: 'spaceId is required to publish a Confluence Handoff Dossier.' };
  }
  try {
    requireActiveLicense(context);
    const preview = await analyzeUserHandoff(
      payload.accountId || 'current',
      payload.projectKey || undefined
    );

    return await publishDraftHandoffDossier({
      preview,
      spaceId: payload.spaceId.trim(),
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Failed to publish Handoff Dossier.' };
  }
}
