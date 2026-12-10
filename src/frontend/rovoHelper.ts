import { rovo } from '@forge/bridge';

export const BATON_ROVO_AGENT_NAME = 'Baton Handoff Concierge';
export const BATON_ROVO_AGENT_KEY = 'baton-handoff-agent';

/**
 * Opens Baton's Rovo Agent sidebar with the given prompt.
 * Returns true if Rovo opened cleanly, or false when Rovo is unavailable on the site.
 */
export async function openBatonRovoAgent(prompt: string): Promise<boolean> {
  try {
    const enabled = await rovo.isEnabled();
    if (!enabled) return false;
    await rovo.open({
      type: 'forge',
      agentName: BATON_ROVO_AGENT_NAME,
      agentKey: BATON_ROVO_AGENT_KEY,
      prompt,
    });
    return true;
  } catch {
    return false;
  }
}
