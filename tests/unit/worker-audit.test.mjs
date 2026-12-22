// Hermetic unit tests for the worker's read-only quality & health audit CLI
// (apps/worker/src/audit-cli.ts and apps/worker/src/audit/*). No live database,
// no network, no provider credentials.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  parseAuditArgs,
  parseSince,
  shouldExitNonZero,
} from "../../apps/worker/src/audit-cli.ts";
import {
  analyzeChatTurns,
  analyzeImageJobs,
  analyzeMemoryHealth,
  analyzeRelationship,
  buildFlaggedBundle,
  normalizedEntropy,
  parseRecallChunkItems,
  summarizeDistribution,
} from "../../apps/worker/src/audit/analyzers.ts";
import { renderAuditReport } from "../../apps/worker/src/audit/render.ts";
import { runAudit } from "../../apps/worker/src/audit/store.ts";
import {
  MEMORY_PROFILE_PROMPT_VERSION,
  TEMPORAL_SUMMARY_PROMPT_VERSION,
  promptContentHash,
} from "../../apps/worker/src/memory/prompts.ts";
import { getPromptTemporalPeriods } from "../../apps/worker/src/memory/temporal/periods.ts";

const FIXED_NOW = new Date("2026-06-15T18:30:00.000Z");

function makeTurn(overrides = {}) {
  const id = overrides.turnId ?? "turn-1";
  return {
    turnId: id,
    status: "completed",
    attempt: 1,
    selectedPatternId: "steady_banter",
    error: null,
    createdAt: new Date("2026-06-15T17:00:00.000Z"),
    completedAt: new Date("2026-06-15T17:00:03.000Z"),
    chatState: "responded",
    requestModel: "chat-model",
    responseModel: "chat-model",
    maxTokens: 350,
    replyContent: "Sounds like a solid afternoon plan. Want to grab some tea first?",
    applicationRejection: null,
    chatErrorKind: null,
    usagePromptTokens: 1200,
    usageCompletionTokens: 60,
    usageTotalTokens: 1260,
    finishReason: "stop",
    userText: "Just got back from a walk.",
    promptMessages: [
      { position: 0, role: "system", chunk: "identity", content: "persona", sourceMessageId: null },
      { position: 1, role: "system", chunk: "profiles", content: "<user>likes tea</user>", sourceMessageId: null },
      { position: 2, role: "user", chunk: "conversation", content: "Just got back from a walk.", sourceMessageId: "msg-1" },
    ],
    decisions: [
      {
        questionId: "response_pattern",
        state: "responded",
        choice: "steady_banter",
        confidence: 0.9,
        selection: "selected",
        rejectionReason: null,
        errorKind: null,
      },
    ],
    promptModules: [],
    ...overrides,
  };
}

function makeFact(overrides = {}) {
  return {
    id: overrides.id ?? "fact-uuid-1",
    factKey: overrides.factKey ?? "fact-1",
    turnId: overrides.turnId === undefined ? "turn-1" : overrides.turnId,
    turnKey: overrides.turnKey === undefined ? "turn-1" : overrides.turnKey,
    articleReactionId: overrides.articleReactionId ?? null,
    subject: overrides.subject ?? "user-subject",
    kind: overrides.kind ?? "preference",
    claim: overrides.claim ?? "User likes green tea in the afternoon.",
    condition: null,
    consequence: null,
    topics: ["tea"],
    observedAt: overrides.observedAt ?? new Date("2026-06-14T15:00:00.000Z"),
    explicitness: "explicit",
    evidenceBasis: overrides.evidenceBasis ?? "direct_statement",
    extractionVersion: "v7",
    ingestVersion: "v1",
  };
}

function makeCanonicalObs(overrides = {}) {
  const id = overrides.canonicalObservationId ?? "obs-1";
  return {
    canonicalObservationId: id,
    canonicalIdentityKey: `identity-${id}`,
    subjectId: overrides.subjectId ?? "user-subject",
    kind: overrides.kind ?? "preference",
    claim: overrides.claim ?? "User likes green tea in the afternoon.",
    condition: overrides.condition ?? null,
    consequence: overrides.consequence ?? null,
    topics: ["tea"],
    supportCount: overrides.supportCount ?? 3,
    distinctTurnCount: overrides.distinctTurnCount ?? 2,
    distinctDayCount: overrides.distinctDayCount ?? 2,
    contradictionCount: 0,
    evidenceStrength: "strong",
    sourceFactKeys: overrides.sourceFactKeys ?? ["fact-1", "fact-2"],
    contradictionFactKeys: overrides.contradictionFactKeys ?? [],
    contentHash: "hash-1",
    revision: 1,
    lastObservedAt: overrides.lastObservedAt ?? new Date("2026-06-14T15:00:00.000Z"),
  };
}

