import { kvs } from '@forge/kvs';
import { canAdministerProject, getProjectId } from '../jiraClient';
import { assertSafeKey, mapWithConcurrency, normalizeProjectKey } from '../queryUtils';
import { validThresholds, DEFAULT_URGENCY_DAYS, DEFAULT_OVERLOAD_WIP_THRESHOLD } from '../scoring';
import type { JiraIssueSnapshot, RiskThresholds } from '../types';

const defaults = { urgencyDays: DEFAULT_URGENCY_DAYS, wipThreshold: DEFAULT_OVERLOAD_WIP_THRESHOLD };
const storageKey = (id: string) => 'risk-thresholds:project:' + id;

export async function readThresholds(project: string, projectId?: string): Promise<RiskThresholds> {
  const key = storageKey(projectId || await getProjectId(project));
  const saved = await kvs.get<RiskThresholds>(key);
  if (saved) return saved;

  const legacy = await kvs.get<RiskThresholds>('risk-thresholds:' + normalizeProjectKey(project));
  if (!legacy) return defaults;
  // A simultaneous admin update must win over a first-read migration.
  try {
    await kvs.set(key, legacy, { keyPolicy: 'FAIL_IF_EXISTS' });
    return legacy;
  } catch (error) {
    const current = await kvs.get<RiskThresholds>(key);
    if (current) return current;
    throw error;
  }
}

export async function thresholdsByProject(issues: JiraIssueSnapshot[]) {
  const projects = new Map(issues.filter(issue => issue.projectKey).map(issue => [issue.projectKey, issue.projectId]));
  return new Map(await mapWithConcurrency([...projects], 4, async ([project, id]) =>
    [project, await readThresholds(project, id)] as const
  ));
}

export async function projectThresholds(project: string, update?: RiskThresholds) {
  const projectKey = assertSafeKey(normalizeProjectKey(project) ?? '', 'project key');
  if (!await canAdministerProject(projectKey)) throw new Error('Project administrator permission required.');
  if (update === undefined) return readThresholds(projectKey);
  const { urgencyDays, wipThreshold } = update;
  if (!validThresholds({ urgencyDays, wipThreshold })) {
    throw new Error('Enter whole numbers from 1–90 days and 1–100 issues.');
  }
  await kvs.set(storageKey(await getProjectId(projectKey)), { urgencyDays, wipThreshold });
  return { urgencyDays, wipThreshold };
}
