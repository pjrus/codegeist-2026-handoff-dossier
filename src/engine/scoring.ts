export {
  acknowledgmentCounts,
  handoffStatus,
  executionSummary,
  isActiveHandoff,
  remainingRollbackKeys,
} from './scoring/activeHandoff';
export { DEFAULT_URGENCY_DAYS, mapScoreToRiskLevel, computeRiskScore } from './scoring/issueRisk';
export {
  isHighOrActiveStatusPriority,
  isHighOrActiveIssue,
  hasTribalKnowledgeGap,
  isSoloMaintainedBy,
  detectTribalKnowledgeGaps,
} from './scoring/knowledgeGaps';
export {
  type ProjectCollaboratorIndex,
  buildProjectCollaboratorIndex,
  rankReplacementCandidates,
  orderReplacementCandidates,
  selectDefaultReplacement,
  STRONG_BACKUP_SCORE_THRESHOLD,
  type AggregatedBackupCandidate,
  aggregateBackupCandidates,
  rankTeamMemberBackup,
} from './scoring/replacementRanking';
export { computeWalkAwayRiskScore, computeTeamResilienceScore } from './scoring/busFactor';
export {
  DEFAULT_OVERLOAD_WIP_THRESHOLD,
  DEFAULT_OVERLOAD_HIGH_RISK_THRESHOLD,
  computeProjectedWorkloads,
  autoBalanceAssignments,
} from './scoring/workload';
export { buildContinuityBriefText } from './scoring/continuityBrief';
export { validThresholds } from './scoring/thresholds';