function makeBaseMemoryInput(overrides = {}) {
  const behavior = { timezone: "UTC", dayStartHour: 4 };
  const promptPeriods = getPromptTemporalPeriods(FIXED_NOW, behavior);
  const temporalPromptHash = promptContentHash("temporal prompt");
  const profilePromptHash = promptContentHash("profile prompt");

  const periodMessageCounts = new Map();
  const temporalSummaries = [];
  for (const period of promptPeriods) {
    if (FIXED_NOW.getTime() < period.endAt.getTime()) continue;
    periodMessageCounts.set(`${period.kind}:${period.periodKey}`, 4);
    temporalSummaries.push({
      kind: period.kind,
      periodKey: period.periodKey,
      timezone: "UTC",
      startAt: period.startAt,
      endAt: period.endAt,
      status: "complete",
      messageCount: 4,
      content: "Quiet conversation about evening reading.",
      promptVersion: TEMPORAL_SUMMARY_PROMPT_VERSION,
      promptContentHash: temporalPromptHash,
      error: null,
    });
  }

  return {
    ingestState: {
      initializedAt: new Date("2026-06-01T00:00:00.000Z"),
      watermarkTurnId: "turn-1",
      watermarkEndAt: new Date("2026-06-15T17:00:00.000Z"),
      lastIngestAt: new Date("2026-06-15T17:01:00.000Z"),
      newFactsSinceConsolidation: 2,
      lastConsolidatedAt: new Date("2026-06-15T16:00:00.000Z"),
    },
    turnsBehindWatermark: 0,
    operations: [{ kind: "fact_extraction", outcome: "ok", count: 5 }],
    recentFailures: [],
    factsInWindow: 5,
    factsMissingSourceMessages: 0,
    canonicalStatusCounts: { active: 1 },
    activeObservations: [makeCanonicalObs()],
    evidenceFactsByKey: new Map([
      ["fact-1", makeFact({ factKey: "fact-1", turnId: "turn-1", turnKey: "turn-1", observedAt: new Date("2026-06-13T12:00:00.000Z") })],
      ["fact-2", makeFact({ factKey: "fact-2", turnId: "turn-2", turnKey: "turn-2", observedAt: new Date("2026-06-14T12:00:00.000Z") })],
    ]),
    vectorSimilarityPairs: [],
    vectorTableAvailable: true,
    subjects: [{ id: "user-subject", role: "user", profileEnabled: true }],
    profiles: [
      {
        subjectId: "user-subject",
        row: {
          subjectId: "user-subject",
          fingerprint: "fp-1",
          promptVersion: MEMORY_PROFILE_PROMPT_VERSION,
          promptContentHash: profilePromptHash,
          content: "## Snapshot\n- Enjoys green tea in the afternoon.",
          sourceCount: 1,
          model: "profile-model",
          generatedAt: new Date("2026-06-15T10:00:00.000Z"),
        },
        activeObservationCount: 1,
        staleSourceCount: 0,
        inactiveClaimCount: 0,
        expectedPromptContentHash: profilePromptHash,
      },
    ],
    behavior,
    expectedTemporalPromptContentHash: temporalPromptHash,
    temporalSummaries,
    periodMessageCounts,
    embeddings: {
      activeObservationsTotal: 1,
      activeObservationsEmbedded: 1,
      factsInWindowTotal: 5,
      factsInWindowEmbedded: 5,
      errorRows: 0,
      errorCategories: {},
    },
    shadowAttempts: { ok: 4, failed: 0, skipped: 0, errorCategories: {} },
    recentFactsWithSources: [],
    ...overrides,
  };
}

