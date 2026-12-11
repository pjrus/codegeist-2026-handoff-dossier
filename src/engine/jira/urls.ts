import api, { getAppContext, route } from '@forge/api';

export async function getSiteBaseUrl(): Promise<string | undefined> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = (await res.json()) as { baseUrl?: string };
      if (typeof data.baseUrl === 'string' && /^https?:\/\//i.test(data.baseUrl)) {
        return data.baseUrl.replace(/\/+$/, '');
      }
    }
  } catch {
    // Fall through
  }
  return undefined;
}

export function getStudioUrl(siteBaseUrl?: string): string | undefined {
  if (!siteBaseUrl) return undefined;
  try {
    const { appAri, environmentAri } = getAppContext();
    return `${siteBaseUrl}/jira/apps/${appAri.appId}/${environmentAri.environmentId}`;
  } catch {
    return undefined;
  }
}

export async function resolveAbsoluteSiteUrl(
  url: string,
  knownBaseUrl?: string
): Promise<string> {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = knownBaseUrl?.replace(/\/+$/, '') || (await getSiteBaseUrl());
  if (base) {
    return `${base}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  }
  return trimmed;
}
