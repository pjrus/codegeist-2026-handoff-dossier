/**
 * Normalizes a Jira issue key for case-insensitive comparisons and storage lookups.
 */
export function normalizeIssueKey(issueKey: string): string {
  return issueKey.trim().toUpperCase();
}

/**
 * Normalizes an optional Jira project key for case-insensitive comparisons and storage.
 */
export function normalizeProjectKey(projectKey?: string): string | undefined {
  const trimmed = projectKey?.trim();
  return trimmed ? trimmed.toUpperCase() : undefined;
}

/**
 * Safely coerces an untrusted pagination limit into [min, max], falling back to defaultLimit
 * when the value is missing, non-numeric, or non-finite (e.g. NaN / Infinity).
 */
export function clampLimit(
  value: unknown,
  defaultLimit: number,
  min = 1,
  max = 50
): number {
  if (value === undefined || value === null || value === '') return defaultLimit;
  const n = Number(value);
  if (!Number.isFinite(n)) return defaultLimit;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/**
 * Escapes backslashes and double quotes for safe interpolation inside quoted JQL/CQL literals.
 */
export function escapeQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
}

/**
 * Validates Jira project keys and Confluence space keys (alphanumeric, hyphen, underscore).
 * Throws if the key contains characters that could break or inject JQL/CQL.
 */
export function assertSafeKey(key: string, label: string): string {
  const trimmed = key.trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${key}"`);
  }
  return trimmed;
}

/**
 * Safely constructs a Confluence page URL, ensuring `/wiki` is preserved when `_links.base` is omitted.
 */
export function buildConfluenceUrl(base?: string, webui?: string): string {
  const cleanWebui = (webui ?? '').trim();
  const cleanBase = (base ?? '').trim().replace(/\/+$/, '');
  if (!cleanWebui) return cleanBase;
  if (/^https?:\/\//i.test(cleanWebui)) return cleanWebui;
  if (cleanBase) {
    return `${cleanBase}${cleanWebui.startsWith('/') ? '' : '/'}${cleanWebui}`;
  }
  if (cleanWebui.startsWith('/wiki/')) return cleanWebui;
  return `/wiki${cleanWebui.startsWith('/') ? '' : '/'}${cleanWebui}`;
}

/**
 * Caps concurrent requests. Callers that perform long batches also check the Forge deadline.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/** Jira failures that callers can handle without replaying the write. */
export function jiraRejectedWrite(error: unknown, includeRateLimit = false): boolean {
  const status = (error as { status?: number } | undefined)?.status;
  return status !== undefined && ([400, 401, 403, 404, 409, 422].includes(status) || (includeRateLimit && status === 429));
}
