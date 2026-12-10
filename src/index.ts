import Resolver from '@forge/resolver';
import {
  analyzeUserHandoff,
  executeBatchHandoff,
  getStudioBootstrapData,
  listHandoffHistory,
} from './engine/handoffService';
import { ExecuteHandoffInput } from './engine/types';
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
  getTicketContinuityBriefAction,
  publishHandoffDossierAction,
} from './rovo/actions';
