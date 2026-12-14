import { thresholdsByProject } from './handoff/thresholds';
import { createHash, randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { fetchConfluencePagesForUser } from './confluenceClient';
import { withHandoffLock } from './historyStore';
import {
  createContinuityGapJiraTask,
  fetchOpenIssuesForProject,
  findContinuityGapTaskByRequest,
  findOpenContinuityGapTask,
  getCurrentUser,
  listAssignableUsers,
  assignableUsersByProject,
} from './jiraClient';
import { assertSafeKey, jiraRejectedWrite, mapWithConcurrency, normalizeProjectKey } from './queryUtils';
import {
  computeRiskScore,
  computeTeamResilienceScore,
  computeWalkAwayRiskScore,
  hasTribalKnowledgeGap,
  isSoloMaintainedBy,
  rankTeamMemberBackup,
  STRONG_BACKUP_SCORE_THRESHOLD,
} from './scoring';
import {
  BusFactorMemberRow,
  CreateContinuityGapTaskInput,
  CreateContinuityGapTaskResult,
  JiraIssueSnapshot,
  JiraUser,
  TeamBusFactorReport,
} from './types';

/**
 * Proactive Bus Factor Radar: scans open Jira issues across a project (or site),
 * inspects solo-maintained Confluence pages for active owners (capped for speed),
 * and computes deterministic Walk-Away Risk Scores per teammate + Unassigned bucket.
 */
export async function analyzeTeamBusFactor(projectKey?: string): Promise<TeamBusFactorReport> {
  const normalizedProjectKey = normalizeProjectKey(projectKey);
  const [currentUser, teammates, projectScan] = await Promise.all([
    getCurrentUser(),
    listAssignableUsers(normalizedProjectKey),
    fetchOpenIssuesForProject(normalizedProjectKey, 80),
  ]);
  const {
    issues: projectIssues,
    truncated: issuesTruncated,
    docsTruncated,
  } = projectScan;

  const thresholds = await thresholdsByProject(projectIssues);
  const now = new Date();
  const highRisk = new Set(projectIssues.filter(issue => {
    const { riskLevel } = computeRiskScore(issue, issue.remoteConfluencePageIds.length, now,
      thresholds.get(issue.projectKey)?.urgencyDays);
    return riskLevel === 'Critical' || riskLevel === 'High';
  }));

  const userMap = new Map<string, JiraUser>();
  userMap.set(currentUser.accountId, currentUser);
  for (const t of teammates) {
    if (t.accountId) userMap.set(t.accountId, t);
  }
  for (const issue of projectIssues) {
    if (issue.assignee?.accountId && !userMap.has(issue.assignee.accountId)) {
      userMap.set(issue.assignee.accountId, issue.assignee);
    }
  }

  // Group open issues by assignee (and track Unassigned separately)
  const issuesByUser = new Map<string, JiraIssueSnapshot[]>();
  const unassignedIssues: JiraIssueSnapshot[] = [];
  const wipByAccountId: Record<string, number> = {};

  for (const issue of projectIssues) {
    const assigneeId = issue.assignee?.accountId;
    if (!assigneeId) {
      unassignedIssues.push(issue);
      continue;
    }
    wipByAccountId[assigneeId] = (wipByAccountId[assigneeId] ?? 0) + 1;
    const list = issuesByUser.get(assigneeId) ?? [];
    list.push(issue);
    issuesByUser.set(assigneeId, list);
  }

  // Scan top 12 assignable users (prioritizing those with open tickets first)
  const membersTruncated = userMap.size > 12;
  const sortedUsers = Array.from(userMap.values())
    .sort((a, b) => (issuesByUser.get(b.accountId)?.length ?? 0) - (issuesByUser.get(a.accountId)?.length ?? 0))
    .slice(0, 12);

  const totalProjectTickets = projectIssues.length;
  const projects = new Set(sortedUsers.flatMap(user =>
    (issuesByUser.get(user.accountId) ?? []).map(issue => issue.projectKey)));
  const eligibleByProject = await assignableUsersByProject(projects, normalizedProjectKey, teammates);

  // Fetch Confluence solo-doc counts for all scanned users (up to 12) with bounded concurrency,
  // short-circuiting immediately if Confluence is unavailable on this tenant.
  const confluenceUserIds = Array.from(new Set(sortedUsers.map((u) => u.accountId)));
  const confluenceResults = new Map<string, { soloDocTitles: string[] }>();
  let accessDenied = false;
  let confluencePartial = false;

  await mapWithConcurrency(confluenceUserIds, 4, async (accountId) => {
    if (accessDenied) {
      confluenceResults.set(accountId, { soloDocTitles: [] });
      return;
    }
    try {
      const res = await fetchConfluencePagesForUser(accountId);
      if (!res.available) {
        accessDenied ||= Boolean(res.accessDenied);
        confluencePartial = true;
        confluenceResults.set(accountId, { soloDocTitles: [] });
        return;
      }
      confluencePartial ||= Boolean(res.truncated);
      const soloDocs = res.pages.filter((page) => isSoloMaintainedBy(page, accountId));
      confluenceResults.set(accountId, {
        soloDocTitles: soloDocs.map((d) => d.title),
      });
    } catch {
      confluencePartial = true;
      confluenceResults.set(accountId, { soloDocTitles: [] });
    }
  });

  const members: BusFactorMemberRow[] = sortedUsers.map((user) => {
    const ownedIssues = issuesByUser.get(user.accountId) ?? [];
    let criticalOrHighCount = 0;
    let blockedOrBlockingCount = 0;
    const undocumentedTicketKeys: string[] = [];

    for (const issue of ownedIssues) {
      if (highRisk.has(issue)) {
        criticalOrHighCount += 1;
      }
      if (issue.links.some((l) => l.isBlocker)) {
        blockedOrBlockingCount += 1;
      }
      if (hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)) {
        undocumentedTicketKeys.push(issue.key);
      }
    }

    const soloDocTitles = confluenceResults.get(user.accountId)?.soloDocTitles ?? [];

    // Estimate top backup across ALL of the teammate's owned issues + WIP balance
    const ownedProjects = [...new Set(ownedIssues.map(issue => issue.projectKey))];
    let assignableTeammates = eligibleByProject.get(ownedProjects[0]) ?? [];
    for (const key of ownedProjects.slice(1)) {
      const eligible = new Set(eligibleByProject.get(key)?.map(user => user.accountId));
      assignableTeammates = assignableTeammates.filter(candidate => eligible.has(candidate.accountId));
    }
    const topBackup = rankTeamMemberBackup(
      ownedIssues,
      assignableTeammates,
      wipByAccountId,
      user.accountId
    );

    const hasStrongBackup = Boolean(topBackup && topBackup.score >= STRONG_BACKUP_SCORE_THRESHOLD);
    const shareOfProjectTickets =
      totalProjectTickets > 0 ? ownedIssues.length / totalProjectTickets : 0;

    const { walkAwayRiskScore, status, riskDrivers, riskBreakdown } = computeWalkAwayRiskScore({
      openTicketCount: ownedIssues.length,
      criticalOrHighCount,
      blockedOrBlockingCount,
      undocumentedTicketCount: undocumentedTicketKeys.length,
      soloMaintainedDocCount: soloDocTitles.length,
      hasStrongBackup,
      shareOfProjectTickets,
      totalProjectTickets,
    });

    return {
      accountId: user.accountId,
      displayName: user.displayName,
      walkAwayRiskScore,
      status,
      openTicketCount: ownedIssues.length,
      criticalOrHighCount,
      blockedOrBlockingCount,
      undocumentedTicketCount: undocumentedTicketKeys.length,
      soloMaintainedDocCount: soloDocTitles.length,
      undocumentedTicketKeys,
      soloDocTitles,
      topBackup,
      riskDrivers,
      riskBreakdown,
    };
  });

  // Add an Unassigned high-risk bucket if any unassigned issues exist
  let unassignedHighRiskCount = 0;
  if (unassignedIssues.length > 0) {
    let blockedCount = 0;
    const undocKeys: string[] = [];
    for (const issue of unassignedIssues) {
      if (highRisk.has(issue)) {
        unassignedHighRiskCount += 1;
      }
      if (issue.links.some((l) => l.isBlocker)) blockedCount += 1;
      if (hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)) {
        undocKeys.push(issue.key);
      }
    }
    const { walkAwayRiskScore, status, riskDrivers, riskBreakdown } = computeWalkAwayRiskScore({
      openTicketCount: unassignedIssues.length,
      criticalOrHighCount: unassignedHighRiskCount,
      blockedOrBlockingCount: blockedCount,
      undocumentedTicketCount: undocKeys.length,
      soloMaintainedDocCount: 0,
      hasStrongBackup: false,
      shareOfProjectTickets:
        totalProjectTickets > 0 ? unassignedIssues.length / totalProjectTickets : 0,
      totalProjectTickets,
    });
    members.push({
      accountId: 'unassigned',
      displayName: 'Unassigned Queue',
      isUnassigned: true,
      walkAwayRiskScore,
      status,
      openTicketCount: unassignedIssues.length,
      criticalOrHighCount: unassignedHighRiskCount,
      blockedOrBlockingCount: blockedCount,
      undocumentedTicketCount: undocKeys.length,
      soloMaintainedDocCount: 0,
      undocumentedTicketKeys: undocKeys,
      soloDocTitles: [],
      riskDrivers: ['No owner assigned', ...riskDrivers],
      riskBreakdown: [{ label: 'Unassigned tickets with no owner', points: 0 }, ...riskBreakdown],
    });
  }

  members.sort((a, b) => b.walkAwayRiskScore - a.walkAwayRiskScore);

  const nonUnassignedMembers = members.filter((m) => !m.isUnassigned);
  const owners = new Set(issuesByUser.keys());
  for (const member of nonUnassignedMembers) {
    if (member.soloMaintainedDocCount) owners.add(member.accountId);
  }
  const singleUserConcentration = owners.size === 1 && unassignedIssues.length === 0;

  const teamResilienceScore = computeTeamResilienceScore(
    members.filter((m) => m.openTicketCount > 0 || m.soloMaintainedDocCount > 0).map((m) => m.walkAwayRiskScore)
  );

  return {
    generatedAt: new Date().toISOString(),
    projectKey: normalizedProjectKey,
    teamResilienceScore,
    scannedMemberCount: nonUnassignedMembers.length,
    criticalSpofCount: members.filter((m) => m.status === 'Critical SPOF').length,
    undocumentedHighRiskCount: [...highRisk].filter(issue =>
      hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)).length,
    totalUndocumentedTickets: projectIssues.filter(issue => hasTribalKnowledgeGap(issue, issue.remoteConfluencePageIds.length)).length,
    totalSoloDocs: members.reduce((sum, m) => sum + m.soloMaintainedDocCount, 0),
    unassignedHighRiskCount,
    singleUserConcentration,
    truncated: issuesTruncated || undefined,
    docsTruncated: docsTruncated || undefined,
    confluencePartial: confluencePartial || undefined,
    membersTruncated: membersTruncated || undefined,
    members,
  };
}

