import { getAppContext } from '@forge/api';

export function requireActiveLicense(context?: { license?: { active?: boolean; isActive?: boolean } }) {
  const explicit = context?.license?.active ?? context?.license?.isActive;
  const runtime = explicit === undefined ? getAppContext().license : undefined;
  if ((explicit ?? runtime?.active ?? runtime?.isActive) === false) {
    throw new Error('Baton requires an active Marketplace license. Contact your Atlassian site admin.');
  }
}
