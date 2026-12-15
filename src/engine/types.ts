import type { AggregatedBackupCandidate } from './scoring';

export const CONFLUENCE_PAGE_LIMIT = 50;

export type RiskLevel = 'Critical' | 'High' | 'Medium' | 'Low';

export interface JiraUser {
  accountId: string;
  displayName: string;
}

export interface JiraProjectSummary {
  id: string;
  key: string;
  name: string;
}

export interface ConfluenceSpaceSummary {
  id: string;
  key: string;
  name: string;
}

export interface IssueCommentSummary {
  batonPlanId?: string;
  authorAccountId: string;
  authorDisplayName: string;
  created: string;
  excerpt: string;
}

export interface IssueLinkSummary {
  type: string;
  direction: 'inward' | 'outward';
  linkedIssueKey: string;
  linkedIssueSummary: string;
  isBlocker: boolean;
}

export interface RemoteConfluenceLink {
  pageId: string;
  title: string;
  url: string;
}

export interface JiraIssueSnapshot {
  id: string;
  key: string;
  summary: string;
  description?: string;
  projectKey: string;
  projectId?: string;
  status: string;
  statusCategory: string;
  priority: string;
  dueDate?: string;
  updated: string;
  assignee?: JiraUser;
  reporter?: JiraUser;
  comments: IssueCommentSummary[];
  commentsTruncated?: boolean;
  links: IssueLinkSummary[];
  remoteConfluencePageIds: string[];
  remoteConfluenceLinks?: RemoteConfluenceLink[];
  docsChecked?: boolean;
  watcherCount: number;
}

export interface ConfluencePageSnapshot {
  id: string;
  title: string;
  spaceId?: string;
  spaceKey?: string;
  url: string;
  lastUpdated: string;
  authorAccountId?: string;
  contributorAccountIds: string[];
}

export interface TwgCollaborationEdge {
  sourceAccountId: string;
  targetAccountId: string;
  targetDisplayName?: string;
  weight: number;
  relationType: string;
}

export interface RiskFactor {
  label: string;
  points: number;
}

export interface ReplacementCandidate {
  accountId: string;
  displayName: string;
  score: number;
  reasons: string[];
  currentWip?: number;
  onActiveLeave?: boolean;
  leaveReturnDate?: string;
}

export interface ActiveLeaveTeammate {
  accountId: string;
  displayName: string;
  planId: string;
  returnDate?: string;
}

export interface AnalyzedTicket {
  issue: JiraIssueSnapshot;
  riskScore: number;
  riskLevel: RiskLevel;
  riskFactors: RiskFactor[];
  linkedPages: ConfluencePageSnapshot[];
  hasTribalKnowledgeGap: boolean;
  recommendedReplacements: ReplacementCandidate[];
  defaultReplacementAccountId?: string;
}

export interface TribalKnowledgeGap {
  kind: 'undocumented_ticket' | 'solo_maintained_doc';
  id: string;
  title: string;
  severity: 'High' | 'Medium';
  reason: string;
  url?: string;
  issueKey?: string;
  priority?: string;
  dueDate?: string;
  riskScore?: number;
  riskLevel?: RiskLevel;
  blockerCount?: number;
  commentCount?: number;
  lastUpdated?: string;
  spaceKey?: string;
}

export interface HandoffPreview {
  generatedAt: string;
  outgoingUser: JiraUser;
  projectKey?: string;
  totalOpenTickets: number;
  criticalOrHighRiskCount: number;
  tribalKnowledgeGapCount: number;
  soloMaintainedDocCount: number;
  twgSignalCount: number;
  uncheckedTicketCount?: number;
  rankedBackups?: AggregatedBackupCandidate[];
  twgPartial?: boolean;
  confluenceAvailable: boolean;
  confluencePartial?: boolean;
  singleUserMode: boolean;
  truncated?: boolean;
  tickets: AnalyzedTicket[];
  gaps: TribalKnowledgeGap[];
  soloDocs: ConfluencePageSnapshot[];
  availableTeammates: JiraUser[];
  activeLeaveTeammates?: ActiveLeaveTeammate[];
  wipThreshold?: number;
  wipByAccountId?: Record<string, number>;
  wipPartial?: boolean;
}

