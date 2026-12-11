import { JiraIssueSnapshot, RiskFactor, RiskLevel } from '../types';
import { hasTribalKnowledgeGap } from './knowledgeGaps';

export const DEFAULT_URGENCY_DAYS = 7;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

export function mapScoreToRiskLevel(score: number): RiskLevel {
  if (score >= 75) return 'Critical';
  if (score >= 50) return 'High';
  if (score >= 25) return 'Medium';
  return 'Low';
}

/**
 * Deterministic Handoff Risk Score (0-100) computed from Jira + Confluence signals.
 */
export function computeRiskScore(
  issue: JiraIssueSnapshot,
  linkedPagesCount: number,
  now: Date = new Date(),
  urgencyDays = DEFAULT_URGENCY_DAYS
): { riskScore: number; riskLevel: RiskLevel; riskFactors: RiskFactor[] } {
  if (issue.statusCategory.toLowerCase() === 'done') {
    return { riskScore: 0, riskLevel: 'Low', riskFactors: [] };
  }
  const factors: RiskFactor[] = [];
  const priorityNorm = (issue.priority || 'Medium').toLowerCase();

  if (priorityNorm === 'highest' || priorityNorm === 'blocker' || priorityNorm === 'critical') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 30 });
  } else if (priorityNorm === 'high') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 20 });
  } else if (priorityNorm === 'medium') {
    factors.push({ label: `Priority: ${issue.priority}`, points: 10 });
  } else {
    factors.push({ label: `Priority: ${issue.priority || 'Low'}`, points: 5 });
  }

  if (issue.dueDate) {
    const match = issue.dueDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dueUtcMidnight = match
      ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      : new Date(issue.dueDate).getTime();
    if (!Number.isNaN(dueUtcMidnight)) {
      const todayUtcMidnight = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate()
      );
      const daysUntilDue = Math.round((dueUtcMidnight - todayUtcMidnight) / MS_PER_DAY);
      if (daysUntilDue < 0) {
        factors.push({ label: 'Overdue commitment', points: 25 });
      } else if (daysUntilDue === 0) {
        factors.push({ label: 'Due today', points: 25 });
      } else if (daysUntilDue <= urgencyDays) {
        factors.push({ label: `Due in ${daysUntilDue}d`, points: 25 });
      } else if (daysUntilDue <= urgencyDays * 2) {
        factors.push({ label: `Due in ${daysUntilDue}d`, points: 15 });
      }
    }
  }

  const blockerLinks = issue.links.filter((l) => l.isBlocker);
  if (blockerLinks.length > 0) {
    factors.push({
      label: `${blockerLinks.length} blocker dependency link${blockerLinks.length > 1 ? 's' : ''}`,
      points: 20,
    });
  }

  if (hasTribalKnowledgeGap(issue, linkedPagesCount)) {
    factors.push({ label: 'No linked Confluence spec (tribal knowledge risk)', points: 15 });
  }

  const distinctCommenters = new Set(
    issue.comments.map((c) => c.authorAccountId).filter(Boolean)
  );
  if (distinctCommenters.size >= 2 || issue.watcherCount >= 3) {
    factors.push({ label: 'Cross-team stakeholder visibility', points: 10 });
  }

  const rawTotal = factors.reduce((sum, f) => sum + f.points, 0);
  const riskScore = Math.min(100, Math.max(0, rawTotal));
  return {
    riskScore,
    riskLevel: mapScoreToRiskLevel(riskScore),
    riskFactors: factors,
  };
}
