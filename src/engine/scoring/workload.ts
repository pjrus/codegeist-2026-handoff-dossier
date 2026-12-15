import { AnalyzedTicket, JiraUser, ProjectedBackupWorkload } from '../types';

export const DEFAULT_OVERLOAD_WIP_THRESHOLD = 6;

export const DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD = 3;

function extractBaselineWipByAccount(tickets: AnalyzedTicket[]): Record<string, number> {
  const wip: Record<string, number> = {};
  for (const ticket of tickets) {
    for (const candidate of ticket.recommendedReplacements) {
      if (candidate.currentWip !== undefined && wip[candidate.accountId] === undefined) {
        wip[candidate.accountId] = candidate.currentWip;
      }
    }
  }
  return wip;
}

/**
 * Computes projected open WIP and overload warnings per backup owner based on the
 * manager's current preview selections.
 */
export function computeProjectedWorkloads(
  tickets: AnalyzedTicket[],
  assignments: Record<string, string>,
  selectedKeys: Set<string> | string[],
  availableTeammates: JiraUser[],
  options?: {
    wipThreshold?: number;
    highRiskThreshold?: number;
    wipByAccountId?: Record<string, number>;
  }
): Record<string, ProjectedBackupWorkload> {
  const wipThreshold = options?.wipThreshold ?? DEFAULT_OVERLOAD_WIP_THRESHOLD;
  const highRiskThreshold = options?.highRiskThreshold ?? DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD;
  const selectedSet = selectedKeys instanceof Set ? selectedKeys : new Set(selectedKeys);
  const baselineWip = {
    ...extractBaselineWipByAccount(tickets),
    ...(options?.wipByAccountId ?? {}),
  };

  const nameById = new Map<string, string>();
  for (const teammate of availableTeammates) {
    nameById.set(teammate.accountId, teammate.displayName);
  }
  for (const ticket of tickets) {
    for (const c of ticket.recommendedReplacements) {
      if (!nameById.has(c.accountId)) {
        nameById.set(c.accountId, c.displayName);
      }
    }
  }

  const assignedCountById: Record<string, number> = {};
  const highRiskCountById: Record<string, number> = {};

  for (const ticket of tickets) {
    if (!selectedSet.has(ticket.issue.key)) continue;
    const assigneeId = assignments[ticket.issue.key];
    if (!assigneeId || assigneeId === ticket.issue.assignee?.accountId) continue;
    assignedCountById[assigneeId] = (assignedCountById[assigneeId] ?? 0) + 1;
    if (ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High') {
      highRiskCountById[assigneeId] = (highRiskCountById[assigneeId] ?? 0) + 1;
    }
  }

  const allIds = new Set<string>([
    ...availableTeammates.map((t) => t.accountId),
    ...Object.keys(assignedCountById),
  ]);

  const result: Record<string, ProjectedBackupWorkload> = {};
  for (const accountId of allIds) {
    const currentWip = baselineWip[accountId] ?? 0;
    const assignedCount = assignedCountById[accountId] ?? 0;
    const assignedHighRiskCount = highRiskCountById[accountId] ?? 0;
    const projectedWip = currentWip + assignedCount;
    const overloadReasons: string[] = [];

    if (assignedCount > 0) {
      if (projectedWip >= wipThreshold) {
        overloadReasons.push(`Projected WIP ${projectedWip} (≥ ${wipThreshold})`);
      }
      if (assignedHighRiskCount >= highRiskThreshold) {
        overloadReasons.push(
          `${assignedHighRiskCount} new Critical/High ticket${assignedHighRiskCount === 1 ? '' : 's'} (≥ ${highRiskThreshold})`
        );
      }
    }

    result[accountId] = {
      accountId,
      displayName: nameById.get(accountId) ?? accountId,
      currentWip,
      assignedCount,
      assignedHighRiskCount,
      projectedWip,
      isOverloaded: overloadReasons.length > 0,
      overloadReasons,
    };
  }

  return result;
}

/**
 * Greedily distributes selected tickets across qualified backup candidates to minimize
 * peak projected WIP and high-risk concentration while favoring familiarity score.
 */
export function autoBalanceAssignments(
  tickets: AnalyzedTicket[],
  selectedKeys: Set<string> | string[],
  availableTeammates: JiraUser[],
  wipByAccountId?: Record<string, number>,
  excludedAccountIds?: ReadonlySet<string> | string[]
): Record<string, string> {
  const selectedSet = selectedKeys instanceof Set ? selectedKeys : new Set(selectedKeys);
  const excludedSet =
    excludedAccountIds instanceof Set
      ? excludedAccountIds
      : new Set(excludedAccountIds ?? []);
  const selectedTickets = tickets
    .filter((t) => selectedSet.has(t.issue.key))
    .sort((a, b) => b.riskScore - a.riskScore || a.issue.key.localeCompare(b.issue.key));

  const baselineWip = {
    ...extractBaselineWipByAccount(tickets),
    ...(wipByAccountId ?? {}),
  };
  const runningWip: Record<string, number> = { ...baselineWip };
  const runningHighRisk: Record<string, number> = {};
  for (const teammate of availableTeammates) {
    if (runningWip[teammate.accountId] === undefined) {
      runningWip[teammate.accountId] = 0;
    }
    runningHighRisk[teammate.accountId] = 0;
  }

  const balanced: Record<string, string> = {};

  for (const ticket of selectedTickets) {
    const isHighRisk = ticket.riskLevel === 'Critical' || ticket.riskLevel === 'High';
    const candidates = ticket.recommendedReplacements.filter(
      (c) => !c.onActiveLeave && !excludedSet.has(c.accountId)
    );

    if (candidates.length === 0) continue;

    let best = candidates[0];
    let bestEffective = -Infinity;

    for (const candidate of candidates) {
      const wip = runningWip[candidate.accountId] ?? 0;
      const highRisk = runningHighRisk[candidate.accountId] ?? 0;
      const effective = candidate.score - wip * 3 - (isHighRisk ? highRisk * 4 : 0);

      if (
        effective > bestEffective ||
        (effective === bestEffective &&
          (wip < (runningWip[best.accountId] ?? 0) ||
            (wip === (runningWip[best.accountId] ?? 0) &&
              (candidate.score > best.score ||
                (candidate.score === best.score &&
                  candidate.accountId.localeCompare(best.accountId) < 0)))))
      ) {
        best = candidate;
        bestEffective = effective;
      }
    }

    balanced[ticket.issue.key] = best.accountId;
    if (best.accountId === ticket.issue.assignee?.accountId) continue;
    runningWip[best.accountId] = (runningWip[best.accountId] ?? 0) + 1;
    if (isHighRisk) {
      runningHighRisk[best.accountId] = (runningHighRisk[best.accountId] ?? 0) + 1;
    }
  }

  return balanced;
}