export interface TicketAssignmentSelection {
  issueKey: string;
  newAssigneeAccountId: string;
  newAssigneeDisplayName?: string;
  expectedAssigneeAccountId?: string | null;
}

export interface RovoHandoffDraft {
  issueKey: string;
  newAssigneeAccountId: string;
  handoffNotes?: string;
}

export interface ExecuteHandoffInput {
  outgoingAccountId: string;
  projectKey?: string;
  spaceId?: string;
  handoffNotes?: string;
  leaveStartDate?: string;
  returnDate?: string;
  assignments: TicketAssignmentSelection[];
}

export interface ExecutedTicketResult {
  issueId?: string;
  currentIssueKey?: string;
  issueKey: string;
  summary: string;
  riskLevel: RiskLevel;
  riskScore: number;
  newAssigneeAccountId: string;
  newAssigneeDisplayName: string;
  reassigned: boolean;
  commentPosted: boolean;
  previousPlanId?: string | null;
  previousAssigneeAccountId?: string | null;
  hasTribalKnowledgeGap?: boolean;
  assignmentUnverified?: boolean;
  error?: string;
}

export interface PendingHandoffTicket extends ExecutedTicketResult {
  assignmentAccepted?: boolean;
  brief: string;
  assignmentStarted?: boolean;
  commentStarted?: boolean;
  finished?: boolean;
}

export interface HandoffAcknowledgment {
  issueKey: string;
  acknowledgedByAccountId: string;
  acknowledgedByDisplayName: string;
  acknowledgedAt: string;
}

export interface ActiveTicketHandoff {
  planId: string;
  outgoingAccountId: string;
  outgoingDisplayName: string;
  incomingAccountId: string;
  incomingDisplayName: string;
  handedOffAt: string;
  leaveStartDate?: string;
  returnDate?: string;
  canAcknowledge?: boolean;
  acknowledged: boolean;
  acknowledgment?: HandoffAcknowledgment;
}

export interface AcknowledgeHandoffResult {
  planId: string;
  issueKey: string;
  acknowledgment: HandoffAcknowledgment;
  acknowledgedCount: number;
  totalHandedOffCount: number;
}

export interface RollbackResult {
  planId: string;
  revertedKeys: string[];
  unconfirmedCommentKeys: string[];
  failedKeys: Array<{ issueKey: string; error: string }>;
  rolledBackAt: string;
  rolledBackByDisplayName: string;
  partial: boolean;
}

export interface ProjectedBackupWorkload {
  accountId: string;
  displayName: string;
  currentWip: number;
  assignedCount: number;
  assignedHighRiskCount: number;
  projectedWip: number;
  isOverloaded: boolean;
  overloadReasons: string[];
}

export interface ExecutedHandoffPlan {
  id: string;
  executedAt: string;
  updatedAt?: string;
  twgRevision?: number;
  executedByAccountId: string;
  outgoingAccountId: string;
  outgoingDisplayName: string;
  projectKey?: string;
  totalTickets: number;
  reassignedCount: number;
  criticalOrHighRiskCount: number;
  tribalKnowledgeGapCount: number | null;
  confluenceDossierUrl?: string;
  confluenceDossierTitle?: string;
  confluenceDossierError?: string;
  siteBaseUrl?: string;
  twgIngested: boolean;
  twgSyncStatus?: 'pending' | 'unverified';
  twgEntityId?: string;
  leaveStartDate?: string;
  returnDate?: string;
  reclaimedAt?: string;
  reclaimedIssueKeys?: string[];
  rolledBackAt?: string;
  rolledBackIssueKeys?: string[];
  rolledBackByAccountId?: string;
  rolledBackByDisplayName?: string;
  acknowledgments?: Record<string, HandoffAcknowledgment>;
  notes?: string;
  executionPending?: boolean;
  dossierPending?: boolean;
  pendingExecution?: { spaceId?: string; tickets: PendingHandoffTicket[] };
  pendingDossierSpaceId?: string;
  tickets: ExecutedTicketResult[];
}

export interface PendingHistoryPage {
  plans: Pick<ExecutedHandoffPlan, 'id' | 'outgoingDisplayName' | 'executedAt' | 'totalTickets'>[];
  nextCursor?: string;
}

