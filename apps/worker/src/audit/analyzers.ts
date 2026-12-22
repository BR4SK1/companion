import {
  evaluateObservationCandidate,
  findEventSpecificTemporalAnchors,
} from "../memory/policy.ts";
import {
  MEMORY_PROFILE_PROMPT_VERSION,
  TEMPORAL_SUMMARY_PROMPT_VERSION,
} from "../memory/prompts.ts";
import { areClaimsNearDuplicate } from "../memory/recall.ts";
import { getPromptTemporalPeriods } from "../memory/temporal/periods.ts";
import type { ConsolidationItem } from "../memory/types.ts";
import { summarizeRelationship } from "../relationship/runtime.ts";
import type {
  AuditCanonicalObservation,
  AuditFinding,
  AuditImageJobRecord,
  AuditImageOfflineEventRecord,
  AuditMemoryInput,
  AuditRelationshipInput,
  AuditTurnRecord,
  ChatAuditSection,
  DuplicateObservationPair,
  FlaggedReviewBundle,
  FlaggedTurnSample,
  ImageAuditSection,
  MemoryAuditSection,
  NumericDistribution,
  PolicyViolationItem,
  ProfileAuditStatus,
  RelationshipAuditSection,
  RepeatedPatternMetric,
} from "./types.ts";

const IMAGE_ACTION_MARKER_REGEX =
  /\*\s*(?:sends|takes|snaps)\s+(?:a\s+)?(?:picture|photo|selfie)\s*\*/i;

const PHOTO_STAGE_DIRECTION_REGEX =
  /\*[^*\n]{0,40}\b(?:taking|snapping|sending|drops?|sends?)\s+(?:a\s+)?(?:photo|picture|pic|selfie)\b[^*\n]{0,80}\*/i;

const STANDARD_CHUNKS = [
  "identity",
  "profiles",
  "relationship",
  "temporal",
  "recall",
  "article",
  "guidance",
  "time",
  "routine",
  "prompt_module",
  "image",
  "conversation",
] as const;

const NGRAM_STOP_WORDS = new Set([
  "the", "and", "that", "this", "with", "for", "you", "your", "are", "was",
  "were", "have", "has", "had", "not", "but", "from", "they", "their", "she",
  "her", "his", "him", "its", "just", "like", "what", "when", "where", "how",
  "about", "into", "out", "over", "then", "than", "here", "there", "been",
  "being", "would", "could", "should", "can", "will", "all", "some", "more",
  "one", "too", "very", "really",
]);

const PROFILE_MAX_CHARS = 4_000;
const PROFILE_WARN_CHARS = 3_500;
const STUCK_JOB_AGE_MS = 15 * 60_000;
const MAX_PAIRWISE_OBSERVATIONS_PER_SUBJECT = 1_000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const index = p * (sortedAsc.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sortedAsc[lower]!;
  const weight = index - lower;
  return sortedAsc[lower]! * (1 - weight) + sortedAsc[upper]! * weight;
}

