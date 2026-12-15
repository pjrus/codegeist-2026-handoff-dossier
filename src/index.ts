import Resolver from '@forge/resolver';
import { requireActiveLicense } from './license';
import { listConfluencePagesBySpaceKey } from './engine/confluenceClient';
import { listAssignableUsers } from './engine/jiraClient';
import {
  getContinuityDashboard,
  projectThresholds,
  acknowledgeTicketHandoff,
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  assignBackupDocReview,
  bulkDraftAndLinkRunbooks,
  createContinuityGapMitigationTask,
  draftAndLinkRunbookForTicket,
  executeBatchHandoff,
  executeSingleTicketHandoff,
  getConfluencePageContinuity,
  getStudioBootstrapData,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  linkExistingDocToTicket,
  listPendingHandoffs,
  listHandoffHistory,
  nudgeOwnerForTicketDoc,
  reclaimHandoffTickets,
  rollbackHandoffPlan,
  resumeHandoffSummary,
} from './engine/handoffService';
import { CreateContinuityGapTaskInput, ExecuteHandoffInput } from './engine/types';
import { seedSampleHandoffScenario } from './seeder/sampleScenario';

const resolver = new Resolver();

function defineLicensed(key: string, handler: Parameters<Resolver['define']>[1]) {
  resolver.define(key, async (request) => {
    requireActiveLicense(request.context);
    return handler(request);
  });
}

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} is required.`);
  }
  return value.trim();
}

function handoffNotes(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 4000) {
    throw new Error('Handoff notes must be 4,000 characters or fewer.');
  }
  return value.trim() || undefined;
}

defineLicensed('getContinuityDashboard', ({ payload }) => {
  const input = (payload ?? {}) as { projectKey?: unknown; planId?: unknown };
  const projectKey =
    typeof input.projectKey === 'string' && input.projectKey.trim()
      ? input.projectKey.trim()
      : undefined;
  const planId =
    typeof input.planId === 'string' && input.planId.trim() ? input.planId.trim() : undefined;
  return getContinuityDashboard(projectKey || planId ? { projectKey, planId } : undefined);
});

defineLicensed('projectThresholds', ({ payload }) =>
  projectThresholds(requireString(payload?.projectKey, 'Project key'), payload?.update)
);

defineLicensed('getBootstrap', async (req) => {
  const payload = (req.payload ?? {}) as {
    projectKey?: string; draftId?: string; dossierPlanId?: string; dossierDraftId?: string;
  };
  return getStudioBootstrapData(payload.projectKey, payload.draftId, payload.dossierPlanId, payload.dossierDraftId);
});

defineLicensed('listUsers', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return listAssignableUsers(payload.projectKey?.trim() || undefined);
});

defineLicensed('analyzeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { accountId?: string; projectKey?: string; reconcileIssues?: unknown };
  const reconcileIssues = Array.isArray(payload.reconcileIssues)
    ? payload.reconcileIssues.filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 50)
    : undefined;
  return analyzeUserHandoff(payload.accountId ?? 'current', payload.projectKey, reconcileIssues);
});

defineLicensed('executeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as Partial<ExecuteHandoffInput>;
  if (!Array.isArray(payload.assignments) || payload.assignments.length === 0) {
    throw new Error('assignments must be a non-empty list of ticket selections.');
  }
  if (payload.assignments.length > 40) {
    throw new Error('Select up to 40 issues per handoff.');
  }
  const assignments = payload.assignments.map((selection) => ({
    issueKey: requireString(selection?.issueKey, 'issueKey'),
    newAssigneeAccountId: requireString(selection?.newAssigneeAccountId, 'newAssigneeAccountId'),
    expectedAssigneeAccountId: selection.expectedAssigneeAccountId === null
      ? null
      : requireString(selection.expectedAssigneeAccountId, 'expectedAssigneeAccountId'),
  }));
  return executeBatchHandoff({
    ...payload,
    outgoingAccountId: payload.outgoingAccountId?.trim() || 'current',
    assignments,
    handoffNotes: handoffNotes(payload.handoffNotes),
  });
});

defineLicensed('getPendingHandoffs', ({ payload }) =>
  listPendingHandoffs(payload?.cursor === undefined ? undefined : requireString(payload.cursor, 'cursor'))
);

defineLicensed('resumeHandoff', ({ payload }) =>
  resumeHandoffSummary(requireString(payload?.planId, 'planId'))
);

defineLicensed('executeSingleHandoff', async (req) => {
  const payload = (req.payload ?? {}) as {
    issueKey?: string;
    newAssigneeAccountId?: string;
    expectedAssigneeAccountId?: string | null;
    handoffNotes?: string;
    leaveStartDate?: string;
    returnDate?: string;
  };
  return executeSingleTicketHandoff({
    leaveStartDate: payload.leaveStartDate,
    returnDate: payload.returnDate,
    issueKey: requireString(payload.issueKey, 'issueKey'),
    newAssigneeAccountId: requireString(payload.newAssigneeAccountId, 'newAssigneeAccountId'),
    expectedAssigneeAccountId: payload.expectedAssigneeAccountId === null
      ? null
      : requireString(payload.expectedAssigneeAccountId, 'expectedAssigneeAccountId'),
    handoffNotes: handoffNotes(payload.handoffNotes),
  });
});

defineLicensed('getHistory', async (req) => {
  const payload = (req.payload ?? {}) as { limit?: number };
  return listHandoffHistory(payload.limit ?? 15);
});

defineLicensed('getTicketBrief', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; includeRecommendations?: boolean };
  return getTicketContinuityBrief(requireString(payload.issueKey, 'issueKey'), {
    includeRecommendations: payload.includeRecommendations,
  });
});

defineLicensed('getWelcomeBackDiff', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string };
  return getWelcomeBackDiff(payload.planId);
});

defineLicensed('reclaimTickets', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string; issueKeys?: unknown };
  const planId = requireString(payload.planId, 'planId');
  if (!Array.isArray(payload.issueKeys)) {
    throw new Error('Submit the list of issue keys from the Welcome Back preview.');
  }
  return reclaimHandoffTickets({
    planId,
    issueKeys: payload.issueKeys.map((key) => requireString(key, 'issueKey')),
  });
});

defineLicensed('acknowledgeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; planId?: string };
  return acknowledgeTicketHandoff({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    planId: payload.planId?.trim() || undefined,
  });
});

defineLicensed('rollbackHandoff', async (req) => {
  const planId = requireString(req.payload?.planId, 'planId');
  const keys: unknown = req.payload?.issueKeys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 40) {
    throw new Error('Confirm 1–40 issue keys before rollback.');
  }
  return rollbackHandoffPlan(planId, keys.map(key => requireString(key, 'issueKey')));
});

defineLicensed('getTeamBusFactor', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return analyzeTeamBusFactor(payload.projectKey);
});

defineLicensed('createContinuityGapTask', async (req) => {
  const payload = (req.payload ?? {}) as Partial<CreateContinuityGapTaskInput>;
  return createContinuityGapMitigationTask({
    projectKey: requireString(payload.projectKey, 'projectKey'),
    targetAccountId: requireString(payload.targetAccountId, 'targetAccountId'),
    targetDisplayName: requireString(payload.targetDisplayName, 'targetDisplayName'),
    assigneeAccountId: payload.assigneeAccountId?.trim() ?? '',
    summary: requireString(payload.summary, 'summary'),
    undocumentedTicketKeys: Array.isArray(payload.undocumentedTicketKeys)
      ? payload.undocumentedTicketKeys
      : [],
    soloDocTitles: Array.isArray(payload.soloDocTitles) ? payload.soloDocTitles : [],
    notes: payload.notes,
  });
});

defineLicensed('listSpacePages', async (req) => {
  const payload = (req.payload ?? {}) as { spaceKey?: string };
  return listConfluencePagesBySpaceKey(payload.spaceKey);
});

defineLicensed('draftAndLinkRunbook', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; spaceId?: string };
  return draftAndLinkRunbookForTicket({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    spaceId: requireString(payload.spaceId, 'spaceId'),
  });
});

defineLicensed('bulkDraftRunbooks', async (req) => {
  const payload = (req.payload ?? {}) as { issueKeys?: string[]; spaceId?: string };
  if (!Array.isArray(payload.issueKeys) || payload.issueKeys.length === 0) {
    throw new Error('issueKeys must be a non-empty list.');
  }
  return bulkDraftAndLinkRunbooks({
    issueKeys: payload.issueKeys,
    spaceId: requireString(payload.spaceId, 'spaceId'),
  });
});

defineLicensed('linkExistingDoc', async (req) => {
  const payload = (req.payload ?? {}) as {
    issueKey?: string;
    pageId?: string;
    pageTitle?: string;
    pageUrl?: string;
  };
  return linkExistingDocToTicket({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    pageId: requireString(payload.pageId, 'pageId'),
    pageTitle: requireString(payload.pageTitle, 'pageTitle'),
    pageUrl: payload.pageUrl?.trim() ?? '',
  });
});

defineLicensed('nudgeOwnerForDoc', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; outgoingDisplayName?: string };
  return nudgeOwnerForTicketDoc({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    outgoingDisplayName: requireString(payload.outgoingDisplayName, 'outgoingDisplayName'),
  });
});

defineLicensed('assignBackupDocReview', async (req) => {
  const payload = (req.payload ?? {}) as {
    projectKey?: string;
    pageId?: string;
    pageTitle?: string;
    pageUrl?: string;
    assigneeAccountId?: string;
    outgoingDisplayName?: string;
    notes?: string;
  };
  return assignBackupDocReview({
    projectKey: requireString(payload.projectKey, 'projectKey'),
    pageId: requireString(payload.pageId, 'pageId'),
    pageTitle: requireString(payload.pageTitle, 'pageTitle'),
    pageUrl: payload.pageUrl?.trim() ?? '',
    assigneeAccountId: requireString(payload.assigneeAccountId, 'assigneeAccountId'),
    outgoingDisplayName: requireString(payload.outgoingDisplayName, 'outgoingDisplayName'),
    notes: payload.notes,
  });
});

defineLicensed('getConfluencePageContinuity', async (req) => {
  const payload = (req.payload ?? {}) as { pageId?: string };
  return getConfluencePageContinuity(requireString(payload.pageId, 'pageId'));
});

defineLicensed('seedSampleScenario', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string; spaceId?: string };
  return seedSampleHandoffScenario({
    projectKey: requireString(payload.projectKey, 'projectKey'),
    spaceId: payload.spaceId?.trim() || undefined,
  });
});

export const handler = resolver.getDefinitions();

export {
  analyzeUserHandoffAction,
  executeTicketHandoffAction,
  getHandoffHistoryAction,
  getTeamBusFactorAction,
  getTicketContinuityBriefAction,
  getWelcomeBackBriefAction,
  publishHandoffDossierAction,
} from './rovo/actions';

export { onTwgConnectionChangeHandler, runTwgSyncTask } from './engine/twgClient';
