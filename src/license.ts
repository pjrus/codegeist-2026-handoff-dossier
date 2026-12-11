import { getAppContext } from '@forge/api';

export function requireActiveLicense(context?: { license?: { active?: boolean; isActive?: boolean } }) {
  const license = context?.license ?? getAppContext().license;
  if ((license?.active ?? license?.isActive) === false) {
    throw new Error('Baton requires an active Marketplace license. Contact your Atlassian site admin.');
  }
}