/** Summarize a numeric sample with min/p50/p90/max/mean. */
export function summarizeDistribution(
  values: readonly number[],
): NumericDistribution {
  if (values.length === 0) {
    return { count: 0, min: null, p50: null, p90: null, max: null, mean: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    count: sorted.length,
    min: sorted[0]!,
    p50: round2(percentile(sorted, 0.5)),
    p90: round2(percentile(sorted, 0.9)),
    max: sorted[sorted.length - 1]!,
    mean: round2(sum / sorted.length),
  };
}

/** Normalized Shannon entropy in [0, 1] over positive frequency counts. */
export function normalizedEntropy(counts: readonly number[]): number | null {
  const positive = counts.filter((count) => count > 0);
  if (positive.length === 0) return null;
  if (positive.length === 1) return 0;
  const total = positive.reduce((sum, count) => sum + count, 0);
  let entropy = 0;
  for (const count of positive) {
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return round4(entropy / Math.log2(positive.length));
}

function addFlag(
  flagged: Map<string, Set<string>>,
  turnId: string,
  reason: string,
): void {
  let set = flagged.get(turnId);
  if (set === undefined) {
    set = new Set<string>();
    flagged.set(turnId, set);
  }
  set.add(reason);
}

function extractOpeners(reply: string): string[] {
  const firstLine = reply
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return [];
  const keys = new Set<string>();
  const normalizedLine = firstLine
    .toLowerCase()
    .replace(/[^\w\s*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalizedLine.length > 0) keys.add(normalizedLine);
  const actionMatch = /^\*([^*\n]+)\*/.exec(firstLine);
  if (actionMatch?.[1] !== undefined) {
    const normalizedAction = `*${actionMatch[1]
      .toLowerCase()
      .replace(/[^\w\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim()}*`;
    if (normalizedAction.length > 2) keys.add(normalizedAction);
  }
  return [...keys];
}

function extractFourGrams(reply: string): string[] {
  const words = (reply.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (word) => word.length >= 2,
  );
  if (words.length < 4) return [];
  const grams = new Set<string>();
  for (let i = 0; i <= words.length - 4; i += 1) {
    const slice = words.slice(i, i + 4);
    if (slice.every((word) => NGRAM_STOP_WORDS.has(word))) continue;
    grams.add(slice.join(" "));
  }
  return [...grams];
}

/** Extract normalized bullet lines from a recorded `recall` chunk, stripping age labels. */
export function parseRecallChunkItems(content: string): string[] {
  const items: string[] = [];
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ")) continue;
    const normalized = trimmed
      .slice(2)
      .replace(/\[(?:\d+(?:m|h|d|mo|y)\s+ago|unknown)\]\s*/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (normalized.length > 0) items.push(normalized);
  }
  return items;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface ChatAnalysisResult {
  readonly section: ChatAuditSection;
  readonly findings: readonly AuditFinding[];
  readonly flaggedTurnIds: ReadonlyMap<string, readonly string[]>;
  readonly recallItemsByTurnId: ReadonlyMap<string, readonly string[]>;
}

/** Deterministic quality and health analysis over recent conversation turns. */
export function analyzeChatTurns(
  turnsInput: readonly AuditTurnRecord[],
  options: { readonly expectProfiles: boolean },
): ChatAnalysisResult {
  const turns = [...turnsInput].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.turnId.localeCompare(b.turnId),
  );
  const findings: AuditFinding[] = [];
  const flagged = new Map<string, Set<string>>();
  const recallItemsByTurnId = new Map<string, readonly string[]>();

  let completedCount = 0;
  let failedCount = 0;
  let inFlightCount = 0;
  let reclaimedCount = 0;
  let truncatedCount = 0;
  let applicationRejectionCount = 0;
  let chatErrorCount = 0;

  const replyCharsValues: number[] = [];
  const replyParagraphsValues: number[] = [];
  const promptTokenValues: number[] = [];
  const completionTokenValues: number[] = [];

  const extremeLengthTurns: Array<{ turnId: string; chars: number }> = [];
  const longLengthTurns: Array<{ turnId: string; chars: number }> = [];
  const truncatedTurns: string[] = [];
  const failedTurnIds: string[] = [];
  const markerReplyTurnIds: string[] = [];
  const markerPromptTurnIds: string[] = [];
  const stageDirectionTurnIds: string[] = [];
  const missingProfilesTurnIds: string[] = [];

  let imageMarkerLeaksInReplies = 0;
  let imageMarkerLeaksInPrompts = 0;
  let photoStageDirectionsInReplies = 0;

  const chunkPresence: Record<string, number> = {};
  for (const chunk of STANDARD_CHUNKS) chunkPresence[chunk] = 0;
  let turnsWithPromptTrace = 0;
  const conversationMessageCounts: number[] = [];

  const patternCounts: Record<string, number> = {};
  let decisionErrors = 0;
  let decisionRejections = 0;
  let lowConfidenceDecisions = 0;

  let promptModuleExecutions = 0;
  let promptModuleFailures = 0;
  let promptModuleFallbacks = 0;
  const moduleFailedTurnIds = new Set<string>();

  const completedReplies: Array<{ turnId: string; reply: string }> = [];
  const completedTurnRecallSets: Array<{ turnId: string; items: Set<string> }> = [];
  const recallItemFrequency = new Map<string, number>();

  for (const turn of turns) {
    if (turn.attempt > 1) reclaimedCount += 1;

    if (turn.status === "completed") completedCount += 1;
    else if (turn.status === "failed") {
      failedCount += 1;
      failedTurnIds.push(turn.turnId);
      addFlag(flagged, turn.turnId, "turn_failed");
    } else if (turn.status === "in_flight") inFlightCount += 1;

    if (turn.chatState === "failed" || turn.chatState === "invalid") {
      chatErrorCount += 1;
      addFlag(flagged, turn.turnId, `chat_${turn.chatState}`);
    }
    if (turn.applicationRejection !== null) {
      applicationRejectionCount += 1;
      addFlag(flagged, turn.turnId, "application_rejection");
    }
    if (turn.finishReason === "length") {
      truncatedCount += 1;
      truncatedTurns.push(turn.turnId);
      addFlag(flagged, turn.turnId, "truncated_length");
    }

    if (turn.usagePromptTokens !== null) promptTokenValues.push(turn.usagePromptTokens);
    if (turn.usageCompletionTokens !== null) completionTokenValues.push(turn.usageCompletionTokens);

    if (turn.status === "completed" && turn.replyContent !== null) {
      const reply = turn.replyContent;
      completedReplies.push({ turnId: turn.turnId, reply });
      const chars = reply.length;
      replyCharsValues.push(chars);
      const paragraphs = reply.trim().split(/\n\s*\n/).filter((p) => p.trim().length > 0).length;
      replyParagraphsValues.push(paragraphs);

      if (chars >= 4000) {
        extremeLengthTurns.push({ turnId: turn.turnId, chars });
        addFlag(flagged, turn.turnId, "extreme_reply_length");
      } else if (chars >= 2000) {
        longLengthTurns.push({ turnId: turn.turnId, chars });
        addFlag(flagged, turn.turnId, "long_reply");
      }

      if (IMAGE_ACTION_MARKER_REGEX.test(reply)) {
        imageMarkerLeaksInReplies += 1;
        markerReplyTurnIds.push(turn.turnId);
        addFlag(flagged, turn.turnId, "image_marker_leak");
      } else if (PHOTO_STAGE_DIRECTION_REGEX.test(reply)) {
        photoStageDirectionsInReplies += 1;
        stageDirectionTurnIds.push(turn.turnId);
        addFlag(flagged, turn.turnId, "photo_stage_direction");
      }
    }

    if (turn.promptMessages.length > 0) {
      turnsWithPromptTrace += 1;
      const chunksSeen = new Set<string>();
      let conversationMsgs = 0;
      let promptMarkerHit = false;
      const turnRecallItems: string[] = [];

      for (const message of turn.promptMessages) {
        if (message.chunk !== null) {
          chunksSeen.add(message.chunk);
          if (message.chunk === "conversation") {
            conversationMsgs += 1;
            if (IMAGE_ACTION_MARKER_REGEX.test(message.content)) {
              promptMarkerHit = true;
            }
          }
          if (message.chunk === "recall") {
            turnRecallItems.push(...parseRecallChunkItems(message.content));
          }
        }
      }

      for (const chunk of chunksSeen) {
        chunkPresence[chunk] = (chunkPresence[chunk] ?? 0) + 1;
      }
      conversationMessageCounts.push(conversationMsgs);

      if (options.expectProfiles && !chunksSeen.has("profiles")) {
        missingProfilesTurnIds.push(turn.turnId);
        addFlag(flagged, turn.turnId, "missing_profiles_chunk");
      }
      if (promptMarkerHit) {
        imageMarkerLeaksInPrompts += 1;
        markerPromptTurnIds.push(turn.turnId);
        addFlag(flagged, turn.turnId, "prompt_image_marker_leak");
      }
      if (turnRecallItems.length > 0) {
        const uniqueRecall = [...new Set(turnRecallItems)];
        recallItemsByTurnId.set(turn.turnId, uniqueRecall);
        if (turn.status === "completed") {
          const itemSet = new Set(uniqueRecall);
          completedTurnRecallSets.push({ turnId: turn.turnId, items: itemSet });
          for (const item of itemSet) {
            recallItemFrequency.set(item, (recallItemFrequency.get(item) ?? 0) + 1);
          }
        }
      } else if (turn.status === "completed") {
        completedTurnRecallSets.push({ turnId: turn.turnId, items: new Set() });
      }
    } else if (turn.status === "completed") {
      completedTurnRecallSets.push({ turnId: turn.turnId, items: new Set() });
    }

    if (turn.selectedPatternId !== null) {
      patternCounts[turn.selectedPatternId] = (patternCounts[turn.selectedPatternId] ?? 0) + 1;
    }

    for (const decision of turn.decisions) {
      if (decision.state === "failed" || decision.state === "invalid") {
        decisionErrors += 1;
        addFlag(flagged, turn.turnId, `decision_${decision.state}`);
      }
      if (decision.selection === "rejected") {
        decisionRejections += 1;
        addFlag(flagged, turn.turnId, "decision_rejected");
      }
      if (decision.confidence !== null && decision.confidence < 0.5) {
        lowConfidenceDecisions += 1;
      }
    }

    for (const mod of turn.promptModules) {
      if (mod.executionState !== "not_selected") promptModuleExecutions += 1;
      if (
        mod.executionState === "failed" ||
        mod.executionState === "timed_out" ||
        mod.executionState === "invalid_result" ||
        mod.failureKind !== null
      ) {
        promptModuleFailures += 1;
        moduleFailedTurnIds.add(turn.turnId);
        addFlag(flagged, turn.turnId, `prompt_module_${mod.moduleKey}_failed`);
      }
      if (mod.fallbackUsed) promptModuleFallbacks += 1;
    }
  }

  // Findings from turn-level metrics
  if (extremeLengthTurns.length > 0) {
    const maxChars = Math.max(...extremeLengthTurns.map((t) => t.chars));
    findings.push({
      severity: "fail",
      section: "chat",
      code: "chat_reply_extreme_length",
      summary: `${extremeLengthTurns.length} reply(s) reached >= 4,000 chars (max ${maxChars}).`,
      details: { turns: extremeLengthTurns },
    });
  } else if (longLengthTurns.length > 0) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_reply_long",
      summary: `${longLengthTurns.length} reply(s) reached 2,000–3,999 chars.`,
      details: { turns: longLengthTurns },
    });
  }

  if (truncatedCount > 0) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_truncated_length",
      summary: `${truncatedCount} turn(s) hit finish_reason="length".`,
      details: { turnIds: truncatedTurns },
    });
  }

  if (failedCount > 0 || chatErrorCount > 0 || applicationRejectionCount > 0) {
    const latestTurnFailed = turns.length > 0 && turns[turns.length - 1]!.status === "failed";
    const severity = latestTurnFailed || failedCount + chatErrorCount >= 2 ? "fail" : "warn";
    findings.push({
      severity,
      section: "chat",
      code: "chat_turn_failures",
      summary: `Turn/chat issues: failedTurns=${failedCount}, chatErrors=${chatErrorCount}, appRejections=${applicationRejectionCount}.`,
      details: { failedTurnIds },
    });
  }

  if (imageMarkerLeaksInReplies > 0 || imageMarkerLeaksInPrompts > 0) {
    findings.push({
      severity: "fail",
      section: "chat",
      code: "chat_image_marker_leak",
      summary: `Image action marker leak detected: ${imageMarkerLeaksInReplies} reply(s), ${imageMarkerLeaksInPrompts} prompt history snapshot(s).`,
      details: { replyTurnIds: markerReplyTurnIds, promptTurnIds: markerPromptTurnIds },
    });
  }

  if (photoStageDirectionsInReplies > 0) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_photo_stage_direction",
      summary: `${photoStageDirectionsInReplies} reply(s) contained descriptive photo stage directions.`,
      details: { turnIds: stageDirectionTurnIds },
    });
  }

  if (missingProfilesTurnIds.length > 0) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_profiles_chunk_missing",
      summary: `${missingProfilesTurnIds.length} of ${turnsWithPromptTrace} traced turn(s) omitted the profiles system chunk.`,
      details: { turnIds: missingProfilesTurnIds },
    });
  }

  if (promptModuleFailures > 0) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "prompt_module_failures",
      summary: `${promptModuleFailures} prompt-module failure/timeout(s) across ${moduleFailedTurnIds.size} turn(s) (fallbacks used: ${promptModuleFallbacks}).`,
      details: { turnIds: [...moduleFailedTurnIds] },
    });
  }

  // Opener & 4-gram repetition
  const repeatedOpeners: RepeatedPatternMetric[] = [];
  const repeatedPhrases: RepeatedPatternMetric[] = [];
  if (completedReplies.length >= 4) {
    const openerCounts = new Map<string, number>();
    const phraseCounts = new Map<string, number>();

    for (const { reply } of completedReplies) {
      for (const opener of extractOpeners(reply)) {
        openerCounts.set(opener, (openerCounts.get(opener) ?? 0) + 1);
      }
      for (const gram of extractFourGrams(reply)) {
        phraseCounts.set(gram, (phraseCounts.get(gram) ?? 0) + 1);
      }
    }

    for (const [text, count] of openerCounts.entries()) {
      const share = round4(count / completedReplies.length);
      if (count >= 3 && share >= 0.3) {
        repeatedOpeners.push({ text, count, share });
      }
    }
    repeatedOpeners.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
    if (repeatedOpeners.length > 0) {
      findings.push({
        severity: "warn",
        section: "chat",
        code: "chat_opener_repetition",
        summary: `Repeated reply opener detected (${repeatedOpeners[0]!.count}/${completedReplies.length} replies: "${truncateText(repeatedOpeners[0]!.text, 60)}").`,
        details: { repeatedOpeners: repeatedOpeners.slice(0, 5) },
      });
    }

    for (const [text, count] of phraseCounts.entries()) {
      const share = round4(count / completedReplies.length);
      if (count >= 3 && share >= 0.35) {
        repeatedPhrases.push({ text, count, share });
      }
    }
    repeatedPhrases.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
    repeatedPhrases.splice(5);
    if (repeatedPhrases.length > 0) {
      findings.push({
        severity: "warn",
        section: "chat",
        code: "chat_phrase_repetition",
        summary: `Repeated 4-gram phrase detected across replies (${repeatedPhrases[0]!.count}/${completedReplies.length}: "${repeatedPhrases[0]!.text}").`,
        details: { repeatedPhrases },
      });
    }
  }

  // Consecutive recall chunk overlap
  const jaccards: number[] = [];
  let highOverlapPairCount = 0;
  for (let i = 1; i < completedTurnRecallSets.length; i += 1) {
    const prev = completedTurnRecallSets[i - 1]!;
    const curr = completedTurnRecallSets[i]!;
    if (prev.items.size === 0 || curr.items.size === 0) continue;
    const sim = jaccardSimilarity(prev.items, curr.items);
    jaccards.push(sim);
    if (sim >= 0.7) {
      highOverlapPairCount += 1;
      addFlag(flagged, curr.turnId, "high_recall_overlap");
    }
  }
  const turnsWithRecall = completedTurnRecallSets.filter((t) => t.items.size > 0).length;
  const meanConsecutiveJaccard =
    jaccards.length === 0
      ? null
      : round4(jaccards.reduce((sum, v) => sum + v, 0) / jaccards.length);
  const maxConsecutiveJaccard =
    jaccards.length === 0 ? null : round4(Math.max(...jaccards));
  const topRepeatedItems = [...recallItemFrequency.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([item, count]) => ({ item, count }));

  if (
    highOverlapPairCount >= 2 ||
    (jaccards.length >= 3 && (meanConsecutiveJaccard ?? 0) >= 0.65)
  ) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "memory_recall_repetition",
      summary: `Consecutive turns are recalling overlapping memories (mean Jaccard=${meanConsecutiveJaccard ?? 0}, high-overlap pairs=${highOverlapPairCount}).`,
    });
  }

  // Pattern distribution & decision health
  const patternEntries = Object.entries(patternCounts).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const totalPatternSelected = patternEntries.reduce((sum, [, count]) => sum + count, 0);
  const patternEntropy = normalizedEntropy(patternEntries.map(([, count]) => count));
  const dominantPattern =
    patternEntries.length > 0 && totalPatternSelected > 0
      ? {
          id: patternEntries[0]![0],
          count: patternEntries[0]![1],
          share: round4(patternEntries[0]![1] / totalPatternSelected),
        }
      : null;

  if (completedCount >= 8 && dominantPattern !== null && dominantPattern.share >= 0.75) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_pattern_dominance",
      summary: `Pattern "${dominantPattern.id}" selected in ${dominantPattern.count}/${totalPatternSelected} turns (${Math.round(dominantPattern.share * 100)}%).`,
    });
  }

  if (decisionErrors > 0 || decisionRejections > 0 || lowConfidenceDecisions >= 3) {
    findings.push({
      severity: "warn",
      section: "chat",
      code: "chat_decision_issues",
      summary: `Decision issues: errors=${decisionErrors}, rejections=${decisionRejections}, lowConfidence(<0.5)=${lowConfidenceDecisions}.`,
    });
  }

  const meanConversationMessagesInPrompt =
    conversationMessageCounts.length === 0
      ? null
      : round2(
          conversationMessageCounts.reduce((sum, v) => sum + v, 0) /
            conversationMessageCounts.length,
        );
  const minConversationMessagesInPrompt =
    conversationMessageCounts.length === 0 ? null : Math.min(...conversationMessageCounts);

  const flaggedTurnIds = new Map<string, readonly string[]>();
  for (const [turnId, reasons] of flagged.entries()) {
    flaggedTurnIds.set(turnId, [...reasons]);
  }

  return {
    section: {
      turnCount: turns.length,
      completedCount,
      failedCount,
      inFlightCount,
      reclaimedCount,
      truncatedCount,
      applicationRejectionCount,
      chatErrorCount,
      replyChars: summarizeDistribution(replyCharsValues),
      replyParagraphs: summarizeDistribution(replyParagraphsValues),
      promptTokens: summarizeDistribution(promptTokenValues),
      completionTokens: summarizeDistribution(completionTokenValues),
      imageMarkerLeaksInReplies,
      imageMarkerLeaksInPrompts,
      photoStageDirectionsInReplies,
      turnsWithPromptTrace,
      chunkPresence,
      meanConversationMessagesInPrompt,
      minConversationMessagesInPrompt,
      patternCounts,
      patternEntropy,
      dominantPattern,
      decisionErrors,
      decisionRejections,
      lowConfidenceDecisions,
      promptModuleExecutions,
      promptModuleFailures,
      promptModuleFallbacks,
      repeatedOpeners,
      repeatedPhrases,
      recallOverlap: {
        turnsWithRecall,
        consecutivePairs: jaccards.length,
        meanConsecutiveJaccard,
        maxConsecutiveJaccard,
        highOverlapPairCount,
        topRepeatedItems,
      },
    },
    findings,
    flaggedTurnIds,
    recallItemsByTurnId,
  };
}

