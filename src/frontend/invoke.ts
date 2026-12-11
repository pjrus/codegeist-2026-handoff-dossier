import { invoke as bridgeInvoke } from '@forge/bridge';

// The bridge type includes metadata envelopes, which are only returned with a third argument.
export function invoke<T>(key: string, payload?: Record<string, unknown>): Promise<T> {
  return bridgeInvoke<T>(key, payload) as Promise<T>;
}
