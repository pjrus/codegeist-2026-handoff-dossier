import { randomUUID } from 'node:crypto';
import { publishConfluenceHandoffDossier } from '../confluenceClient';
import { saveDossierDraft, getHandoffPlanById, saveHandoffPlan } from '../historyStore';
import { canStartHandoffWork } from '../handoffLifecycleService';
import {
  getCurrentUser,
  getSiteBaseUrl,
  getStudioUrl,
  resolveAbsoluteSiteUrl,
} from '../jiraClient';
import { ingestHandoffPlansToTeamworkGraph } from '../twgClient';
import { ExecutedHandoffPlan, HandoffPreview } from '../types';

/**
 * Non-destructive Confluence Handoff Dossier publisher (used by Rovo when the user
 * asks for a dossier without explicitly confirming Jira reassignments).
 */
export async function publishDraftHandoffDossier(params: {
  preview: HandoffPreview;
  spaceId: string;
}): Promise<{
  mode: 'draft';
  outgoingUser: string;
  totalOpenTickets: number;
  confluenceDossierUrl?: string;
  confluenceDossierTitle?: string;
  message: string;
}> {
  const { preview, spaceId } = params;
  const [siteBaseUrl, owner] = await Promise.all([getSiteBaseUrl(), getCurrentUser()]);
  const studioUrl = getStudioUrl(siteBaseUrl);
  if (!studioUrl) throw new Error('Could not create a link to Baton Handoff Studio.');
  const id = randomUUID();
  await saveDossierDraft(id, owner.accountId, {
    accountId: preview.outgoingUser.accountId,
    projectKey: preview.projectKey,
  });
  const dossier = await publishConfluenceHandoffDossier({
    spaceId,
    titleSuffix: id,
    studioUrl: `${studioUrl}?dossierDraft=${id}`,
  });
  const absoluteDossierUrl = dossier?.url
    ? await resolveAbsoluteSiteUrl(dossier.url, siteBaseUrl)
    : undefined;

  return {
    mode: 'draft',
    outgoingUser: preview.outgoingUser.displayName,
    totalOpenTickets: preview.totalOpenTickets,
    confluenceDossierUrl: absoluteDossierUrl,
    confluenceDossierTitle: dossier?.title,
    message: absoluteDossierUrl
      ? `Published draft Confluence Handoff Dossier (${dossier?.title}) without modifying Jira tickets.`
      : 'Could not publish Confluence Handoff Dossier — check Confluence space permissions.',
  };
}

export async function publishPendingDossier(result: ExecutedHandoffPlan, recovering = false): Promise<ExecutedHandoffPlan> {
  if (result.pendingDossierSpaceId && !canStartHandoffWork()) {
    return { ...result, pendingDossierSpaceId: undefined, dossierPending: true };
  }
  if (result.pendingDossierSpaceId) {
    const studioUrl = getStudioUrl(result.siteBaseUrl);
    const dossier = await publishConfluenceHandoffDossier({
      spaceId: result.pendingDossierSpaceId,
      titleSuffix: result.id,
      studioUrl: studioUrl ? `${studioUrl}?dossierPlan=${encodeURIComponent(result.id)}` : undefined,
      ...(recovering ? { recoverExisting: true } : {}),
    });
    if (dossier?.url) {
      result.confluenceDossierUrl = await resolveAbsoluteSiteUrl(dossier.url, result.siteBaseUrl);
      result.confluenceDossierTitle = dossier.title;
      result.pendingDossierSpaceId = undefined;
      result.confluenceDossierError = undefined;
    } else {
      result.confluenceDossierError = 'Confluence dossier could not be published. Check the space permissions and resume from Handoff History.';
    }
    result.updatedAt = new Date().toISOString();
    await saveHandoffPlan(result);
  }
  result.dossierPending = Boolean(result.pendingDossierSpaceId);
  if (!canStartHandoffWork()) return result;
  try {
    const latest = result.twgRevision ? await getHandoffPlanById(result.id) : result;
    const ingestion = await ingestHandoffPlansToTeamworkGraph(latest ? [latest] : [], { siteBaseUrl: result.siteBaseUrl });
    if (ingestion.ingested) {
      result.twgIngested = true;
      result.twgEntityId = ingestion.entityIds[0];
    }
  } catch {
    console.warn('Baton: Teamwork Graph plan ingestion skipped');
  }
  return result;
}