export type ResumeHandoffResult = Pick<
  ExecutedHandoffPlan, 'executionPending' | 'dossierPending' | 'reassignedCount' | 'confluenceDossierError'
> & {
  failedAssignments: number;
  failedComments: number;
  unverified: number;
};

export interface WelcomeBackTicketDiff {
  issueKey: string;
  summary: string;
  currentStatus: string;
  isDone: boolean;
  alreadyReclaimed?: boolean;
  canReclaim: boolean;
  manualRestore?: boolean;
  currentAssigneeName: string;
  commentsPartial?: boolean;
  newCommentsCount: number;
  latestCommentExcerpt?: string;
}

export interface WelcomeBackDiff {
  planId: string;
  outgoingDisplayName: string;
  executedAt: string;
  resolvedCount: number;
  stillOpenCount: number;
  reclaimableCount: number;
  canComplete: boolean;
  isFullyReclaimed?: boolean;
  commentsPartial?: boolean;
  totalNewComments: number;
  tickets: WelcomeBackTicketDiff[];
}

export interface ReclaimResult {
  planId: string;
  reclaimedKeys: string[];
  unconfirmedCommentKeys: string[];
  failedKeys: string[];
  reclaimedAt: string;
}

export interface SeedScenarioResult {
  projectKey: string;
  createdIssueKeys: string[];
  createdIssueIds: number[];
  createdConfluencePages: Array<{ id: string; title: string; url: string }>;
  message: string;
}

export type BusFactorStatus = 'Critical SPOF' | 'Elevated' | 'Resilient';

export interface BusFactorMemberRow {
  accountId: string;
  displayName: string;
  isUnassigned?: boolean;
  walkAwayRiskScore: number;
  status: BusFactorStatus;
  openTicketCount: number;
  criticalOrHighCount: number;
  blockedOrBlockingCount: number;
  undocumentedTicketCount: number;
  soloMaintainedDocCount: number;
  undocumentedTicketKeys: string[];
  soloDocTitles: string[];
  topBackup?: {
    accountId: string;
    displayName: string;
    score: number;
  };
  riskDrivers: string[];
  riskBreakdown: RiskFactor[];
}

export interface RiskThresholds {
  urgencyDays: number;
  wipThreshold: number;
}

export interface TeamBusFactorReport {
  undocumentedHighRiskCount: number;
  generatedAt: string;
  projectKey?: string;
  teamResilienceScore: number;
  scannedMemberCount: number;
  criticalSpofCount: number;
  totalUndocumentedTickets: number;
  totalSoloDocs: number;
  unassignedHighRiskCount: number;
  singleUserConcentration: boolean;
  truncated?: boolean;
  docsTruncated?: boolean;
  confluencePartial?: boolean;
  membersTruncated?: boolean;
  members: BusFactorMemberRow[];
}

export interface CreateContinuityGapTaskInput {
  projectKey: string;
  targetAccountId: string;
  targetDisplayName: string;
  assigneeAccountId: string;
  summary: string;
  undocumentedTicketKeys: string[];
  soloDocTitles: string[];
  notes?: string;
}

export interface CreateContinuityGapTaskResult {
  created: boolean;
  duplicateFound: boolean;
  issueKey?: string;
  summary: string;
  message: string;
}

export interface GapRemediationResult {
  success: boolean;
  action: 'draft_runbook' | 'link_existing' | 'nudge_owner' | 'backup_review';
  targetId: string;
  pageId?: string;
  pageTitle?: string;
  pageUrl?: string;
  createdIssueKey?: string;
  message: string;
}

export interface BulkDraftRunbooksResult {
  skippedIssueKeys: string[];
  succeeded: Array<{ issueKey: string; pageTitle: string; pageUrl: string }>;
  failed: Array<{ issueKey: string; error: string }>;
  message: string;
}

export interface ConfluencePageContributor {
  accountId: string;
  displayName: string;
  isCreator: boolean;
}

export interface ConfluencePageContinuity {
  pageId: string;
  title: string;
  spaceKey?: string;
  url: string;
  lastUpdated: string;
  daysSinceUpdated: number | null;
  isStale: boolean | null;
  busFactor: number | null;
  isSoloMaintained: boolean | null;
  contributors: ConfluencePageContributor[];
  projects: JiraProjectSummary[];
}
