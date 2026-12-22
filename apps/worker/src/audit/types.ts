import type { BehaviorTime } from "../memory/time.ts";
import type { MemoryFact } from "../memory/types.ts";
import type {
  RelationshipAnswer,
  RelationshipConfiguration,
} from "../relationship/types.ts";

export type AuditSeverity = "ok" | "warn" | "fail";
export type AuditSectionName = "chat" | "memory" | "images" | "relationship";

export interface AuditFinding {
  readonly severity: "warn" | "fail";
  readonly section: AuditSectionName;
  readonly code: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AuditOptions {
  readonly since: Date;
  readonly turns: number;
  readonly duplicateSimilarityMin: number;
  readonly questionsLimit: number;
  readonly exportFlagged: boolean;
  readonly sampleTurns: number;
  readonly factsLimit: number;
  readonly now?: Date;
}

export interface AuditPromptMessageRecord {
  readonly position: number;
  readonly role: string;
  readonly chunk: string | null;
  readonly content: string;
  readonly sourceMessageId: string | null;
}

export interface AuditDecisionRecord {
  readonly questionId: string;
  readonly state: string;
  readonly choice: string | null;
  readonly confidence: number | null;
  readonly selection: string | null;
  readonly rejectionReason: string | null;
  readonly errorKind: string | null;
}

export interface AuditPromptModuleRecord {
  readonly moduleKey: string;
  readonly decisionState: string;
  readonly selected: boolean | null;
  readonly executionState: string;
  readonly failureKind: string | null;
  readonly fallbackUsed: boolean;
  readonly included: boolean;
}

export interface AuditTurnRecord {
  readonly turnId: string;
  readonly status: string;
  readonly attempt: number;
  readonly selectedPatternId: string | null;
  readonly error: string | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
  readonly chatState: string | null;
  readonly requestModel: string | null;
  readonly responseModel: string | null;
  readonly maxTokens: number | null;
  readonly replyContent: string | null;
  readonly applicationRejection: string | null;
  readonly chatErrorKind: string | null;
  readonly usagePromptTokens: number | null;
  readonly usageCompletionTokens: number | null;
  readonly usageTotalTokens: number | null;
  readonly finishReason: string | null;
  readonly userText: string;
  readonly promptMessages: readonly AuditPromptMessageRecord[];
  readonly decisions: readonly AuditDecisionRecord[];
  readonly promptModules: readonly AuditPromptModuleRecord[];
}

export interface AuditIngestStateRecord {
  readonly initializedAt: Date | null;
  readonly watermarkTurnId: string | null;
  readonly watermarkEndAt: Date | null;
  readonly lastIngestAt: Date | null;
  readonly newFactsSinceConsolidation: number;
  readonly lastConsolidatedAt: Date | null;
}

export interface AuditMemoryOperationCount {
  readonly kind: string;
  readonly outcome: string;
  readonly count: number;
}

export interface AuditMemoryFailureRecord {
  readonly kind: string;
  readonly startedAt: string;
  readonly detail: string | null;
  readonly runId: string | null;
  readonly promotionId: string | null;
}

export interface AuditCanonicalObservation {
  readonly canonicalObservationId: string;
  readonly canonicalIdentityKey: string;
  readonly subjectId: string;
  readonly kind: "fact" | "preference" | "habit" | "conditional_pattern" | "boundary";
  readonly claim: string;
  readonly condition: string | null;
  readonly consequence: string | null;
  readonly topics: readonly string[];
  readonly supportCount: number;
  readonly distinctTurnCount: number;
  readonly distinctDayCount: number;
  readonly contradictionCount: number;
  readonly evidenceStrength: "tentative" | "supported" | "strong";
  readonly sourceFactKeys: readonly string[];
  readonly contradictionFactKeys: readonly string[];
  readonly contentHash: string;
  readonly revision: number;
  readonly lastObservedAt: Date;
}

export interface AuditVectorSimilarityPair {
  readonly idA: string;
  readonly idB: string;
  readonly subjectId: string;
  readonly similarity: number;
}

export interface AuditSubjectRecord {
  readonly id: string;
  readonly role: string;
  readonly profileEnabled: boolean;
}

export interface AuditProfileRowRecord {
  readonly subjectId: string;
  readonly fingerprint: string;
  readonly promptVersion: string;
  readonly promptContentHash: string;
  readonly content: string;
  readonly sourceCount: number;
  readonly model: string | null;
  readonly generatedAt: Date | null;
}

export interface AuditProfileSnapshot {
  readonly subjectId: string;
  readonly row: AuditProfileRowRecord | null;
  readonly activeObservationCount: number;
  readonly staleSourceCount: number;
  readonly inactiveClaimCount: number;
  readonly expectedPromptContentHash: string | null;
}

export interface AuditTemporalSummaryRecord {
  readonly kind: string;
  readonly periodKey: string;
  readonly timezone: string;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly status: string;
  readonly messageCount: number;
  readonly content: string;
  readonly promptVersion: string;
  readonly promptContentHash: string;
  readonly error: string | null;
}

export interface AuditEmbeddingStats {
  readonly activeObservationsTotal: number;
  readonly activeObservationsEmbedded: number;
  readonly factsInWindowTotal: number;
  readonly factsInWindowEmbedded: number;
  readonly coreMemoriesTotal?: number;
  readonly coreMemoriesEmbedded?: number;
  readonly errorRows: number;
  readonly errorCategories: Readonly<Record<string, number>>;
}

export interface AuditShadowAttemptStats {
  readonly ok: number;
  readonly failed: number;
  readonly skipped: number;
  readonly errorCategories: Readonly<Record<string, number>>;
}

export interface AuditFactWithSources {
  readonly factKey: string;
  readonly subjectId: string;
  readonly kind: string;
  readonly claim: string;
  readonly condition: string | null;
  readonly consequence: string | null;
  readonly explicitness: string;
  readonly evidenceBasis: string;
  readonly sourceType: string;
  readonly observedAt: string;
  readonly turnId: string | null;
  readonly sourceMessages: readonly {
    readonly seq: number;
    readonly role: string;
    readonly content: string;
  }[];
}

export interface AuditMemoryInput {
  readonly ingestState: AuditIngestStateRecord | null;
  readonly turnsBehindWatermark: number;
  readonly operations: readonly AuditMemoryOperationCount[];
  readonly recentFailures: readonly AuditMemoryFailureRecord[];
  readonly factsInWindow: number;
  readonly factsMissingSourceMessages: number;
  readonly canonicalStatusCounts: Readonly<Record<string, number>>;
  readonly activeObservations: readonly AuditCanonicalObservation[];
  readonly evidenceFactsByKey: ReadonlyMap<string, MemoryFact>;
  readonly vectorSimilarityPairs: readonly AuditVectorSimilarityPair[];
  readonly vectorTableAvailable: boolean;
  readonly subjects: readonly AuditSubjectRecord[];
  readonly profiles: readonly AuditProfileSnapshot[];
  readonly behavior: BehaviorTime | null;
  readonly expectedTemporalPromptContentHash: string | null;
  readonly temporalSummaries: readonly AuditTemporalSummaryRecord[];
  readonly periodMessageCounts: ReadonlyMap<string, number>;
  readonly embeddings: AuditEmbeddingStats | null;
  readonly shadowAttempts: AuditShadowAttemptStats | null;
  readonly recentFactsWithSources: readonly AuditFactWithSources[];
}

export interface AuditImageJobRecord {
  readonly id: string;
  readonly turnId: string | null;
  readonly offlineEventId: string | null;
  readonly status: string;
  readonly attempts: number;
  readonly patternId: string | null;
  readonly errorCategory: string | null;
  readonly skipReason: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface AuditImageOfflineEventRecord {
  readonly id: string;
  readonly startedAt: Date;
  readonly returnAt: Date;
  readonly publishBy: Date;
  readonly completedAt: Date | null;
  readonly closedAt: Date | null;
  readonly photoAccess: number;
  readonly messageId: string | null;
}

export interface AuditRelationshipInput {
  readonly configuration: RelationshipConfiguration;
  readonly firstConversationAt: Date | null;
  readonly userActivityDays: readonly string[];
  readonly answers: readonly RelationshipAnswer[];
}

export interface NumericDistribution {
  readonly count: number;
  readonly min: number | null;
  readonly p50: number | null;
  readonly p90: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

export interface RepeatedPatternMetric {
  readonly text: string;
  readonly count: number;
  readonly share: number;
}

export interface ChatAuditSection {
  readonly turnCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly inFlightCount: number;
  readonly reclaimedCount: number;
  readonly truncatedCount: number;
  readonly applicationRejectionCount: number;
  readonly chatErrorCount: number;
  readonly replyChars: NumericDistribution;
  readonly replyParagraphs: NumericDistribution;
  readonly promptTokens: NumericDistribution;
  readonly completionTokens: NumericDistribution;
  readonly imageMarkerLeaksInReplies: number;
  readonly imageMarkerLeaksInPrompts: number;
  readonly photoStageDirectionsInReplies: number;
  readonly turnsWithPromptTrace: number;
  readonly chunkPresence: Readonly<Record<string, number>>;
  readonly meanConversationMessagesInPrompt: number | null;
  readonly minConversationMessagesInPrompt: number | null;
  readonly patternCounts: Readonly<Record<string, number>>;
  readonly patternEntropy: number | null;
  readonly dominantPattern: { readonly id: string; readonly count: number; readonly share: number } | null;
  readonly decisionErrors: number;
  readonly decisionRejections: number;
  readonly lowConfidenceDecisions: number;
  readonly promptModuleExecutions: number;
  readonly promptModuleFailures: number;
  readonly promptModuleFallbacks: number;
  readonly repeatedOpeners: readonly RepeatedPatternMetric[];
  readonly repeatedPhrases: readonly RepeatedPatternMetric[];
  readonly recallOverlap: {
    readonly turnsWithRecall: number;
    readonly consecutivePairs: number;
    readonly meanConsecutiveJaccard: number | null;
    readonly maxConsecutiveJaccard: number | null;
    readonly highOverlapPairCount: number;
    readonly topRepeatedItems: readonly { readonly item: string; readonly count: number }[];
  };
}

export interface DuplicateObservationPair {
  readonly idA: string;
  readonly idB: string;
  readonly subjectId: string;
  readonly kindA: string;
  readonly kindB: string;
  readonly claimA: string;
  readonly claimB: string;
  readonly supportCountA: number;
  readonly supportCountB: number;
  readonly vectorSimilarity: number | null;
  readonly lexicalDuplicate: boolean;
  readonly factOverlap: number;
  readonly isDuplicate: boolean;
}

export interface PolicyViolationItem {
  readonly canonicalObservationId: string;
  readonly subjectId: string;
  readonly kind: string;
  readonly claim: string;
  readonly reason: string;
}

export interface ProfileAuditStatus {
  readonly subjectId: string;
  readonly present: boolean;
  readonly contentChars: number;
  readonly sourceCount: number;
  readonly activeObservationCount: number;
  readonly staleSourceCount: number;
  readonly inactiveClaimCount: number;
  readonly suppressedAtServeTime: boolean;
  readonly suppressionReasons: readonly string[];
  readonly model: string | null;
  readonly promptVersion: string | null;
  readonly generatedAt: string | null;
}

export interface MemoryAuditSection {
  readonly ingestState: {
    readonly initializedAt: string | null;
    readonly watermarkTurnId: string | null;
    readonly watermarkEndAt: string | null;
    readonly lastIngestAt: string | null;
    readonly newFactsSinceConsolidation: number;
    readonly lastConsolidatedAt: string | null;
  } | null;
  readonly turnsBehindWatermark: number;
  readonly factsInWindow: number;
  readonly factsMissingSourceMessages: number;
  readonly operationsByKindOutcome: readonly AuditMemoryOperationCount[];
  readonly recentFailureCount: number;
  readonly recentFailures: readonly AuditMemoryFailureRecord[];
  readonly canonicalStatusCounts: Readonly<Record<string, number>>;
  readonly activeCanonicalCount: number;
  readonly duplicatePairs: readonly DuplicateObservationPair[];
  readonly borderlinePairsCount: number;
  readonly policyViolations: readonly PolicyViolationItem[];
  readonly incompleteProvenanceIds: readonly string[];
  readonly profiles: readonly ProfileAuditStatus[];
  readonly temporal: {
    readonly totalInWindow: number;
    readonly failedInWindow: number;
    readonly missingOrStalePromptPeriods: readonly string[];
    readonly markerLeaks: readonly string[];
  };
  readonly vectorTableAvailable: boolean;
  readonly embeddings: AuditEmbeddingStats | null;
  readonly shadowAttempts: AuditShadowAttemptStats | null;
}

export interface ImageAuditSection {
  readonly totalJobs: number;
  readonly chatJobs: number;
  readonly offlineJobs: number;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly skipReasons: Readonly<Record<string, number>>;
  readonly errorCategories: Readonly<Record<string, number>>;
  readonly chatRenderRate: number | null;
  readonly maxConsecutiveSkipStreak: { readonly reason: string; readonly count: number } | null;
  readonly stuckJobsCount: number;
  readonly overdueOfflineEventsCount: number;
}

export type RelationshipAuditSection =
  | { readonly provisioned: false }
  | {
      readonly provisioned: true;
      readonly relationshipType: string;
      readonly familiarity: number;
      readonly familiarityPercent: number;
      readonly answeredSlots: number;
      readonly eligibleSlots: number;
      readonly userAnsweredSlots: number;
      readonly assistantAnsweredSlots: number;
      readonly baseTier: { readonly key: string; readonly label: string; readonly position: number };
      readonly effectiveTier: { readonly key: string; readonly label: string; readonly position: number };
      readonly tierMovement: "up" | "down" | "locked";
      readonly timeKnownDays: number;
      readonly activeDayStreak: number;
      readonly missedDayStreak: number;
      readonly nextTier: { readonly key: string; readonly label: string; readonly minimumFamiliarity: number } | null;
      readonly slotsToNextTier: number | null;
      readonly clarificationNeededCount: number;
      readonly unansweredUserQuestionCount: number;
      readonly unansweredUserQuestions: readonly {
        readonly key: string;
        readonly tierPosition: number;
        readonly text: string;
      }[];
    };

export interface FlaggedTurnSample {
  readonly turnId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly selectedPatternId: string | null;
  readonly replyChars: number;
  readonly completionTokens: number | null;
  readonly finishReason: string | null;
  readonly userText: string;
  readonly replyContent: string | null;
  readonly recallItems: readonly string[];
  readonly reasons: readonly string[];
}

export interface FlaggedReviewBundle {
  readonly flaggedTurns: readonly FlaggedTurnSample[];
  readonly recentFactsWithSources: readonly AuditFactWithSources[];
  readonly duplicateOrConflictPairs: readonly DuplicateObservationPair[];
  readonly policyDriftObservations: readonly PolicyViolationItem[];
}

export interface AuditReport {
  readonly generatedAt: string;
  readonly target: { readonly database: string; readonly role: string };
  readonly window: {
    readonly since: string;
    readonly turnsRequested: number;
    readonly turnsAnalyzed: number;
    readonly duplicateSimilarityMin: number;
  };
  readonly overallStatus: AuditSeverity;
  readonly findings: readonly AuditFinding[];
  readonly chat: ChatAuditSection;
  readonly memory: MemoryAuditSection;
  readonly images: ImageAuditSection;
  readonly relationship: RelationshipAuditSection;
  readonly flaggedBundle?: FlaggedReviewBundle;
}