function sourceFactOverlapRatio(
  keysA: readonly string[],
  keysB: readonly string[],
): number {
  const minLen = Math.min(keysA.length, keysB.length);
  if (minLen === 0) return 0;
  const setA = new Set(keysA);
  let overlap = 0;
  for (const key of keysB) {
    if (setA.has(key)) overlap += 1;
  }
  return round4(overlap / minLen);
}

export interface MemoryAnalysisResult {
  readonly section: MemoryAuditSection;
  readonly findings: readonly AuditFinding[];
  readonly allDuplicateOrConflictPairs: readonly DuplicateObservationPair[];
}

/** Deterministic health, duplicate, policy-drift, profile, temporal, and embedding audit. */
export function analyzeMemoryHealth(
  input: AuditMemoryInput,
  options: { readonly duplicateSimilarityMin: number; readonly now: Date },
): MemoryAnalysisResult {
  const findings: AuditFinding[] = [];

  if (input.turnsBehindWatermark >= 25) {
    findings.push({
      severity: "fail",
      section: "memory",
      code: "memory_ingest_lag",
      summary: `Memory ingest watermark is ${input.turnsBehindWatermark} completed turn(s) behind.`,
    });
  } else if (input.turnsBehindWatermark >= 5) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_ingest_lag",
      summary: `Memory ingest watermark is ${input.turnsBehindWatermark} completed turn(s) behind.`,
    });
  }

  const failedFromOperations = input.operations
    .filter((op) => op.outcome === "failed")
    .reduce((sum, op) => sum + op.count, 0);
  const recentFailureCount =
    failedFromOperations > 0 ? failedFromOperations : input.recentFailures.length;
  if (recentFailureCount > 0) {
    const latestDetail =
      input.recentFailures.length > 0 ? ` (latest: ${input.recentFailures[0]!.kind})` : "";
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_operations_failed",
      summary: `${recentFailureCount} failed memory operation(s) in window${latestDetail}.`,
    });
  }

  if (input.factsMissingSourceMessages > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_facts_missing_sources",
      summary: `${input.factsMissingSourceMessages} conversation-sourced fact(s) in window have no source message links.`,
    });
  }

  // Duplicate and borderline-conflict detection across active canonical observations
  const byId = new Map<string, AuditCanonicalObservation>();
  const bySubject = new Map<string, AuditCanonicalObservation[]>();
  for (const obs of input.activeObservations) {
    byId.set(obs.canonicalObservationId, obs);
    const list = bySubject.get(obs.subjectId) ?? [];
    list.push(obs);
    bySubject.set(obs.subjectId, list);
  }

  interface MutablePairAccumulator {
    readonly obsA: AuditCanonicalObservation;
    readonly obsB: AuditCanonicalObservation;
    vectorSimilarity: number | null;
    lexicalDuplicate: boolean;
    factOverlap: number;
  }

  const pairMap = new Map<string, MutablePairAccumulator>();
  const upsertPair = (
    a: AuditCanonicalObservation,
    b: AuditCanonicalObservation,
  ): MutablePairAccumulator => {
    const [first, second] =
      a.canonicalObservationId.localeCompare(b.canonicalObservationId) <= 0
        ? [a, b]
        : [b, a];
    const key = `${first.canonicalObservationId}\u0000${second.canonicalObservationId}`;
    let entry = pairMap.get(key);
    if (entry === undefined) {
      entry = {
        obsA: first,
        obsB: second,
        vectorSimilarity: null,
        lexicalDuplicate: false,
        factOverlap: 0,
      };
      pairMap.set(key, entry);
    }
    return entry;
  };

  for (const vectorPair of input.vectorSimilarityPairs) {
    const a = byId.get(vectorPair.idA);
    const b = byId.get(vectorPair.idB);
    if (a === undefined || b === undefined || a.subjectId !== b.subjectId) continue;
    const entry = upsertPair(a, b);
    const sim = round4(vectorPair.similarity);
    entry.vectorSimilarity =
      entry.vectorSimilarity === null ? sim : Math.max(entry.vectorSimilarity, sim);
  }

  for (const subjectObservations of bySubject.values()) {
    const bounded = [...subjectObservations]
      .sort((a, b) => b.lastObservedAt.getTime() - a.lastObservedAt.getTime())
      .slice(0, MAX_PAIRWISE_OBSERVATIONS_PER_SUBJECT);

    for (let i = 0; i < bounded.length; i += 1) {
      const a = bounded[i]!;
      for (let j = i + 1; j < bounded.length; j += 1) {
        const b = bounded[j]!;
        const lexical = areClaimsNearDuplicate(a.claim, b.claim);
        const overlap = sourceFactOverlapRatio(a.sourceFactKeys, b.sourceFactKeys);
        const key =
          a.canonicalObservationId.localeCompare(b.canonicalObservationId) <= 0
            ? `${a.canonicalObservationId}\u0000${b.canonicalObservationId}`
            : `${b.canonicalObservationId}\u0000${a.canonicalObservationId}`;
        if (!lexical && overlap < 0.5 && !pairMap.has(key)) continue;
        const entry = upsertPair(a, b);
        if (lexical) entry.lexicalDuplicate = true;
        if (overlap > entry.factOverlap) entry.factOverlap = overlap;
      }
    }
  }

  const allDuplicateOrConflictPairs: DuplicateObservationPair[] = [];
  for (const entry of pairMap.values()) {
    const isDuplicate =
      (entry.vectorSimilarity !== null &&
        entry.vectorSimilarity >= options.duplicateSimilarityMin) ||
      entry.lexicalDuplicate ||
      entry.factOverlap >= 0.5;
    const isBorderline =
      !isDuplicate &&
      entry.vectorSimilarity !== null &&
      entry.vectorSimilarity >= 0.86;
    if (!isDuplicate && !isBorderline) continue;

    allDuplicateOrConflictPairs.push({
      idA: entry.obsA.canonicalObservationId,
      idB: entry.obsB.canonicalObservationId,
      subjectId: entry.obsA.subjectId,
      kindA: entry.obsA.kind,
      kindB: entry.obsB.kind,
      claimA: entry.obsA.claim,
      claimB: entry.obsB.claim,
      supportCountA: entry.obsA.supportCount,
      supportCountB: entry.obsB.supportCount,
      vectorSimilarity: entry.vectorSimilarity,
      lexicalDuplicate: entry.lexicalDuplicate,
      factOverlap: entry.factOverlap,
      isDuplicate,
    });
  }

  const pairScore = (pair: DuplicateObservationPair): number =>
    (pair.vectorSimilarity ?? 0) + (pair.lexicalDuplicate ? 1 : 0) + pair.factOverlap;
  allDuplicateOrConflictPairs.sort((a, b) => pairScore(b) - pairScore(a));

  const duplicatePairs = allDuplicateOrConflictPairs.filter((p) => p.isDuplicate);
  const borderlinePairsCount = allDuplicateOrConflictPairs.length - duplicatePairs.length;

  if (duplicatePairs.length >= 15) {
    findings.push({
      severity: "fail",
      section: "memory",
      code: "memory_duplicate_observations",
      summary: `${duplicatePairs.length} duplicate active canonical observation pair(s) detected.`,
    });
  } else if (duplicatePairs.length > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_duplicate_observations",
      summary: `${duplicatePairs.length} duplicate active canonical observation pair(s) detected.`,
    });
  }

  // Policy & provenance drift
  const policyViolations: PolicyViolationItem[] = [];
  const incompleteProvenanceIds: string[] = [];

  for (const obs of input.activeObservations) {
    const allFactKeys = [...obs.sourceFactKeys, ...obs.contradictionFactKeys];
    const hasMissingFacts =
      allFactKeys.length === 0 ||
      allFactKeys.some((key) => !input.evidenceFactsByKey.has(key));

    if (hasMissingFacts) {
      incompleteProvenanceIds.push(obs.canonicalObservationId);
      const temporalAnchor = findEventSpecificTemporalAnchors({
        claim: obs.claim,
        ...(obs.condition !== null && obs.condition !== "" ? { condition: obs.condition } : {}),
        ...(obs.consequence !== null && obs.consequence !== ""
          ? { consequence: obs.consequence }
          : {}),
      });
      if (temporalAnchor !== undefined) {
        policyViolations.push({
          canonicalObservationId: obs.canonicalObservationId,
          subjectId: obs.subjectId,
          kind: obs.kind,
          claim: obs.claim,
          reason: "event_specific_temporal_anchor",
        });
      }
      continue;
    }

    const item: ConsolidationItem = {
      subject: obs.subjectId,
      kind: obs.kind,
      claim: obs.claim,
      topics: obs.topics,
      ...(obs.condition !== null ? { condition: obs.condition } : {}),
      ...(obs.consequence !== null ? { consequence: obs.consequence } : {}),
      sourceFactIds: obs.sourceFactKeys,
      ...(obs.contradictionFactKeys.length > 0
        ? { contradictionFactIds: obs.contradictionFactKeys }
        : {}),
    };

    try {
      const decision = evaluateObservationCandidate(item, input.evidenceFactsByKey);
      if (!decision.eligible) {
        policyViolations.push({
          canonicalObservationId: obs.canonicalObservationId,
          subjectId: obs.subjectId,
          kind: obs.kind,
          claim: obs.claim,
          reason: decision.reason ?? "ineligible",
        });
      }
    } catch {
      policyViolations.push({
        canonicalObservationId: obs.canonicalObservationId,
        subjectId: obs.subjectId,
        kind: obs.kind,
        claim: obs.claim,
        reason: "mixed_source_evidence",
      });
    }
  }

  if (policyViolations.length > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_policy_drift",
      summary: `${policyViolations.length} active canonical observation(s) fail current promotion policy.`,
    });
  }
  if (incompleteProvenanceIds.length > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_incomplete_provenance",
      summary: `${incompleteProvenanceIds.length} active canonical observation(s) reference missing fact provenance.`,
    });
  }

  // V2 observation profiles
  const profiles: ProfileAuditStatus[] = [];
  for (const snapshot of input.profiles) {
    const contentChars = snapshot.row?.content.length ?? 0;
    const suppressionReasons: string[] = [];

    if (snapshot.row === null) {
      if (snapshot.activeObservationCount > 0) {
        suppressionReasons.push("missing_document");
      }
    } else {
      if (contentChars === 0 && snapshot.activeObservationCount > 0) {
        suppressionReasons.push("empty_content");
      }
      if (snapshot.row.promptVersion !== MEMORY_PROFILE_PROMPT_VERSION) {
        suppressionReasons.push("prompt_version_mismatch");
      }
      if (
        snapshot.expectedPromptContentHash !== null &&
        snapshot.row.promptContentHash !== snapshot.expectedPromptContentHash
      ) {
        suppressionReasons.push("prompt_content_hash_mismatch");
      }
      if (snapshot.staleSourceCount > 0) {
        suppressionReasons.push("stale_sources");
      }
      if (snapshot.inactiveClaimCount > 0) {
        suppressionReasons.push("inactive_claims");
      }
    }

    const suppressedAtServeTime = suppressionReasons.length > 0;
    profiles.push({
      subjectId: snapshot.subjectId,
      present: snapshot.row !== null,
      contentChars,
      sourceCount: snapshot.row?.sourceCount ?? 0,
      activeObservationCount: snapshot.activeObservationCount,
      staleSourceCount: snapshot.staleSourceCount,
      inactiveClaimCount: snapshot.inactiveClaimCount,
      suppressedAtServeTime,
      suppressionReasons,
      model: snapshot.row?.model ?? null,
      promptVersion: snapshot.row?.promptVersion ?? null,
      generatedAt: snapshot.row?.generatedAt?.toISOString() ?? null,
    });

    if (suppressedAtServeTime && snapshot.activeObservationCount > 0) {
      findings.push({
        severity: "fail",
        section: "memory",
        code: "memory_profile_suppressed",
        summary: `V2 profile for "${snapshot.subjectId}" is suppressed at serve time (${suppressionReasons.join(", ")}).`,
      });
    }
    if (contentChars > PROFILE_MAX_CHARS) {
      findings.push({
        severity: "fail",
        section: "memory",
        code: "memory_profile_over_budget",
        summary: `V2 profile for "${snapshot.subjectId}" is ${contentChars} chars (exceeds ${PROFILE_MAX_CHARS}).`,
      });
    } else if (contentChars > PROFILE_WARN_CHARS) {
      findings.push({
        severity: "warn",
        section: "memory",
        code: "memory_profile_near_budget",
        summary: `V2 profile for "${snapshot.subjectId}" is ${contentChars} chars (near ${PROFILE_MAX_CHARS} limit).`,
      });
    }
  }

  // Temporal summaries
  const failedInWindow = input.temporalSummaries.filter((s) => s.status === "failed").length;
  const missingOrStalePromptPeriods: string[] = [];
  const markerLeaks: string[] = [];

  if (failedInWindow > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_temporal_failed",
      summary: `${failedInWindow} temporal summary(s) have status="failed".`,
    });
  }

  if (input.behavior !== null) {
    const promptPeriods = getPromptTemporalPeriods(options.now, input.behavior);
    const byKindKey = new Map(
      input.temporalSummaries.map((s) => [`${s.kind}:${s.periodKey}`, s]),
    );
    for (const period of promptPeriods) {
      if (options.now.getTime() < period.endAt.getTime()) continue;
      const compoundKey = `${period.kind}:${period.periodKey}`;
      const periodMessages = input.periodMessageCounts.get(compoundKey) ?? 0;
      if (periodMessages === 0) continue;

      const summary = byKindKey.get(compoundKey);
      const valid =
        summary !== undefined &&
        summary.status === "complete" &&
        summary.timezone === input.behavior.timezone &&
        summary.content.trim().length > 0 &&
        summary.messageCount > 0 &&
        summary.promptVersion === TEMPORAL_SUMMARY_PROMPT_VERSION &&
        summary.startAt.getTime() === period.startAt.getTime() &&
        summary.endAt.getTime() === period.endAt.getTime() &&
        (input.expectedTemporalPromptContentHash === null ||
          summary.promptContentHash === input.expectedTemporalPromptContentHash);
      if (!valid) {
        missingOrStalePromptPeriods.push(compoundKey);
      }
    }
  }

  if (missingOrStalePromptPeriods.length > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_temporal_missing_or_stale",
      summary: `Missing or stale closed prompt temporal period(s): ${missingOrStalePromptPeriods.join(", ")}.`,
    });
  }

  for (const summary of input.temporalSummaries) {
    if (IMAGE_ACTION_MARKER_REGEX.test(summary.content)) {
      markerLeaks.push(`${summary.kind}:${summary.periodKey}`);
    }
  }
  if (markerLeaks.length > 0) {
    findings.push({
      severity: "warn",
      section: "memory",
      code: "memory_temporal_marker_leak",
      summary: `Image action marker found in ${markerLeaks.length} temporal summary(s): ${markerLeaks.join(", ")}.`,
    });
  }

  // Embeddings & semantic shadow
  if (input.embeddings !== null) {
    if (input.embeddings.errorRows > 0) {
      findings.push({
        severity: "warn",
        section: "memory",
        code: "memory_embedding_errors",
        summary: `${input.embeddings.errorRows} semantic embedding row(s) recorded errors.`,
        details: { errorCategories: input.embeddings.errorCategories },
      });
    }
    if (
      input.vectorTableAvailable &&
      input.embeddings.activeObservationsTotal > 0 &&
      input.embeddings.activeObservationsEmbedded < input.embeddings.activeObservationsTotal
    ) {
      const missing =
        input.embeddings.activeObservationsTotal - input.embeddings.activeObservationsEmbedded;
      findings.push({
        severity: "warn",
        section: "memory",
        code: "memory_embedding_backlog",
        summary: `${missing}/${input.embeddings.activeObservationsTotal} active canonical observation(s) lack embeddings.`,
      });
    }
    if (
      input.vectorTableAvailable &&
      input.embeddings.coreMemoriesTotal !== undefined &&
      input.embeddings.coreMemoriesEmbedded !== undefined &&
      input.embeddings.coreMemoriesTotal > 0 &&
      input.embeddings.coreMemoriesEmbedded < input.embeddings.coreMemoriesTotal
    ) {
      const missingCore =
        input.embeddings.coreMemoriesTotal - input.embeddings.coreMemoriesEmbedded;
      findings.push({
        severity: "warn",
        section: "memory",
        code: "memory_core_embedding_backlog",
        summary: `${missingCore}/${input.embeddings.coreMemoriesTotal} enabled core memory row(s) lack current embeddings.`,
      });
    }
  }

  return {
    section: {
      ingestState:
        input.ingestState === null
          ? null
          : {
              initializedAt: input.ingestState.initializedAt?.toISOString() ?? null,
              watermarkTurnId: input.ingestState.watermarkTurnId,
              watermarkEndAt: input.ingestState.watermarkEndAt?.toISOString() ?? null,
              lastIngestAt: input.ingestState.lastIngestAt?.toISOString() ?? null,
              newFactsSinceConsolidation: input.ingestState.newFactsSinceConsolidation,
              lastConsolidatedAt: input.ingestState.lastConsolidatedAt?.toISOString() ?? null,
            },
      turnsBehindWatermark: input.turnsBehindWatermark,
      factsInWindow: input.factsInWindow,
      factsMissingSourceMessages: input.factsMissingSourceMessages,
      operationsByKindOutcome: input.operations,
      recentFailureCount,
      recentFailures: input.recentFailures.slice(0, 15),
      canonicalStatusCounts: input.canonicalStatusCounts,
      activeCanonicalCount: input.activeObservations.length,
      duplicatePairs,
      borderlinePairsCount,
      policyViolations,
      incompleteProvenanceIds,
      profiles,
      temporal: {
        totalInWindow: input.temporalSummaries.length,
        failedInWindow,
        missingOrStalePromptPeriods,
        markerLeaks,
      },
      vectorTableAvailable: input.vectorTableAvailable,
      embeddings: input.embeddings,
      shadowAttempts: input.shadowAttempts,
    },
    findings,
    allDuplicateOrConflictPairs,
  };
}

