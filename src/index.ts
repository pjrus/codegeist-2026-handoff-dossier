import Resolver from '@forge/resolver';
import {
  analyzeTeamBusFactor,
  analyzeUserHandoff,
  createContinuityGapMitigationTask,
  executeBatchHandoff,
  getStudioBootstrapData,
  getTicketContinuityBrief,
  getWelcomeBackDiff,
  listHandoffHistory,
  reclaimHandoffTickets,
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

resolver.define('getTeamBusFactor', async (req) => {
  const payload = (req.payload ?? {}) as { projectKey?: string };
  return analyzeTeamBusFactor(payload.projectKey);
});

resolver.define('createContinuityGapTask', async (req) => {
  const payload = req.payload as CreateContinuityGapTaskInput;
  return createContinuityGapMitigationTask(payload);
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