describe("audit CLI argument parsing", () => {
  it("parses relative durations and ISO dates for --since", () => {
    assert.equal(
      parseSince("24h", FIXED_NOW).toISOString(),
      "2026-06-14T18:30:00.000Z",
    );
    assert.equal(
      parseSince("7d", FIXED_NOW).toISOString(),
      "2026-06-08T18:30:00.000Z",
    );
    assert.equal(
      parseSince("30m", FIXED_NOW).toISOString(),
      "2026-06-15T18:00:00.000Z",
    );
    assert.equal(
      parseSince("2026-06-10", FIXED_NOW).toISOString(),
      "2026-06-10T00:00:00.000Z",
    );
    assert.throws(() => parseSince("0h", FIXED_NOW), /positive/);
    assert.throws(() => parseSince("not-a-date", FIXED_NOW), /parseable date/);
  });

  it("parses CLI flags and makes --sample-turns imply --export-flagged", () => {
    const parsed = parseAuditArgs(
      [
        "--since=48h",
        "--turns",
        "50",
        "--duplicate-similarity",
        "0.85",
        "--questions=5",
        "--sample-turns",
        "4",
        "--facts-limit=12",
        "--json",
        "--fail-on=warn",
      ],
      FIXED_NOW,
    );
    assert.equal(parsed.json, true);
    assert.equal(parsed.turns, 50);
    assert.equal(parsed.duplicateSimilarityMin, 0.85);
    assert.equal(parsed.questionsLimit, 5);
    assert.equal(parsed.sampleTurns, 4);
    assert.equal(parsed.exportFlagged, true);
    assert.equal(parsed.factsLimit, 12);
    assert.equal(parsed.failOn, "warn");
    assert.equal(parsed.since.toISOString(), "2026-06-13T18:30:00.000Z");

    assert.throws(() => parseAuditArgs(["--turns", "0"], FIXED_NOW), /integer between 1 and 500/);
    assert.throws(() => parseAuditArgs(["--duplicate-similarity", "1.5"], FIXED_NOW), /between 0 and 1/);
    assert.throws(() => parseAuditArgs(["--bogus"], FIXED_NOW), /Unknown argument/);

    const withSeparator = parseAuditArgs(["--", "--json", "--turns", "10"], FIXED_NOW);
    assert.equal(withSeparator.json, true);
    assert.equal(withSeparator.turns, 10);

    const defaults = parseAuditArgs([], FIXED_NOW);
    assert.equal(defaults.duplicateSimilarityMin, 0.9);
  });

  it("computes exit status thresholds cleanly", () => {
    assert.equal(shouldExitNonZero("fail", "none"), false);
    assert.equal(shouldExitNonZero("warn", "fail"), false);
    assert.equal(shouldExitNonZero("fail", "fail"), true);
    assert.equal(shouldExitNonZero("ok", "warn"), false);
    assert.equal(shouldExitNonZero("warn", "warn"), true);
    assert.equal(shouldExitNonZero("fail", "warn"), true);
  });
});

describe("audit pure helpers and chat turn analyzer", () => {
  it("computes distributions and normalized entropy", () => {
    assert.deepEqual(summarizeDistribution([]), {
      count: 0,
      min: null,
      p50: null,
      p90: null,
      max: null,
      mean: null,
    });
    const dist = summarizeDistribution([10, 20, 30, 40]);
    assert.equal(dist.count, 4);
    assert.equal(dist.min, 10);
    assert.equal(dist.p50, 25);
    assert.equal(dist.max, 40);
    assert.equal(dist.mean, 25);

    assert.equal(normalizedEntropy([10]), 0);
    assert.equal(normalizedEntropy([5, 5]), 1);
    assert.equal(normalizedEntropy([]), null);
  });

  it("reports zero findings for healthy, varied chat turns", () => {
    const turns = [
      makeTurn({
        turnId: "t1",
        createdAt: new Date("2026-06-15T16:00:00Z"),
        selectedPatternId: "steady_banter",
        replyContent: "Morning coffee sounds great. How did you sleep last night?",
      }),
      makeTurn({
        turnId: "t2",
        createdAt: new Date("2026-06-15T16:05:00Z"),
        selectedPatternId: "warm_check_in",
        replyContent: "Glad to hear the hike went smoothly despite the early start.",
      }),
      makeTurn({
        turnId: "t3",
        createdAt: new Date("2026-06-15T16:10:00Z"),
        selectedPatternId: "curious_followup",
        replyContent: "Which trail did you take up toward the ridge?",
      }),
      makeTurn({
        turnId: "t4",
        createdAt: new Date("2026-06-15T16:15:00Z"),
        selectedPatternId: "playful_tease",
        replyContent: "You definitely earned a quiet evening on the porch after that climb.",
      }),
    ];
    const result = analyzeChatTurns(turns, { expectProfiles: true });
    assert.equal(result.findings.length, 0);
    assert.equal(result.section.turnCount, 4);
    assert.equal(result.section.completedCount, 4);
    assert.equal(result.section.chunkPresence.profiles, 4);
  });

  it("flags extreme length, truncation, failures, marker leaks, missing profiles, and module failures", () => {
    const turns = [
      makeTurn({
        turnId: "t-extreme",
        createdAt: new Date("2026-06-15T16:00:00Z"),
        replyContent: "a".repeat(4200),
        finishReason: "length",
        promptModules: [
          {
            moduleKey: "outfit_state",
            decisionState: "not_required",
            selected: true,
            executionState: "timed_out",
            failureKind: "execution_timeout",
            fallbackUsed: true,
            included: true,
          },
        ],
      }),
      makeTurn({
        turnId: "t-marker",
        createdAt: new Date("2026-06-15T16:05:00Z"),
        replyContent: "Look at this! *takes picture*",
        promptMessages: [
          { position: 0, role: "system", chunk: "identity", content: "persona", sourceMessageId: null },
          { position: 1, role: "assistant", chunk: "conversation", content: "Here\n\n*sends a picture*", sourceMessageId: "m-1" },
        ],
      }),
      makeTurn({
        turnId: "t-stage",
        createdAt: new Date("2026-06-15T16:10:00Z"),
        replyContent: "*taking a photo of the mug on the table*\nLooks cozy here.",
      }),
      makeTurn({
        turnId: "t-fail",
        createdAt: new Date("2026-06-15T16:15:00Z"),
        status: "failed",
        chatState: "failed",
        replyContent: null,
        chatErrorKind: "timeout",
        decisions: [
          {
            questionId: "response_pattern",
            state: "responded",
            choice: "bad",
            confidence: 0.2,
            selection: "rejected",
            rejectionReason: "unknown pattern",
            errorKind: null,
          },
        ],
      }),
    ];

    const result = analyzeChatTurns(turns, { expectProfiles: true });
    const codes = new Set(result.findings.map((f) => f.code));
    assert.ok(codes.has("chat_reply_extreme_length"));
    assert.ok(codes.has("chat_truncated_length"));
    assert.ok(codes.has("chat_turn_failures"));
    assert.ok(codes.has("chat_image_marker_leak"));
    assert.ok(codes.has("chat_photo_stage_direction"));
    assert.ok(codes.has("chat_profiles_chunk_missing"));
    assert.ok(codes.has("prompt_module_failures"));
    assert.ok(codes.has("chat_decision_issues"));
    assert.equal(result.section.imageMarkerLeaksInReplies, 1);
    assert.equal(result.section.imageMarkerLeaksInPrompts, 1);
    assert.equal(result.section.photoStageDirectionsInReplies, 1);
    assert.equal(result.section.promptModuleFailures, 1);
    assert.equal(result.section.promptModuleFallbacks, 1);
  });

  it("detects opener repetition, repeated 4-grams, pattern dominance, and consecutive recall overlap", () => {
    const recallTextOld =
      "Use these memories:\nRelevant facts:\n- (fact) [5m ago] User works from home on Fridays.\n- (preference) [2h ago] User prefers pour-over coffee.";
    const recallTextNew =
      "Use these memories:\nRelevant facts:\n- (fact) [18m ago] User works from home on Fridays.\n- (preference) [3h ago] User prefers pour-over coffee.";

    assert.deepEqual(parseRecallChunkItems(recallTextOld), parseRecallChunkItems(recallTextNew));

    const turns = Array.from({ length: 8 }, (_, idx) =>
      makeTurn({
        turnId: `t-${idx}`,
        createdAt: new Date(Date.UTC(2026, 5, 15, 16, idx)),
        selectedPatternId: idx < 7 ? "dominant_pattern" : "other_pattern",
        replyContent: `*tilts head softly* Thought about that today.\n\nWait until you hear how quiet the studio gets around dusk every week.`,
        promptMessages: [
          { position: 0, role: "system", chunk: "identity", content: "persona", sourceMessageId: null },
          { position: 1, role: "system", chunk: "profiles", content: "sheet", sourceMessageId: null },
          {
            position: 2,
            role: "system",
            chunk: "recall",
            content: idx % 2 === 0 ? recallTextOld : recallTextNew,
            sourceMessageId: null,
          },
        ],
      }),
    );

    const result = analyzeChatTurns(turns, { expectProfiles: true });
    const codes = new Set(result.findings.map((f) => f.code));
    assert.ok(codes.has("chat_opener_repetition"));
    assert.ok(codes.has("chat_phrase_repetition"));
    assert.ok(codes.has("memory_recall_repetition"));
    assert.ok(codes.has("chat_pattern_dominance"));
    assert.equal(result.section.recallOverlap.meanConsecutiveJaccard, 1);
    assert.equal(result.section.recallOverlap.highOverlapPairCount, 7);
    assert.equal(result.section.dominantPattern?.id, "dominant_pattern");
  });
});