export interface ImageAnalysisResult {
  readonly section: ImageAuditSection;
  readonly findings: readonly AuditFinding[];
}

/** Deterministic image job and offline event audit. */
export function analyzeImageJobs(
  jobs: readonly AuditImageJobRecord[],
  offlineEvents: readonly AuditImageOfflineEventRecord[],
  _turnCount: number,
  now: Date,
): ImageAnalysisResult {
  const findings: AuditFinding[] = [];
  const statusCounts: Record<string, number> = {};
  const skipReasons: Record<string, number> = {};
  const errorCategories: Record<string, number> = {};

  const chatJobs = [...jobs]
    .filter((job) => job.turnId !== null && job.offlineEventId === null)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const offlineJobsCount = jobs.length - chatJobs.length;

  let stuckJobsCount = 0;
  for (const job of jobs) {
    statusCounts[job.status] = (statusCounts[job.status] ?? 0) + 1;
    if (job.status === "skipped" && job.skipReason !== null) {
      skipReasons[job.skipReason] = (skipReasons[job.skipReason] ?? 0) + 1;
    }
    if (job.errorCategory !== null) {
      errorCategories[job.errorCategory] = (errorCategories[job.errorCategory] ?? 0) + 1;
    }
    if (
      (job.status === "pending" || job.status === "running") &&
      now.getTime() - job.createdAt.getTime() > STUCK_JOB_AGE_MS
    ) {
      stuckJobsCount += 1;
    }
  }

  let currentStreakReason: string | null = null;
  let currentStreakCount = 0;
  let maxStreak: { reason: string; count: number } | null = null;
  let chatSucceededCount = 0;

  for (const job of chatJobs) {
    if (job.status === "succeeded") chatSucceededCount += 1;
    if (job.status === "skipped") {
      const reason = job.skipReason ?? "unspecified";
      if (reason === currentStreakReason) {
        currentStreakCount += 1;
      } else {
        currentStreakReason = reason;
        currentStreakCount = 1;
      }
      if (maxStreak === null || currentStreakCount > maxStreak.count) {
        maxStreak = { reason, count: currentStreakCount };
      }
    } else {
      currentStreakReason = null;
      currentStreakCount = 0;
    }
  }

  const overdueOfflineEventsCount = offlineEvents.filter(
    (event) => event.closedAt === null && event.publishBy.getTime() < now.getTime(),
  ).length;

  const chatRenderRate =
    chatJobs.length === 0 ? null : round4(chatSucceededCount / chatJobs.length);
  const failedCount = statusCounts["failed"] ?? 0;

  if (failedCount > 0) {
    findings.push({
      severity: "warn",
      section: "images",
      code: "image_jobs_failed",
      summary: `${failedCount} image job(s) failed.`,
      details: { errorCategories },
    });
  }
  if (stuckJobsCount > 0) {
    findings.push({
      severity: "warn",
      section: "images",
      code: "image_jobs_stuck",
      summary: `${stuckJobsCount} image job(s) have been pending/running for >15m.`,
    });
  }
  if (maxStreak !== null && maxStreak.count >= 5) {
    findings.push({
      severity: "warn",
      section: "images",
      code: "image_skip_streak",
      summary: `${maxStreak.count} consecutive chat image jobs were skipped (${maxStreak.reason}).`,
    });
  }
  if (chatJobs.length >= 10 && chatRenderRate !== null && chatRenderRate >= 0.85) {
    findings.push({
      severity: "warn",
      section: "images",
      code: "image_high_trigger_rate",
      summary: `High chat image render rate: ${chatSucceededCount}/${chatJobs.length} (${Math.round(chatRenderRate * 100)}%).`,
    });
  }
  if (overdueOfflineEventsCount > 0) {
    findings.push({
      severity: "warn",
      section: "images",
      code: "image_offline_event_overdue",
      summary: `${overdueOfflineEventsCount} open offline image event(s) are past publish_by.`,
    });
  }

  return {
    section: {
      totalJobs: jobs.length,
      chatJobs: chatJobs.length,
      offlineJobs: offlineJobsCount,
      statusCounts,
      skipReasons,
      errorCategories,
      chatRenderRate,
      maxConsecutiveSkipStreak: maxStreak,
      stuckJobsCount,
      overdueOfflineEventsCount,
    },
    findings,
  };
}