interface PendingMitigationRequest {
  requestLabel: string;
}

/** Creates a Jira mitigation task with one in-flight request per project and owner. */
export async function createContinuityGapMitigationTask(
  input: CreateContinuityGapTaskInput
): Promise<CreateContinuityGapTaskResult> {
  const projectKey = assertSafeKey(input.projectKey.toUpperCase(), 'Jira project key');
  const identity = JSON.stringify([projectKey, input.targetAccountId]);
  const taskKey = `baton:mitigation:${createHash('sha256').update(identity).digest('hex')}`;

  const rememberIssue = (id: number) => kvs.set(taskKey, id).catch(() => {
    // The pending request remains available for recovery if the receipt cannot be saved.
    console.warn('Baton: could not store a mitigation task receipt');
  });

  return withHandoffLock(taskKey, async () => {
    const saved = await kvs.get<number | PendingMitigationRequest>(taskKey);
    if (typeof saved === 'object') {
      const recovered = await findContinuityGapTaskByRequest(saved.requestLabel);
      if (!recovered || !Number.isSafeInteger(recovered.id) || recovered.id <= 0) {
        throw new Error(
          `Baton could not verify the earlier Jira request. Search Jira for the label ${saved.requestLabel} before retrying.`
        );
      }
      await rememberIssue(recovered.id);
      return {
        created: false,
        duplicateFound: true,
        issueKey: recovered.key,
        summary: recovered.summary,
        message: `Recovered the earlier continuity task (${recovered.key}) for ${input.targetDisplayName}.`,
      };
    }

    const existing = await findOpenContinuityGapTask(projectKey, input.targetAccountId, saved);
    if (existing) {
      return {
        created: false,
        duplicateFound: true,
        issueKey: existing.key,
        summary: existing.summary,
        message: `An open continuity mitigation task already exists (${existing.key}) for ${input.targetDisplayName}.`,
      };
    }

    const descriptionLines: string[] = [
      `Proactive Bus Factor mitigation task created by Baton — Work Handoff & Continuity.`,
      `At-risk owner: ${input.targetDisplayName}`,
      '',
    ];

    if (input.undocumentedTicketKeys.length > 0) {
      descriptionLines.push(`- [ ] Document ${input.undocumentedTicketKeys.length} Jira issues.`);
    }

    if (input.soloDocTitles.length > 0) {
      descriptionLines.push(`- [ ] Assign a backup editor for ${input.soloDocTitles.length} Confluence pages.`);
    }
    descriptionLines.push('Open Jira → Apps → Baton Handoff Studio and run Team Bus Factor to see the work available to you.', '');

    if (input.notes && input.notes.trim().length > 0) {
      descriptionLines.push(`Manager Notes: ${input.notes.trim()}`);
    }

    const requestLabel = `baton-request-${randomUUID()}`;
    // Arm recovery before Jira receives the POST. An uncertain response must retain this marker.
    await kvs.set(taskKey, { requestLabel });
    const created = await createContinuityGapJiraTask({
      projectKey,
      targetAccountId: input.targetAccountId,
      assigneeAccountId: input.assigneeAccountId,
      summary: input.summary,
      descriptionLines,
      requestLabel,
    }).catch(async (error: unknown) => {
      if (jiraRejectedWrite(error) || (error as { status?: number } | null)?.status === 429) {
        if (saved === undefined) await kvs.delete(taskKey);
        else await kvs.set(taskKey, saved);
        throw error;
      }
      throw new Error(
        `Baton could not confirm task creation. Search Jira for the label ${requestLabel}, then retry to recover the task.`,
        { cause: error },
      );
    });

    await rememberIssue(created.id);
    return {
      created: true,
      duplicateFound: false,
      issueKey: created.key,
      summary: input.summary,
      message: `Created ${created.key} to close continuity gaps for ${input.targetDisplayName}.`,
    };
  });
}
