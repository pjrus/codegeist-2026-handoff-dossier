import { kvs } from '@forge/kvs';
import { canAdministerProject } from '../jiraClient';
import { assertSafeKey, mapWithConcurrency, normalizeProjectKey } from '../queryUtils';
import { validThresholds, DEFAULT_URGENCY_DAYS, DEFAULT_OVERLOAD_WIP_THRESHOLD } from '../scoring';
import type { RiskThresholds } from '../types';

const defaults = { urgencyDays: DEFAULT_URGENCY_DAYS, wipThreshold: DEFAULT_OVERLOAD_WIP_THRESHOLD };

function storageKey(project: string) {
  return 'risk-thresholds:' + assertSafeKey(normalizeProjectKey(project) ?? '', 'project key');
}

export async function readThresholds(project: string): Promise<RiskThresholds> {
  return (await kvs.get<RiskThresholds>(storageKey(project))) ?? defaults;
}

export async function thresholdsByProject(issues: { projectKey: string }[]) {
  const projects = [...new Set(issues.map(issue => issue.projectKey).filter(Boolean))];
  return new Map(await mapWithConcurrency(projects, 4, async project =>
    [project, await readThresholds(project)] as const
  ));
}

export async function projectThresholds(project: string, update?: RiskThresholds) {
  const key = storageKey(project);
  if (!await canAdministerProject(project)) throw new Error('Project administrator permission required.');
  if (update === undefined) return readThresholds(project);
  const { urgencyDays, wipThreshold } = update;
  if (!validThresholds({ urgencyDays, wipThreshold })) {
    throw new Error('Enter whole numbers from 1–90 days and 1–100 issues.');
  }
  await kvs.set(key, { urgencyDays, wipThreshold });
  return { urgencyDays, wipThreshold };
}
