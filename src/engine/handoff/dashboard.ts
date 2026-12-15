import { analyzeTeamBusFactor } from '../busFactorService';
import {
  canUserViewPlan,
  isPlanParticipant,
  listHandoffHistory,
  redactPlanForViewer,
} from '../handoffLifecycleService';
import { getHandoffPlanById } from '../historyStore';
import { getCurrentUser, getSiteBaseUrl, getStudioUrl, listJiraProjects } from '../jiraClient';
import { normalizeIssueKey, normalizeProjectKey } from '../queryUtils';
import { handoffStatus, isActiveHandoff } from '../scoring';
import { ExecutedHandoffPlan } from '../types';

export interface ContinuityActivePlanSummary {
  id: string;
  outgoingDisplayName: string;
  projectKey?: string;
  reassignedCount: number;
  totalTickets: number;
  criticalOrHighRiskCount: number;
  executedAt: string;
  leaveStartDate?: string;
  returnDate?: string;
  studioPlanUrl?: string;
  confluenceDossierUrl?: string;
}

export interface ContinuityTeamDashboard {
  mode: 'team';
  projectKey?: string;
  resilience: number;
  critical: number;
  undocumented: number;
  active: number | null;
  historyCount?: number;
  activePlans: ContinuityActivePlanSummary[];
  empty: boolean;
  partial: boolean;
  studioUrl?: string;
}

export interface ContinuityPlanDashboard {
  mode: 'plan';
  planId: string;
  accessDenied: boolean;
  plan?: ExecutedHandoffPlan;
  status?: ReturnType<typeof handoffStatus>;
  acknowledgedCount?: number;
  totalHandedOff?: number;
  studioUrl?: string;
  studioPlanUrl?: string;
}

export type ContinuityDashboardResult = ContinuityTeamDashboard | ContinuityPlanDashboard;

function planMatchesProject(plan: ExecutedHandoffPlan, projectKey: string): boolean {
  if (normalizeProjectKey(plan.projectKey) === projectKey) return true;
  return plan.tickets.some((ticket) => {
    const keyProject = normalizeProjectKey(ticket.issueKey.split('-')[0]);
    return keyProject === projectKey;
  });
}

function toStudioPlanUrl(studioUrl: string | undefined, planId: string): string | undefined {
  return studioUrl ? `${studioUrl}?dossierPlan=${encodeURIComponent(planId)}` : undefined;
}

async function getPinnedPlanDashboard(planId: string): Promise<ContinuityPlanDashboard> {
  const [currentUser, visibleProjects, rawPlan, site] = await Promise.all([
    getCurrentUser(),
    listJiraProjects(true),
    getHandoffPlanById(planId),
    getSiteBaseUrl(),
  ]);
  const studioUrl = getStudioUrl(site);
  const visibleProjectKeys = new Set(
    visibleProjects
      .map((p) => normalizeProjectKey(p.key))
      .filter((k): k is string => Boolean(k))
  );

  if (!rawPlan || !canUserViewPlan(rawPlan, currentUser.accountId, visibleProjectKeys)) {
    return { mode: 'plan', planId, accessDenied: true, studioUrl };
  }

  const redacted = await redactPlanForViewer(rawPlan, currentUser.accountId);
  if (redacted.totalTickets === 0 && !isPlanParticipant(rawPlan, currentUser.accountId)) {
    return { mode: 'plan', planId, accessDenied: true, studioUrl };
  }

  const reassignedKeys = new Set(
    redacted.tickets.filter((t) => t.reassigned).map((t) => normalizeIssueKey(t.issueKey))
  );
  const totalHandedOff = reassignedKeys.size || redacted.reassignedCount;
  const acknowledgedCount = Object.keys(redacted.acknowledgments ?? {}).filter((k) =>
    reassignedKeys.has(normalizeIssueKey(k))
  ).length;

  return {
    mode: 'plan',
    planId,
    accessDenied: false,
    plan: redacted,
    status: handoffStatus(redacted),
    acknowledgedCount,
    totalHandedOff,
    studioUrl,
    studioPlanUrl: toStudioPlanUrl(studioUrl, redacted.id),
  };
}

export async function getContinuityDashboard(options?: {
  projectKey?: string;
  planId?: string;
}): Promise<ContinuityDashboardResult> {
  const planId = options?.planId?.trim();
  if (planId) {
    return getPinnedPlanDashboard(planId);
  }

  const projectKey = normalizeProjectKey(options?.projectKey);
  const [report, history, site] = await Promise.all([
    analyzeTeamBusFactor(projectKey),
    listHandoffHistory(10, true).catch(() => null),
    getSiteBaseUrl(),
  ]);

  const scopedHistory =
    history && projectKey
      ? history.filter((plan) => planMatchesProject(plan, projectKey))
      : history;
  const studioUrl = getStudioUrl(site);
  const activeList = scopedHistory ? scopedHistory.filter(isActiveHandoff) : null;
  const activePlans: ContinuityActivePlanSummary[] = (activeList ?? [])
    .slice(0, 5)
    .map((plan) => ({
      id: plan.id,
      outgoingDisplayName: plan.outgoingDisplayName,
      ...(plan.projectKey ? { projectKey: plan.projectKey } : {}),
      reassignedCount: plan.reassignedCount,
      totalTickets: plan.totalTickets,
      criticalOrHighRiskCount: plan.criticalOrHighRiskCount,
      executedAt: plan.executedAt,
      ...(plan.leaveStartDate ? { leaveStartDate: plan.leaveStartDate } : {}),
      ...(plan.returnDate ? { returnDate: plan.returnDate } : {}),
      ...(toStudioPlanUrl(studioUrl, plan.id)
        ? { studioPlanUrl: toStudioPlanUrl(studioUrl, plan.id) }
        : {}),
      ...(plan.confluenceDossierUrl ? { confluenceDossierUrl: plan.confluenceDossierUrl } : {}),
    }));

  return {
    mode: 'team',
    ...(projectKey ? { projectKey } : {}),
    resilience: report.teamResilienceScore,
    critical: report.criticalSpofCount,
    undocumented: report.undocumentedHighRiskCount,
    active: activeList ? activeList.length : null,
    historyCount: scopedHistory?.length,
    activePlans,
    empty: !report.members.some(
      (member) => member.openTicketCount || member.soloMaintainedDocCount
    ),
    partial: Boolean(
      report.truncated || report.membersTruncated || report.docsTruncated || report.confluencePartial
    ),
    studioUrl,
  };
}
