import Resolver from '@forge/resolver';
import { listConfluencePagesBySpaceKey } from './engine/confluenceClient';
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

resolver.define('getBootstrap', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return getStudioBootstrapData(payload.projectKey);
});

resolver.define('analyzeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { accountId?: string; projectKey?: string };
  return analyzeUserHandoff(payload.accountId ?? 'current', payload.projectKey);
});

resolver.define('executeHandoff', async (req) => {
  const payload = req.payload as ExecuteHandoffInput;
  return executeBatchHandoff(payload);
});

resolver.define('executeSingleHandoff', async (req) => {
  const payload = req.payload as {
    issueKey: string;
    newAssigneeAccountId: string;
    newAssigneeDisplayName?: string;
    handoffNotes?: string;
  };
  return executeSingleTicketHandoff(payload);
});

resolver.define('getHistory', async (req) => {
  const payload = (req.payload ?? {}) as { limit?: number };
  return listHandoffHistory(payload.limit ?? 15);
});

resolver.define('getTicketBrief', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey: string };
  return getTicketContinuityBrief(payload.issueKey);
});

resolver.define('getWelcomeBackDiff', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string };
  return getWelcomeBackDiff(payload.planId);
});

resolver.define('reclaimTickets', async (req) => {
  const payload = (req.payload ?? {}) as { planId: string; issueKeys?: string[] };
  return reclaimHandoffTickets(payload);
});

resolver.define('acknowledgeHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { issueKey?: string; planId?: string };
  if (!payload.issueKey?.trim()) {
    throw new Error('issueKey is required to acknowledge a handoff.');
  }
  return acknowledgeTicketHandoff({
    issueKey: payload.issueKey.trim(),
    planId: payload.planId?.trim() || undefined,
  });
});

resolver.define('rollbackHandoff', async (req) => {
  const payload = (req.payload ?? {}) as { planId?: string };
  if (!payload.planId?.trim()) {
    throw new Error('planId is required to roll back a handoff plan.');
  }
  return rollbackHandoffPlan(payload.planId.trim());
});

resolver.define('getTeamBusFactor', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return analyzeTeamBusFactor(payload.projectKey);
});

resolver.define('createContinuityGapTask', async (req) => {
  const payload = req.payload as CreateContinuityGapTaskInput;
  return createContinuityGapMitigationTask(payload);
});

resolver.define('listSpacePages', async (req) => {
  const payload = (req.payload ?? {}) as { spaceKey?: string };
  return listConfluencePagesBySpaceKey(payload.spaceKey);
});

resolver.define('draftAndLinkRunbook', async (req) => {
  const payload = req.payload as { issueKey: string; spaceId: string };
  return draftAndLinkRunbookForTicket(payload);
});

resolver.define('bulkDraftRunbooks', async (req) => {
  const payload = req.payload as { issueKeys: string[]; spaceId: string };
  return bulkDraftAndLinkRunbooks(payload);
});

resolver.define('linkExistingDoc', async (req) => {
  const payload = req.payload as {
    issueKey: string;
    pageId: string;
    pageTitle: string;
    pageUrl: string;
  };
  return linkExistingDocToTicket(payload);
});

resolver.define('nudgeOwnerForDoc', async (req) => {
  const payload = req.payload as { issueKey: string; outgoingDisplayName: string };
  return nudgeOwnerForTicketDoc(payload);
});

resolver.define('assignBackupDocReview', async (req) => {
  const payload = req.payload as {
    projectKey: string;
    pageId: string;
    pageTitle: string;
    pageUrl: string;
    assigneeAccountId: string;
    outgoingDisplayName: string;
    notes?: string;
  };
  return assignBackupDocReview(payload);
});

resolver.define('getConfluencePageContinuity', async (req) => {
  const payload = (req.payload ?? {}) as { pageId?: string };
  if (!payload.pageId) {
    throw new Error('pageId is required');
  }
  return getConfluencePageContinuity(payload.pageId);
});

resolver.define('seedSampleScenario', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey: string; spaceId?: string };
  return seedSampleHandoffScenario({
    projectKey: payload.projectKey,
    spaceId: payload.spaceId,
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
