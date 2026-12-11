import { analyzeTeamBusFactor } from '../busFactorService';
import { listHandoffHistory } from '../handoffLifecycleService';
import { getSiteBaseUrl, getStudioUrl } from '../jiraClient';
import { isActiveHandoff } from '../scoring';

export async function getContinuityDashboard() {
  const [report, history, site] = await Promise.all([
    analyzeTeamBusFactor(), listHandoffHistory(10, true).catch(() => null), getSiteBaseUrl(),
  ]);
  return {
    resilience: report.teamResilienceScore,
    critical: report.criticalSpofCount,
    undocumented: report.undocumentedHighRiskCount,
    active: history?.filter(isActiveHandoff).length ?? null,
    historyCount: history?.length,
    empty: !report.members.some(member => member.openTicketCount || member.soloMaintainedDocCount),
    partial: Boolean(report.truncated || report.membersTruncated || report.docsTruncated || report.confluencePartial),
    studioUrl: getStudioUrl(site),
  };
}