describe("audit memory health analyzer", () => {
  it("reports zero findings on a healthy memory snapshot", () => {
    const result = analyzeMemoryHealth(makeBaseMemoryInput(), {
      duplicateSimilarityMin: 0.9,
      now: FIXED_NOW,
    });
    assert.equal(result.findings.length, 0);
    assert.equal(result.section.duplicatePairs.length, 0);
    assert.equal(result.section.policyViolations.length, 0);
    assert.equal(result.section.profiles[0]?.suppressedAtServeTime, false);
  });

  it("merges vector, lexical, and fact-overlap duplicates while keeping borderline pairs separate", () => {
    const obsA = makeCanonicalObs({
      canonicalObservationId: "obs-a",
      claim: "User brews pour-over coffee every morning.",
      sourceFactKeys: ["f1", "f2"],
    });
    const obsB = makeCanonicalObs({
      canonicalObservationId: "obs-b",
      claim: "User makes pour-over coffee in the morning.",
      sourceFactKeys: ["f3", "f4"],
    });
    const obsC = makeCanonicalObs({
      canonicalObservationId: "obs-c",
      claim: "User dislikes decaf blends.",
      sourceFactKeys: ["f1", "f5"],
    });
    const obsD = makeCanonicalObs({
      canonicalObservationId: "obs-d",
      claim: "User avoids espresso late at night.",
      sourceFactKeys: ["f6", "f7"],
    });

    const facts = new Map([
      ["f1", makeFact({ factKey: "f1", turnId: "t1", turnKey: "t1", observedAt: new Date("2026-06-10T10:00:00Z") })],
      ["f2", makeFact({ factKey: "f2", turnId: "t2", turnKey: "t2", observedAt: new Date("2026-06-11T10:00:00Z") })],
      ["f3", makeFact({ factKey: "f3", turnId: "t3", turnKey: "t3", observedAt: new Date("2026-06-12T10:00:00Z") })],
      ["f4", makeFact({ factKey: "f4", turnId: "t4", turnKey: "t4", observedAt: new Date("2026-06-13T10:00:00Z") })],
      ["f5", makeFact({ factKey: "f5", turnId: "t5", turnKey: "t5", observedAt: new Date("2026-06-14T10:00:00Z") })],
      ["f6", makeFact({ factKey: "f6", turnId: "t6", turnKey: "t6", observedAt: new Date("2026-06-14T11:00:00Z") })],
      ["f7", makeFact({ factKey: "f7", turnId: "t7", turnKey: "t7", observedAt: new Date("2026-06-15T11:00:00Z") })],
    ]);

    const memoryInput = makeBaseMemoryInput({
      activeObservations: [obsA, obsB, obsC, obsD],
      evidenceFactsByKey: facts,
      // obs-a + obs-b match BOTH vector (0.93) and lexical -> counted once!
      // obs-a + obs-c match factOverlap (1/2 = 0.50).
      // obs-c + obs-d only have borderline vector similarity (0.87 in [0.86, 0.90)).
      // obs-b + obs-d (0.75 < 0.86) is below the borderline floor and ignored.
      vectorSimilarityPairs: [
        { idA: "obs-a", idB: "obs-b", subjectId: "user-subject", similarity: 0.93 },
        { idA: "obs-c", idB: "obs-d", subjectId: "user-subject", similarity: 0.87 },
        { idA: "obs-b", idB: "obs-d", subjectId: "user-subject", similarity: 0.75 },
      ],
    });

    const result = analyzeMemoryHealth(memoryInput, {
      duplicateSimilarityMin: 0.9,
      now: FIXED_NOW,
    });
    assert.equal(result.section.duplicatePairs.length, 2);
    assert.equal(result.section.borderlinePairsCount, 1);
    assert.equal(result.allDuplicateOrConflictPairs.length, 3);
    const ab = result.section.duplicatePairs.find(
      (p) => p.idA === "obs-a" && p.idB === "obs-b",
    );
    assert.ok(ab !== undefined);
    assert.equal(ab.lexicalDuplicate, true);
    assert.equal(ab.vectorSimilarity, 0.93);
  });

  it("detects watermark lag, failures, policy drift, profile suppression, temporal gaps, and embedding errors", () => {
    const behavior = { timezone: "UTC", dayStartHour: 4 };
    const temporalPromptHash = promptContentHash("temporal prompt");
    const profilePromptHash = promptContentHash("profile prompt");

    const badAnchorObs = makeCanonicalObs({
      canonicalObservationId: "obs-anchor",
      claim: "User is planning to visit a museum tomorrow.",
      sourceFactKeys: ["f1", "f2"],
    });
    const badHabitObs = makeCanonicalObs({
      canonicalObservationId: "obs-habit",
      kind: "habit",
      claim: "User stretches before dinner.",
      sourceFactKeys: ["f-single"],
    });
    const missingProvObs = makeCanonicalObs({
      canonicalObservationId: "obs-missing",
      claim: "User collects vinyl records.",
      sourceFactKeys: ["f-gone"],
    });

    const input = makeBaseMemoryInput({
      turnsBehindWatermark: 8,
      factsMissingSourceMessages: 2,
      operations: [
        { kind: "temporal_summary", outcome: "failed", count: 27 },
        { kind: "fact_extraction", outcome: "ok", count: 10 },
      ],
      recentFailures: [
        {
          kind: "observation_consolidation",
          startedAt: "2026-06-15T15:00:00.000Z",
          detail: "provider timeout",
          runId: "run-1",
          promotionId: null,
        },
      ],
      activeObservations: [badAnchorObs, badHabitObs, missingProvObs],
      evidenceFactsByKey: new Map([
        ["f1", makeFact({ factKey: "f1", turnId: "t1", turnKey: "t1" })],
        ["f2", makeFact({ factKey: "f2", turnId: "t2", turnKey: "t2" })],
        ["f-single", makeFact({ factKey: "f-single", turnId: "t3", turnKey: "t3" })],
      ]),
      profiles: [
        {
          subjectId: "user-subject",
          row: {
            subjectId: "user-subject",
            fingerprint: "fp-old",
            promptVersion: MEMORY_PROFILE_PROMPT_VERSION,
            promptContentHash: "stale-prompt-hash",
            content: "x".repeat(4100),
            sourceCount: 1,
            model: "profile-model",
            generatedAt: new Date("2026-06-14T10:00:00.000Z"),
          },
          activeObservationCount: 3,
          staleSourceCount: 2,
          inactiveClaimCount: 1,
          expectedPromptContentHash: profilePromptHash,
        },
      ],
      behavior,
      expectedTemporalPromptContentHash: temporalPromptHash,
      temporalSummaries: [
        {
          kind: "night",
          periodKey: "2026-06-14-night",
          timezone: "UTC",
          startAt: new Date("2026-06-14T17:00:00Z"),
          endAt: new Date("2026-06-15T04:00:00Z"),
          status: "failed",
          messageCount: 4,
          content: "Summary *sends a picture*",
          promptVersion: TEMPORAL_SUMMARY_PROMPT_VERSION,
          promptContentHash: temporalPromptHash,
          error: "timeout",
        },
      ],
      embeddings: {
        activeObservationsTotal: 3,
        activeObservationsEmbedded: 1,
        factsInWindowTotal: 5,
        factsInWindowEmbedded: 3,
        errorRows: 2,
        errorCategories: { embedding_timeout: 2 },
      },
    });

    const result = analyzeMemoryHealth(input, {
      duplicateSimilarityMin: 0.9,
      now: FIXED_NOW,
    });
    const codes = new Set(result.findings.map((f) => f.code));
    assert.equal(result.section.recentFailureCount, 27);
    const opsFailed = result.findings.find((f) => f.code === "memory_operations_failed");
    assert.ok(opsFailed !== undefined);
    assert.ok(opsFailed.summary.includes("27 failed memory operation(s)"));
    assert.ok(codes.has("memory_ingest_lag"));
    assert.ok(codes.has("memory_operations_failed"));
    assert.ok(codes.has("memory_facts_missing_sources"));
    assert.ok(codes.has("memory_policy_drift"));
    assert.ok(codes.has("memory_incomplete_provenance"));
    assert.ok(codes.has("memory_profile_suppressed"));
    assert.ok(codes.has("memory_profile_over_budget"));
    assert.ok(!codes.has("memory_profile_trimmed_heavy"));
    assert.ok(codes.has("memory_temporal_failed"));
    assert.ok(codes.has("memory_temporal_missing_or_stale"));
    assert.ok(codes.has("memory_temporal_marker_leak"));
    assert.ok(codes.has("memory_embedding_errors"));
    assert.ok(codes.has("memory_embedding_backlog"));
  });
});