/** Deterministic relationship familiarity, tier progression, and unanswered-question summary. */
export function analyzeRelationship(
  input: AuditRelationshipInput | null,
  options: { readonly now: Date; readonly questionsLimit: number },
): RelationshipAuditSection {
  if (input === null) return { provisioned: false };

  const summary = summarizeRelationship({
    configuration: input.configuration,
    firstConversationAt: input.firstConversationAt,
    userActivityDays: input.userActivityDays,
    now: options.now,
    answers: input.answers,
  });

  const nextTierConfig =
    input.configuration.tiers[summary.baseTierOrdinal + 1] ?? null;
  const slotsToNextTier =
    nextTierConfig === null
      ? null
      : Math.max(
          0,
          Math.ceil(
            (nextTierConfig.minimumFamiliarity - summary.familiarity) *
              summary.eligibleSlots,
          ),
        );

  const userAnsweredIds = new Set(
    input.answers
      .filter((answer) => answer.participant === "user" && answer.asked !== false)
      .map((answer) => answer.questionId),
  );
  const allUnansweredUserQuestions = input.configuration.questions
    .filter((question) => !userAnsweredIds.has(question.id))
    .map((question) => ({
      key: question.key,
      tierPosition: question.tierPosition,
      text: question.text,
    }));

  const clarificationNeededCount = input.answers.filter(
    (answer) => answer.asked !== false && answer.clarificationNeeded,
  ).length;

  return {
    provisioned: true,
    relationshipType: summary.relationshipType,
    familiarity: round4(summary.familiarity),
    familiarityPercent: round2(summary.familiarity * 100),
    answeredSlots: summary.answeredSlots,
    eligibleSlots: summary.eligibleSlots,
    userAnsweredSlots: summary.userAnsweredSlots,
    assistantAnsweredSlots: summary.assistantAnsweredSlots,
    baseTier: {
      key: summary.baseTier.key,
      label: summary.baseTier.label,
      position: summary.baseTier.position,
    },
    effectiveTier: {
      key: summary.effectiveTier.key,
      label: summary.effectiveTier.label,
      position: summary.effectiveTier.position,
    },
    tierMovement: summary.tierMovement,
    timeKnownDays: summary.timeKnownDays,
    activeDayStreak: summary.activeDayStreak,
    missedDayStreak: summary.missedDayStreak,
    nextTier:
      nextTierConfig === null
        ? null
        : {
            key: nextTierConfig.key,
            label: nextTierConfig.label,
            minimumFamiliarity: nextTierConfig.minimumFamiliarity,
          },
    slotsToNextTier,
    clarificationNeededCount,
    unansweredUserQuestionCount: allUnansweredUserQuestions.length,
    unansweredUserQuestions: allUnansweredUserQuestions.slice(0, options.questionsLimit),
  };
}

