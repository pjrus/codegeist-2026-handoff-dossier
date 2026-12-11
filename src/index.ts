import Resolver from '@forge/resolver';
import { listConfluencePagesBySpaceKey } from './engine/confluenceClient';
import { listAssignableUsers } from './engine/jiraClient';
import {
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
  listHandoffHistory,
  nudgeOwnerForTicketDoc,
  reclaimHandoffTickets,
  rollbackHandoffPlan,
} from './engine/handoffService';
import { CreateContinuityGapTaskInput, ExecuteHandoffInput } from './engine/types';
import { seedSampleHandoffScenario } from './seeder/sampleScenario';

const resolver = new Resolver();

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} is required.`);
  }
  return value.trim();
}

resolver.define('getBootstrap', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return getStudioBootstrapData(payload.projectKey);
});

resolver.define('listUsers', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return listAssignableUsers(payload.projectKey?.trim() || undefined);
});

resolver.define('analyzeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { accountId?: string; projectKey?: string };
  return analyzeUserHandoff(payload.accountId ?? 'current', payload.projectKey);
});

resolver.define('executeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as Partial<ExecuteHandoffInput>;
  if (!Array.isArray(payload.assignments) || payload.assignments.length === 0) {
    throw new Error('assignments must be a non-empty list of ticket selections.');
  }
  return executeBatchHandoff({
    ...payload,
    outgoingAccountId: payload.outgoingAccountId?.trim() || 'current',
    assignments: payload.assignments,
  });
});

resolver.define('executeSingleHandoff', async (req) => {
  const payload = (req.payload ?? {}) as {
    issueKey?: string;
    newAssigneeAccountId?: string;
    newAssigneeDisplayName?: string;
    handoffNotes?: string;
  };
  return executeSingleTicketHandoff({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    newAssigneeAccountId: requireString(payload.newAssigneeAccountId, 'newAssigneeAccountId'),
    newAssigneeDisplayName: payload.newAssigneeDisplayName,
    handoffNotes: payload.handoffNotes,
  });
});

resolver.define('getHistory', async (req) => {
  const payload = (req.payload ?? {}) as { limit?: number };
  return listHandoffHistory(payload.limit ?? 15);
});

resolver.define('getTicketBrief', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; includeRecommendations?: boolean };
  return getTicketContinuityBrief(requireString(payload.issueKey, 'issueKey'), {
    includeRecommendations: payload.includeRecommendations,
  });
});

resolver.define('getWelcomeBackDiff', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string };
  return getWelcomeBackDiff(payload.planId);
});

resolver.define('reclaimTickets', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string; issueKeys?: string[] };
  return reclaimHandoffTickets({
    planId: requireString(payload.planId, 'planId'),
    issueKeys: Array.isArray(payload.issueKeys) ? payload.issueKeys : undefined,
  });
});

resolver.define('acknowledgeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; planId?: string };
  return acknowledgeTicketHandoff({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    planId: payload.planId?.trim() || undefined,
  });
});

resolver.define('rollbackHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string };
  return rollbackHandoffPlan(requireString(payload.planId, 'planId'));
});

resolver.define('getTeamBusFactor', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return analyzeTeamBusFactor(payload.projectKey);
});

resolver.define('createContinuityGapTask', async (req) => {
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

resolver.define('listSpacePages', async (req) => {
  const payload = (req.payload ?? {}) as { spaceKey?: string };
  return listConfluencePagesBySpaceKey(payload.spaceKey);
});

resolver.define('draftAndLinkRunbook', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; spaceId?: string };
  return draftAndLinkRunbookForTicket({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    spaceId: requireString(payload.spaceId, 'spaceId'),
  });
});

resolver.define('bulkDraftRunbooks', async (req) => {
  const payload = (req.payload ?? {}) as { issueKeys?: string[]; spaceId?: string };
  if (!Array.isArray(payload.issueKeys) || payload.issueKeys.length === 0) {
    throw new Error('issueKeys must be a non-empty list.');
  }
  return bulkDraftAndLinkRunbooks({
    issueKeys: payload.issueKeys,
    spaceId: requireString(payload.spaceId, 'spaceId'),
  });
});

resolver.define('linkExistingDoc', async (req) => {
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

resolver.define('nudgeOwnerForDoc', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; outgoingDisplayName?: string };
  return nudgeOwnerForTicketDoc({
    issueKey: requireString(payload.issueKey, 'issueKey'),
    outgoingDisplayName: requireString(payload.outgoingDisplayName, 'outgoingDisplayName'),
  });
});

resolver.define('assignBackupDocReview', async (req) => {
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

resolver.define('getConfluencePageContinuity', async (req) => {
  const payload = (req.payload ?? {}) as { pageId?: string };
  return getConfluencePageContinuity(requireString(payload.pageId, 'pageId'));
});

resolver.define('seedSampleScenario', async (req) => {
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

export { onTwgConnectionChangeHandler } from './engine/twgClient';