describe("audit image and relationship analyzers", () => {
  it("flags image skip streaks, failures, stuck jobs, high render rate, and overdue offline events", () => {
    const jobs = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: `skip-${idx}`,
        turnId: `t-${idx}`,
        offlineEventId: null,
        status: "skipped",
        attempts: 1,
        patternId: "steady",
        errorCategory: null,
        skipReason: "familiarity",
        createdAt: new Date(Date.UTC(2026, 5, 15, 16, idx)),
        startedAt: new Date(Date.UTC(2026, 5, 15, 16, idx)),
        finishedAt: new Date(Date.UTC(2026, 5, 15, 16, idx, 5)),
      })),
      {
        id: "fail-1",
        turnId: "t-fail",
        offlineEventId: null,
        status: "failed",
        attempts: 3,
        patternId: "steady",
        errorCategory: "reconcile_http_error",
        skipReason: null,
        createdAt: new Date(Date.UTC(2026, 5, 15, 17, 0)),
        startedAt: new Date(Date.UTC(2026, 5, 15, 17, 0)),
        finishedAt: new Date(Date.UTC(2026, 5, 15, 17, 1)),
      },
      {
        id: "stuck-1",
        turnId: "t-stuck",
        offlineEventId: null,
        status: "pending",
        attempts: 0,
        patternId: "steady",
        errorCategory: null,
        skipReason: null,
        createdAt: new Date(Date.UTC(2026, 5, 15, 17, 30)),
        startedAt: null,
        finishedAt: null,
      },
    ];
    const offlineEvents = [
      {
        id: "off-1",
        startedAt: new Date("2026-06-15T10:00:00Z"),
        returnAt: new Date("2026-06-15T11:00:00Z"),
        publishBy: new Date("2026-06-15T12:00:00Z"),
        completedAt: null,
        closedAt: null,
        photoAccess: 1,
        messageId: null,
      },
    ];

    const res = analyzeImageJobs(jobs, offlineEvents, 10, FIXED_NOW);
    const codes = new Set(res.findings.map((f) => f.code));
    assert.ok(codes.has("image_jobs_failed"));
    assert.ok(codes.has("image_jobs_stuck"));
    assert.ok(codes.has("image_skip_streak"));
    assert.ok(codes.has("image_offline_event_overdue"));
    assert.equal(res.section.maxConsecutiveSkipStreak?.count, 5);
    assert.equal(res.section.maxConsecutiveSkipStreak?.reason, "familiarity");
  });

  it("flags high chat image render rate when >= 85% over >= 10 chat jobs", () => {
    const jobs = Array.from({ length: 10 }, (_, idx) => ({
      id: `ok-${idx}`,
      turnId: `t-${idx}`,
      offlineEventId: null,
      status: idx < 9 ? "succeeded" : "skipped",
      attempts: 1,
      patternId: "cozy",
      errorCategory: null,
      skipReason: idx < 9 ? null : "gate",
      createdAt: new Date(Date.UTC(2026, 5, 15, 17, idx)),
      startedAt: new Date(Date.UTC(2026, 5, 15, 17, idx)),
      finishedAt: new Date(Date.UTC(2026, 5, 15, 17, idx, 5)),
    }));
    const res = analyzeImageJobs(jobs, [], 10, FIXED_NOW);
    assert.ok(res.findings.some((f) => f.code === "image_high_trigger_rate"));
    assert.equal(res.section.chatRenderRate, 0.9);
  });

  it("computes relationship familiarity, slots to next tier, and unanswered questions", () => {
    assert.deepEqual(analyzeRelationship(null, { now: FIXED_NOW, questionsLimit: 5 }), {
      provisioned: false,
    });

    const tiers = [
      { id: "tier-1", key: "new", position: 0, minimumFamiliarity: 0, label: "New", prompt: "p", behavioralGuidance: "g" },
      { id: "tier-2", key: "close", position: 1, minimumFamiliarity: 0.4, label: "Close", prompt: "p", behavioralGuidance: "g" },
    ];
    const questions = Array.from({ length: 5 }, (_, idx) => ({
      id: `q-${idx}`,
      key: `q_key_${idx}`,
      typeKey: "preference",
      typeGuidance: "g",
      tierId: "tier-1",
      tierPosition: 0,
      text: `Question ${idx}?`,
      position: idx,
    }));
    // 10 total slots (5 questions * 2 participants). Tier 2 needs ceil(0.4 * 10) = 4 slots.
    // Give 2 answered slots (1 user, 1 assistant) -> 20% familiarity, 2 slots remaining.
    const result = analyzeRelationship(
      {
        configuration: {
          relationshipType: "companion",
          behaviorTime: { timezone: "UTC", dayStartHour: 4 },
          tierMovement: { enabled: false, upMinDays: null, upMinActiveStreak: null, downMissedStreak: null },
          answerExtractionPrompt: "extract",
          clarificationGuidance: "clarify",
          tiers,
          questions,
        },
        firstConversationAt: new Date("2026-06-10T12:00:00Z"),
        userActivityDays: ["2026-06-14", "2026-06-15"],
        answers: [
          {
            questionId: "q-0",
            questionKey: "q_key_0",
            questionText: "Question 0?",
            participant: "user",
            answer: "Coffee",
            clarificationNeeded: true,
          },
          {
            questionId: "q-0",
            questionKey: "q_key_0",
            questionText: "Question 0?",
            participant: "assistant",
            answer: "Tea",
            clarificationNeeded: false,
          },
        ],
      },
      { now: FIXED_NOW, questionsLimit: 2 },
    );

    assert.equal(result.provisioned, true);
    assert.equal(result.familiarityPercent, 20);
    assert.equal(result.slotsToNextTier, 2);
    assert.equal(result.clarificationNeededCount, 1);
    assert.equal(result.unansweredUserQuestionCount, 4);
    assert.equal(result.unansweredUserQuestions.length, 2);
    assert.equal(result.unansweredUserQuestions[0]?.key, "q_key_1");
  });
});