/** Build a compact, bounded JSON bundle of flagged/sampled items for downstream semantic review. */
export function buildFlaggedBundle(input: {
  readonly turns: readonly AuditTurnRecord[];
  readonly flaggedTurnIds: ReadonlyMap<string, readonly string[]>;
  readonly recallItemsByTurnId: ReadonlyMap<string, readonly string[]>;
  readonly sampleTurns: number;
  readonly memory: AuditMemoryInput;
  readonly memoryAnalysis: MemoryAnalysisResult;
}): FlaggedReviewBundle {
  const byNewest = [...input.turns].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.turnId.localeCompare(b.turnId),
  );
  const selectedTurnIds = new Set<string>(input.flaggedTurnIds.keys());
  let sampledAdded = 0;
  for (const turn of byNewest) {
    if (sampledAdded >= input.sampleTurns) break;
    if (turn.status !== "completed") continue;
    if (!selectedTurnIds.has(turn.turnId)) {
      selectedTurnIds.add(turn.turnId);
      sampledAdded += 1;
    } else {
      sampledAdded += 1;
    }
  }

  const flaggedTurns: FlaggedTurnSample[] = [];
  for (const turn of byNewest) {
    if (!selectedTurnIds.has(turn.turnId)) continue;
    const reasons = input.flaggedTurnIds.get(turn.turnId) ?? ["recent_sample"];
    flaggedTurns.push({
      turnId: turn.turnId,
      status: turn.status,
      createdAt: turn.createdAt.toISOString(),
      selectedPatternId: turn.selectedPatternId,
      replyChars: turn.replyContent?.length ?? 0,
      completionTokens: turn.usageCompletionTokens,
      finishReason: turn.finishReason,
      userText: truncateText(turn.userText, 600),
      replyContent: turn.replyContent === null ? null : truncateText(turn.replyContent, 1200),
      recallItems: (input.recallItemsByTurnId.get(turn.turnId) ?? []).slice(0, 10),
      reasons,
    });
  }

  const recentFactsWithSources = input.memory.recentFactsWithSources.map((fact) => ({
    ...fact,
    sourceMessages: fact.sourceMessages.map((msg) => ({
      ...msg,
      content: truncateText(msg.content, 400),
    })),
  }));

  const incompleteDrift: PolicyViolationItem[] = input.memoryAnalysis.section.incompleteProvenanceIds
    .map((id) => input.memory.activeObservations.find((obs) => obs.canonicalObservationId === id))
    .filter((obs): obs is AuditCanonicalObservation => obs !== undefined)
    .map((obs) => ({
      canonicalObservationId: obs.canonicalObservationId,
      subjectId: obs.subjectId,
      kind: obs.kind,
      claim: obs.claim,
      reason: "incomplete_provenance",
    }));

  const seenDriftIds = new Set<string>();
  const policyDriftObservations: PolicyViolationItem[] = [];
  for (const item of [
    ...input.memoryAnalysis.section.policyViolations,
    ...incompleteDrift,
  ]) {
    if (seenDriftIds.has(item.canonicalObservationId)) continue;
    seenDriftIds.add(item.canonicalObservationId);
    policyDriftObservations.push(item);
    if (policyDriftObservations.length >= 30) break;
  }

  return {
    flaggedTurns,
    recentFactsWithSources,
    duplicateOrConflictPairs: input.memoryAnalysis.allDuplicateOrConflictPairs.slice(0, 30),
    policyDriftObservations,
  };
}
