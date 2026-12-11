import { BusFactorStatus, RiskFactor } from '../types';

/**
 * Deterministic Walk-Away Risk Score (0-100) for Proactive Bus Factor Radar.
 */
export function computeWalkAwayRiskScore(params: {
  openTicketCount: number;
  criticalOrHighCount: number;
  blockedOrBlockingCount: number;
  undocumentedTicketCount: number;
  soloMaintainedDocCount: number;
  hasStrongBackup: boolean;
  shareOfProjectTickets: number;
  totalProjectTickets: number;
}): {
  walkAwayRiskScore: number;
  status: BusFactorStatus;
  riskDrivers: string[];
  riskBreakdown: RiskFactor[];
} {
  let score = 0;
  const riskDrivers: string[] = [];
  const riskBreakdown: RiskFactor[] = [];

  if (params.criticalOrHighCount > 0) {
    const pts = Math.min(36, params.criticalOrHighCount * 12);
    score += pts;
    const label = `${params.criticalOrHighCount} Critical/High`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.criticalOrHighCount} Critical/High ticket${params.criticalOrHighCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  if (params.blockedOrBlockingCount > 0) {
    const pts = Math.min(18, params.blockedOrBlockingCount * 9);
    score += pts;
    const label = `${params.blockedOrBlockingCount} blocker${params.blockedOrBlockingCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.blockedOrBlockingCount} blocker dependenc${params.blockedOrBlockingCount === 1 ? 'y' : 'ies'}`,
      points: pts,
    });
  }

  if (params.undocumentedTicketCount > 0) {
    const pts = Math.min(24, params.undocumentedTicketCount * 8);
    score += pts;
    const label = `${params.undocumentedTicketCount} undoc ticket${params.undocumentedTicketCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.undocumentedTicketCount} undocumented active ticket${params.undocumentedTicketCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  if (params.soloMaintainedDocCount > 0) {
    const pts = Math.min(16, params.soloMaintainedDocCount * 8);
    score += pts;
    const label = `${params.soloMaintainedDocCount} solo doc${params.soloMaintainedDocCount === 1 ? '' : 's'}`;
    riskDrivers.push(label);
    riskBreakdown.push({
      label: `${params.soloMaintainedDocCount} solo-maintained Confluence doc${params.soloMaintainedDocCount === 1 ? '' : 's'}`,
      points: pts,
    });
  }

  const hasAnyRiskLoad = params.openTicketCount > 0 || params.soloMaintainedDocCount > 0;
  if (hasAnyRiskLoad && !params.hasStrongBackup) {
    score += 10;
    riskDrivers.push('No strong backup');
    riskBreakdown.push({ label: 'No strong backup owner detected', points: 10 });
  }

  if (params.totalProjectTickets >= 3 && params.shareOfProjectTickets >= 0.6) {
    score += 8;
    const pct = Math.round(params.shareOfProjectTickets * 100);
    riskDrivers.push(`${pct}% workload share`);
    riskBreakdown.push({ label: `Owns ${pct}% of project workload`, points: 8 });
  }

  const clamped = Math.min(100, Math.max(0, score));
  let status: BusFactorStatus = 'Resilient';
  if (clamped >= 70) status = 'Critical SPOF';
  else if (clamped >= 40) status = 'Elevated';

  return { walkAwayRiskScore: clamped, status, riskDrivers, riskBreakdown };
}

/**
 * Computes an aggregate 0-100 Team Resilience Score (higher = healthier continuity).
 */
export function computeTeamResilienceScore(memberScores: number[]): number {
  if (memberScores.length === 0) return 100;
  const sortedDesc = [...memberScores].sort((a, b) => b - a);
  const topSlice = sortedDesc.slice(0, Math.min(3, sortedDesc.length));
  const topAvg = topSlice.reduce((sum, v) => sum + v, 0) / topSlice.length;
  const allAvg = sortedDesc.reduce((sum, v) => sum + v, 0) / sortedDesc.length;
  const weightedRisk = topAvg * 0.7 + allAvg * 0.3;
  return Math.max(0, Math.min(100, Math.round(100 - weightedRisk)));
}