describe("audit flagged bundle, renderer, and read-only store", () => {
  it("builds bounded flagged bundle and renders readable markdown report", () => {
    const turns = [
      makeTurn({
        turnId: "t-flagged",
        createdAt: new Date("2026-06-15T17:10:00Z"),
        userText: "u".repeat(800),
        replyContent: "a".repeat(4200),
      }),
      makeTurn({
        turnId: "t-clean",
        createdAt: new Date("2026-06-15T17:15:00Z"),
        userText: "Hello",
        replyContent: "Hi there!",
      }),
    ];
    const chatAnalysis = analyzeChatTurns(turns, { expectProfiles: true });
    const memoryInput = makeBaseMemoryInput({
      recentFactsWithSources: [
        {
          factKey: "f-recent",
          subjectId: "user-subject",
          kind: "fact",
          claim: "User enjoys evening walks.",
          condition: null,
          consequence: null,
          explicitness: "explicit",
          evidenceBasis: "direct_statement",
          sourceType: "conversation",
          observedAt: "2026-06-15T17:00:00.000Z",
          turnId: "t-clean",
          sourceMessages: [{ seq: 10, role: "user", content: "m".repeat(700) }],
        },
      ],
    });
    const memoryAnalysis = analyzeMemoryHealth(memoryInput, {
      duplicateSimilarityMin: 0.8,
      now: FIXED_NOW,
    });
    const bundle = buildFlaggedBundle({
      turns,
      flaggedTurnIds: chatAnalysis.flaggedTurnIds,
      recallItemsByTurnId: chatAnalysis.recallItemsByTurnId,
      sampleTurns: 2,
      memory: memoryInput,
      memoryAnalysis,
    });

    assert.equal(bundle.flaggedTurns.length, 2);
    const flaggedEntry = bundle.flaggedTurns.find((t) => t.turnId === "t-flagged");
    assert.equal(flaggedEntry?.userText.length, 600);
    assert.equal(flaggedEntry?.replyContent?.length, 1200);
    assert.equal(bundle.recentFactsWithSources[0]?.sourceMessages[0]?.content.length, 400);

    const report = {
      generatedAt: FIXED_NOW.toISOString(),
      target: { database: "test_db", role: "test_role" },
      window: {
        since: "2026-06-08T18:30:00.000Z",
        turnsRequested: 30,
        turnsAnalyzed: 2,
        duplicateSimilarityMin: 0.8,
      },
      overallStatus: "fail",
      findings: chatAnalysis.findings,
      chat: chatAnalysis.section,
      memory: memoryAnalysis.section,
      images: analyzeImageJobs([], [], 2, FIXED_NOW).section,
      relationship: analyzeRelationship(null, { now: FIXED_NOW, questionsLimit: 10 }),
      flaggedBundle: bundle,
    };

    const text = renderAuditReport(report);
    assert.ok(text.includes("# Companion Quality & Health Audit — FAIL"));
    assert.ok(text.includes("## Findings"));
    assert.ok(text.includes("chat_reply_extreme_length"));
    assert.ok(text.includes("## Memory & Profiles"));
    assert.ok(text.includes("## Images"));
    assert.ok(text.includes("## Relationship"));
    assert.ok(text.includes("## Flagged Export Summary"));
  });

  it("executes runAudit inside REPEATABLE READ READ ONLY transaction with sequential queries, no writes, and missing vector table", async () => {
    const executedSql = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const mockClient = {
      async query(sql) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await Promise.resolve();
          executedSql.push(sql);
          if (sql.includes("current_database()")) {
            return { rows: [{ db: "mock_db", role: "mock_role" }] };
          }
          if (sql.includes("to_regclass('public.memory_semantic_embedding')")) {
            return { rows: [{ exists: false }] };
          }
          return { rows: [] };
        } finally {
          inFlight -= 1;
        }
      },
      release() {},
    };
    const mockPool = {
      async connect() {
        return mockClient;
      },
    };

    const report = await runAudit(mockPool, {
      since: new Date("2026-06-08T18:30:00.000Z"),
      turns: 30,
      duplicateSimilarityMin: 0.9,
      questionsLimit: 10,
      exportFlagged: false,
      sampleTurns: 0,
      factsLimit: 25,
      now: FIXED_NOW,
    });

    assert.equal(maxInFlight, 1);
    assert.equal(executedSql[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    assert.ok(executedSql[1]?.includes("statement_timeout"));
    assert.equal(executedSql.at(-1), "COMMIT");
    for (const sql of executedSql) {
      assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE)\b/i);
    }
    assert.equal(report.overallStatus, "ok");
    assert.equal(report.target.database, "mock_db");
    assert.equal(report.memory.vectorTableAvailable, false);
    assert.equal(report.memory.embeddings, null);
    assert.equal(report.relationship.provisioned, false);
  });

  it("reports core memory embedding backlog and includes core coverage in rendered report", () => {
    const memoryInput = makeBaseMemoryInput({
      embeddings: {
        activeObservationsTotal: 1,
        activeObservationsEmbedded: 1,
        factsInWindowTotal: 5,
        factsInWindowEmbedded: 5,
        coreMemoriesTotal: 100,
        coreMemoriesEmbedded: 92,
        errorRows: 0,
        errorCategories: {},
      },
    });
    const memoryAnalysis = analyzeMemoryHealth(memoryInput, {
      duplicateSimilarityMin: 0.9,
      now: FIXED_NOW,
    });
    const finding = memoryAnalysis.findings.find(
      (f) => f.code === "memory_core_embedding_backlog",
    );
    assert.ok(finding !== undefined);
    assert.match(finding.summary, /8\/100 enabled core memory/);
    const rendered = renderAuditReport({
      generatedAt: FIXED_NOW.toISOString(),
      target: { database: "test_db", role: "test_role" },
      window: {
        since: "2026-06-08T18:30:00.000Z",
        turnsRequested: 10,
        turnsAnalyzed: 0,
        duplicateSimilarityMin: 0.9,
      },
      overallStatus: "warn",
      findings: memoryAnalysis.findings,
      chat: analyzeChatTurns([], { expectProfiles: false }).section,
      memory: memoryAnalysis.section,
      images: analyzeImageJobs([], [], 0, FIXED_NOW).section,
      relationship: analyzeRelationship(null, { now: FIXED_NOW, questionsLimit: 10 }),
    });
    assert.ok(rendered.includes("core_memories=92/100"));
  });
});
