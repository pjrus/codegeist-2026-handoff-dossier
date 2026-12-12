import { AnalyzedTicket, JiraUser } from '../types';
import { hasTribalKnowledgeGap } from './knowledgeGaps';

/**
 * Generates a crisp, structured continuity brief posted as a Jira comment on reassigned tickets.
 */
export function buildContinuityBriefText(
  ticket: AnalyzedTicket,
  outgoingUser: JiraUser,
  incomingDisplayName: string,
  managerNotes?: string,
  leaveWindow?: { leaveStartDate?: string; returnDate?: string; forJiraComment?: boolean }
): string {
  const lines: string[] = [
    `[Baton Work Handoff Brief]`,
    leaveWindow?.forJiraComment
      ? `Reassigned from ${outgoingUser.displayName} to ${incomingDisplayName}`
      : `Current owner: ${outgoingUser.displayName}. Suggested backup: ${incomingDisplayName}.`,
  ];

  const start = !leaveWindow?.forJiraComment && leaveWindow?.leaveStartDate?.trim();
  const ret = !leaveWindow?.forJiraComment && leaveWindow?.returnDate?.trim();
  if (start && ret) {
    lines.push(`Leave Window: ${start} to ${ret}`);
  } else if (start) {
    lines.push(`Leave Start: ${start}`);
  } else if (ret) {
    lines.push(`Expected Return: ${ret}`);
  }

  lines.push(`Continuity Risk: ${ticket.riskLevel.toUpperCase()} (${ticket.riskScore}/100)`);

  if (ticket.riskFactors.length > 0) {
    lines.push(
      `Key Risk Signals: ${ticket.riskFactors.map((f) => `${f.label} (+${f.points})`).join('; ')}`
    );
  }

  const blockers = ticket.issue.links.filter((l) => l.isBlocker);
  if (blockers.length > 0 && !leaveWindow?.forJiraComment) {
    lines.push(
      `Dependencies: ${blockers.map((b) => `${b.type} ${b.linkedIssueKey} (${b.linkedIssueSummary})`).join(', ')}`
    );
  }

  if (ticket.linkedPages.length > 0 && leaveWindow?.forJiraComment) {
    lines.push('Review the linked documentation in Jira with your existing access.');
  } else if (ticket.linkedPages.length > 0) {
    lines.push(
      `Linked Confluence Context: ${ticket.linkedPages.map((p) => `${p.title} (${p.url})`).join(' | ')}`
    );
  } else if (ticket.issue.docsChecked === false) {
    lines.push('Baton could not verify Confluence links. Check the Jira issue for linked documentation.');
  } else if (ticket.hasTribalKnowledgeGap) {
    lines.push(
      `Tribal Knowledge Alert: No linked Confluence doc detected — confirm context with ${outgoingUser.displayName} or recent commenters.`
    );
  }

  if (ticket.issue.comments.length > 0 && !leaveWindow?.forJiraComment) {
    const latest = ticket.issue.comments[ticket.issue.comments.length - 1];
    lines.push(`Latest Activity (${latest.authorDisplayName}): "${latest.excerpt}"`);
  }

  if (managerNotes && managerNotes.trim().length > 0) {
    lines.push(`Manager Notes: ${managerNotes.trim()}`);
  }

  return lines.join('\n');
}
