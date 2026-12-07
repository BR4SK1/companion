// Unit tests for consolidation budget fitting and response-truncation error
// classification (no database, no network): ensures dense turn histories trim
// oldest turns cleanly to fit fact-count and character limits instead of
// wedging scheduled consolidation, while still failing visibly with typed
// categories when even a single turn exceeds the budget or an LLM response
// truncates.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  applyMatchedObservationWithEvidence,
  buildObservationDocument,
  deduplicateRunObservations,
  fitTurnsToConsolidationBudget,
  matchExistingCanonicalObservationKey,
  MAX_OBSERVATION_SOURCE_CHARS,
  reconcileObservationCandidate,
  selectExistingObservationsForPrompt,
} from "../../apps/worker/src/memory/consolidation.ts";
import {
  cosineSimilarity,
  parsePgVector,
} from "../../apps/worker/src/memory/embeddings.ts";
import {
  assertCompleteResponse,
  isRetryableFactExtractionError,
  isSplittableFactExtractionError,
} from "../../apps/worker/src/memory/extraction.ts";
import {
  memoryErrorCategory,
  MemoryLlmTruncatedError,
  MemorySourceBudgetError,
} from "../../apps/worker/src/memory/errors.ts";
import {
  buildObservationConsolidationPrompt,
  parseObservationConsolidationOutput,
  renderFactInput,
} from "../../apps/worker/src/memory/prompts.ts";

function makeTurn(index) {
  const start = new Date(Date.UTC(2026, 10, 1, 12, index, 0));
  const end = new Date(start.getTime() + 5_000);
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return {
    turnId: id,
    turnKey: id,
    startAt: start,
    endAt: end,
    userText: `user turn ${index}`,
    assistantText: `assistant turn ${index}`,
    sourceMessageIds: [`msg-u-${index}`, `msg-a-${index}`],
  };
}

function makeFact(turn, factIndex, claim = `Fact ${factIndex} from ${turn.turnKey}`) {
  return {
    id: `fact-id-${turn.turnKey}-${factIndex}`,
    factKey: `fk-${turn.turnKey.slice(-4)}-${factIndex}`,
    turnId: turn.turnId,
    turnKey: turn.turnKey,
    articleReactionId: null,
    subject: "user",
    kind: "preference",
    claim,
    topics: ["general"],
    condition: null,
    consequence: null,
    observedAt: turn.endAt,
    explicitness: "explicit",
    evidenceBasis: "direct",
    extractionVersion: "memory-facts-prompt-v7",
    ingestVersion: "v1",
  };
}

function renderedLengthOf(facts) {
  return renderFactInput(
    facts.map((fact) => ({
      id: fact.factKey,
      subject: fact.subject,
      kind: fact.kind,
      claim: fact.claim,
      topics: fact.topics,
      condition: fact.condition ?? undefined,
      consequence: fact.consequence ?? undefined,
      observedAt: fact.observedAt,
      turnId: fact.turnKey,
    })),
  ).length;
}

describe("fitTurnsToConsolidationBudget", () => {
  it("returns all turns and facts unchanged when within budget", () => {
    const turns = [makeTurn(1), makeTurn(2), makeTurn(3)];
    const facts = [makeFact(turns[0], 1), makeFact(turns[1], 1), makeFact(turns[2], 1)];

    const fitted = fitTurnsToConsolidationBudget(turns, facts, {
      maxFacts: 160,
      maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
    });

    assert.deepEqual(fitted.turns, turns);
    assert.deepEqual(fitted.facts, facts);
    assert.equal(fitted.trimmedTurns, 0);
    assert.equal(fitted.trimmedFacts, 0);
    assert.equal(fitted.sourceChars, renderedLengthOf(facts));
  });

  it("returns all turns with zero facts when no turn-sourced facts exist", () => {
    const turns = [makeTurn(1), makeTurn(2)];
    const articleOnlyFact = { ...makeFact(turns[0], 1), turnId: null, turnKey: null };

    const fitted = fitTurnsToConsolidationBudget(turns, [articleOnlyFact], {
      maxFacts: 10,
      maxSourceChars: 10_000,
    });

    assert.deepEqual(fitted.turns, turns);
    assert.deepEqual(fitted.facts, []);
    assert.equal(fitted.sourceChars, 0);
    assert.equal(fitted.trimmedTurns, 0);
    assert.equal(fitted.trimmedFacts, 0);
  });

  it("drops oldest turns to stay within maxFacts while preserving oldest-first order", () => {
    // 4 turns with 50, 50, 50, 20 facts = 170 total (> 160 limit).
    const turns = [makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4)];
    const counts = [50, 50, 50, 20];
    const facts = turns.flatMap((turn, idx) =>
      Array.from({ length: counts[idx] }, (_, f) => makeFact(turn, f)),
    );

    const fitted = fitTurnsToConsolidationBudget(turns, facts, {
      maxFacts: 160,
      maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
    });

    assert.deepEqual(
      fitted.turns.map((t) => t.turnKey),
      [turns[1].turnKey, turns[2].turnKey, turns[3].turnKey],
    );
    assert.equal(fitted.facts.length, 120);
    assert.equal(fitted.trimmedTurns, 1);
    assert.equal(fitted.trimmedFacts, 50);
    assert.equal(fitted.sourceChars, renderedLengthOf(fitted.facts));
  });

  it("drops oldest turns to stay within maxSourceChars with exact rendered length", () => {
    const turns = [makeTurn(1), makeTurn(2), makeTurn(3)];
    const f1 = makeFact(turns[0], 1, "Oldest " + "a".repeat(200));
    const f2 = makeFact(turns[1], 1, "Middle " + "b".repeat(200));
    const f3 = makeFact(turns[2], 1, "Newest " + "c".repeat(200));

    const twoNewestLen = renderedLengthOf([f2, f3]);
    const fitted = fitTurnsToConsolidationBudget(turns, [f1, f2, f3], {
      maxFacts: 100,
      maxSourceChars: twoNewestLen,
    });

    assert.deepEqual(
      fitted.turns.map((t) => t.turnKey),
      [turns[1].turnKey, turns[2].turnKey],
    );
    assert.deepEqual(fitted.facts, [f2, f3]);
    assert.equal(fitted.trimmedTurns, 1);
    assert.equal(fitted.trimmedFacts, 1);
    assert.equal(fitted.sourceChars, twoNewestLen);

    // One char tighter drops turn 2 as well, keeping only turn 3.
    const tighter = fitTurnsToConsolidationBudget(turns, [f1, f2, f3], {
      maxFacts: 100,
      maxSourceChars: twoNewestLen - 1,
    });
    assert.deepEqual(
      tighter.turns.map((t) => t.turnKey),
      [turns[2].turnKey],
    );
    assert.deepEqual(tighter.facts, [f3]);
    assert.equal(tighter.sourceChars, renderedLengthOf([f3]));
  });

  it("keeps trailing zero-fact turns alongside fitted newest turns", () => {
    const turns = [makeTurn(1), makeTurn(2), makeTurn(3)];
    const facts = [
      makeFact(turns[0], 1),
      makeFact(turns[0], 2),
      makeFact(turns[1], 1),
      makeFact(turns[1], 2),
    ];

    const fitted = fitTurnsToConsolidationBudget(turns, facts, {
      maxFacts: 2,
      maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
    });

    assert.deepEqual(
      fitted.turns.map((t) => t.turnKey),
      [turns[1].turnKey, turns[2].turnKey],
    );
    assert.equal(fitted.facts.length, 2);
    assert.equal(fitted.trimmedTurns, 1);
    assert.equal(fitted.trimmedFacts, 2);
  });

  it("throws MemorySourceBudgetError when even the newest turn with facts exceeds budget", () => {
    const turns = [makeTurn(1), makeTurn(2), makeTurn(3)];
    const facts = [
      makeFact(turns[0], 1),
      makeFact(turns[1], 1),
      makeFact(turns[1], 2),
      makeFact(turns[1], 3),
      // turns[2] intentionally has 0 facts; turns[1] is the newest turn with facts
    ];

    assert.throws(
      () =>
        fitTurnsToConsolidationBudget(turns, facts, {
          maxFacts: 2,
          maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
        }),
      (error) =>
        error instanceof MemorySourceBudgetError &&
        memoryErrorCategory(error) === "source_budget_exceeded",
    );

    assert.throws(
      () =>
        fitTurnsToConsolidationBudget([turns[0]], [makeFact(turns[0], 1)], {
          maxFacts: 10,
          maxSourceChars: 10,
        }),
      (error) =>
        error instanceof MemorySourceBudgetError &&
        memoryErrorCategory(error) === "source_budget_exceeded",
    );
  });
});

describe("assertCompleteResponse truncation classification", () => {
  it("throws MemoryLlmTruncatedError and preserves retry/split predicates", () => {
    assert.doesNotThrow(() => assertCompleteResponse("stop", "Memory task"));
    assert.doesNotThrow(() => assertCompleteResponse(null, "Memory task"));

    let caught = null;
    try {
      assertCompleteResponse("length", "Memory observation consolidation");
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof MemoryLlmTruncatedError);
    assert.equal(memoryErrorCategory(caught), "llm_output_truncated");
    assert.equal(isRetryableFactExtractionError(caught), true);
    assert.equal(isSplittableFactExtractionError(caught), true);
  });
});

describe("canonical observation identity reconciliation during consolidation", () => {
  const existing = [
    {
      observationKey: "obs-key-college",
      subject: "user",
      kind: "fact",
      claim: "User read Lord of the Rings during his one year of college and had a bad time after a breakup.",
      sourceFactIds: ["fk-1", "fk-2", "fk-3"],
      lastObservedAt: new Date("2026-11-23T20:00:00.000Z"),
    },
    {
      observationKey: "obs-key-couch",
      subject: "user",
      kind: "preference",
      claim: "User lives alone and likes the end of the couch lined up with the TV for watching movies.",
      sourceFactIds: ["fk-10", "fk-11"],
      lastObservedAt: new Date("2026-11-23T19:00:00.000Z"),
    },
  ];

  it("reuses an existing canonical observation key on near-duplicate rewording or >=50% fact overlap", () => {
    assert.equal(
      matchExistingCanonicalObservationKey(
        {
          subject: "user",
          kind: "fact",
          claim: "User went to college for one year, read Lord of the Rings, and had a bad time after a breakup.",
          sourceFactIds: ["fk-99"],
        },
        existing,
      ),
      "obs-key-college",
    );
    assert.equal(
      matchExistingCanonicalObservationKey(
        {
          subject: "user",
          kind: "preference",
          claim: "Completely rewritten summary about his favorite living room spot.",
          sourceFactIds: ["fk-10", "fk-12"],
        },
        existing,
      ),
      "obs-key-couch",
    );
  });

  it("never matches across subject boundaries or unrelated observations", () => {
    assert.equal(
      matchExistingCanonicalObservationKey(
        {
          subject: "assistant",
          kind: "fact",
          claim: "User read Lord of the Rings during his one year of college and had a bad time after a breakup.",
          sourceFactIds: ["fk-1", "fk-2"],
        },
        existing,
      ),
      null,
    );
    assert.equal(
      matchExistingCanonicalObservationKey(
        {
          subject: "user",
          kind: "preference",
          claim: "User builds modular synthesizers in his spare time.",
          sourceFactIds: ["fk-50", "fk-51"],
        },
        existing,
      ),
      null,
    );
  });

  it("includes existing active observations in the consolidation prompt when supplied", () => {
    const prompt = buildObservationConsolidationPrompt(
      "SYSTEM",
      "FACT BLOCK",
      "- [E1] [user/fact] Existing claim",
    );
    assert.match(prompt.messages[0].content, /EXISTING ACTIVE OBSERVATIONS/);
    assert.match(prompt.messages[0].content, /revisesExistingId/);
    assert.match(prompt.messages[0].content, /\[E1\] \[user\/fact\] Existing claim/);
    assert.match(prompt.messages[0].content, /single topic in 1–2 concise sentences/);
  });

  it("ranks existing observations by relevance + recency reserve with [E#] handles", () => {
    const refs = [
      {
        observationKey: "obs-old-unrelated",
        subject: "user",
        kind: "fact",
        claim: "User learned woodworking during a summer workshop years ago.",
        sourceFactIds: ["fk-u1"],
        topics: ["woodworking"],
        lastObservedAt: new Date("2026-10-01T10:00:00.000Z"),
        embedding: [0, 0, 1, 0],
      },
      {
        observationKey: "obs-relevant-coffee",
        subject: "user",
        kind: "preference",
        claim: "User prefers single-origin pour-over coffee every afternoon.",
        sourceFactIds: ["fk-c1"],
        topics: ["coffee"],
        lastObservedAt: new Date("2026-10-05T10:00:00.000Z"),
        embedding: [1, 0, 0, 0],
      },
      {
        observationKey: "obs-newest-reserve",
        subject: "user",
        kind: "fact",
        claim: "User recently adopted an orange tabby cat named Milo.",
        sourceFactIds: ["fk-p1"],
        topics: ["pets"],
        lastObservedAt: new Date("2026-11-28T10:00:00.000Z"),
        embedding: [0, 1, 0, 0],
      },
    ];
    const selected = selectExistingObservationsForPrompt(
      refs,
      [
        {
          subject: "user",
          claim: "User bought light-roast pour-over beans.",
          topics: ["coffee"],
          embedding: [0.98, 0, 0.19, 0],
        },
      ],
      { maxChars: 220, recentReserve: 1 },
    );
    assert.ok(selected.text.includes("obs-") === false);
    assert.ok(selected.text.includes("[E1]"));
    assert.ok(selected.text.includes("[E2]"));
    assert.equal(selected.handleToReference.size, 2);
    const chosenKeys = new Set(
      [...selected.handleToReference.values()].map((ref) => ref.observationKey),
    );
    assert.ok(chosenKeys.has("obs-relevant-coffee"));
    assert.ok(chosenKeys.has("obs-newest-reserve"));
    assert.ok(!chosenKeys.has("obs-old-unrelated"));
  });

  it("reconciles candidates by handle, cross-kind lexical match, fact overlap, and semantic similarity", () => {
    const vecBase = [1, 0, 0, 0];
    const vecHigh = [0.94, Math.sqrt(1 - 0.94 * 0.94), 0, 0];
    const vecAssisted = [0.9, Math.sqrt(1 - 0.9 * 0.9), 0, 0];
    const vecLow = [0.85, Math.sqrt(1 - 0.85 * 0.85), 0, 0];
    const vecOrthogonal = [0, 1, 0, 0];

    const refs = [
      {
        observationKey: "obs-coffee",
        subject: "user",
        kind: "preference",
        claim: "User enjoys brewing pour-over coffee in the morning.",
        sourceFactIds: ["fk-1", "fk-2", "fk-3", "fk-4"],
        lastObservedAt: new Date("2026-11-20T12:00:00.000Z"),
        embedding: vecBase,
      },
      {
        observationKey: "obs-piano",
        subject: "user",
        kind: "habit",
        claim: "User practices jazz scales on the upright piano nightly.",
        sourceFactIds: ["fk-10", "fk-11"],
        lastObservedAt: new Date("2026-11-22T12:00:00.000Z"),
        embedding: vecOrthogonal,
      },
    ];
    const handleMap = new Map([["E1", refs[1]]]);

    // 1. Explicit [E#] handle wins (tolerates lowercase and brackets), rejects cross-subject handle.
    const handleMatch = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "Completely new wording about evening keyboard practice.",
        sourceFactIds: ["fk-90", "fk-91"],
        revisesExistingId: "[e1]",
      },
      refs,
      { handleToReference: handleMap },
    );
    assert.deepEqual(handleMatch, {
      observationKey: "obs-piano",
      kind: "habit",
      sourceFactIds: ["fk-10", "fk-11"],
      reason: "explicit_handle",
    });
    assert.equal(
      reconcileObservationCandidate(
        {
          subject: "assistant",
          kind: "fact",
          claim: "Totally unrelated",
          sourceFactIds: ["fk-92"],
          revisesExistingId: "E1",
        },
        refs,
        { handleToReference: handleMap },
      ),
      null,
    );

    // 2. Cross-kind lexical near-duplicate matches across kind boundaries.
    const crossKindLexical = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "habit",
        claim: "User brews pour-over coffee every morning.",
        sourceFactIds: ["fk-50", "fk-51"],
      },
      refs,
    );
    assert.equal(crossKindLexical?.observationKey, "obs-coffee");
    assert.equal(crossKindLexical?.kind, "preference");
    assert.equal(crossKindLexical?.reason, "lexical_duplicate");

    // 3. Same-kind >=50% fact overlap matches even without lexical similarity;
    // cross-kind >=75% overlap requires lexical/semantic confirmation.
    const sameKindOverlap = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "preference",
        claim: "Morning beverage ritual has become a daily fixture.",
        sourceFactIds: ["fk-1", "fk-2"],
      },
      refs,
    );
    assert.equal(sameKindOverlap?.observationKey, "obs-coffee");
    assert.equal(sameKindOverlap?.reason, "fact_overlap");

    const crossKindOverlapConfirmed = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "User improvises jazz progressions and chord voicings on a vintage electric piano after work on weekdays.",
        sourceFactIds: ["fk-10", "fk-11"],
      },
      refs,
    );
    assert.equal(crossKindOverlapConfirmed?.observationKey, "obs-piano");
    assert.equal(crossKindOverlapConfirmed?.reason, "fact_overlap");

    const crossKindOverlapUnrelated = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "User prefers hiking coastal redwood trails in autumn.",
        sourceFactIds: ["fk-10", "fk-11"],
      },
      refs,
    );
    assert.equal(crossKindOverlapUnrelated, null);

    // 4. Semantic vector similarity: >= 0.93 high threshold, >= 0.89 + >= 0.35 token overlap, <= 0.85 rejected.
    const semanticHigh = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "Freshly ground manual drip carafe starts his workday.",
        sourceFactIds: ["fk-70", "fk-71"],
        embedding: vecHigh,
      },
      refs,
    );
    assert.equal(semanticHigh?.observationKey, "obs-coffee");
    assert.equal(semanticHigh?.reason, "semantic_similarity");

    const semanticAssisted = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "User prefers pour-over extraction methods with ceramic drippers and gooseneck kettles on sunny weekends.",
        sourceFactIds: ["fk-72", "fk-73"],
        embedding: vecAssisted,
      },
      refs,
    );
    assert.equal(semanticAssisted?.observationKey, "obs-coffee");
    assert.equal(semanticAssisted?.reason, "semantic_similarity");

    const semanticTooLow = reconcileObservationCandidate(
      {
        subject: "user",
        kind: "fact",
        claim: "User likes espresso blends.",
        sourceFactIds: ["fk-74", "fk-75"],
        embedding: vecLow,
      },
      refs,
    );
    assert.equal(semanticTooLow, null);
  });

  it("accumulates compatible historical evidence and preserves promotion compatibility", () => {
    const behavior = { timezone: "UTC", dayStartHour: 4 };
    const run = {
      runId: "run-acc",
      observationSetId: "os-acc",
      factSetId: "fs-acc",
      consolidationVersion: "memory-observations-prompt-v10",
    };
    const turnDay1a = {
      ...makeTurn(1),
      endAt: new Date("2026-11-10T10:00:00.000Z"),
    };
    const turnDay1b = {
      ...makeTurn(2),
      endAt: new Date("2026-11-10T16:00:00.000Z"),
    };
    const turnDay2 = {
      ...makeTurn(3),
      endAt: new Date("2026-11-15T12:00:00.000Z"),
    };
    const f1 = makeFact(turnDay1a, 1, "User drinks green tea in the afternoon.");
    const f2 = makeFact(turnDay1b, 1, "User brewed jasmine green tea.");
    const fHist = makeFact(turnDay2, 1, "User keeps loose-leaf green tea at work.");
    const factsById = new Map([
      [f1.factKey, f1],
      [f2.factKey, f2],
      [fHist.factKey, fHist],
    ]);

    const newObs = buildObservationDocument(
      {
        subject: "user",
        kind: "preference",
        claim: "User drinks loose-leaf green tea regularly.",
        topics: ["tea"],
        sourceFactIds: [f1.factKey, f2.factKey],
        contradictionFactIds: [],
      },
      factsById,
      run,
      behavior,
    ).observation;

    // Cross-kind match onto "habit" with historical multi-day fact accumulates evidence & keeps match.kind.
    const withHistory = applyMatchedObservationWithEvidence({
      observation: newObs,
      match: {
        observationKey: "obs-existing-tea",
        kind: "habit",
        sourceFactIds: [fHist.factKey],
        reason: "lexical_duplicate",
      },
      compatibleHistoricalKeys: [fHist.factKey],
      factsById,
      run,
      behavior,
    });
    assert.equal(withHistory.observationKey, "obs-existing-tea");
    assert.equal(withHistory.kind, "habit");
    assert.equal(withHistory.distinctDayCount, 2);
    assert.deepEqual(withHistory.sourceFactIds, [f1.factKey, f2.factKey, fHist.factKey]);

    // When historical facts are unavailable (1 day only), falls back to eligible observation.kind while keeping matched key.
    const withoutHistory = applyMatchedObservationWithEvidence({
      observation: newObs,
      match: {
        observationKey: "obs-existing-tea",
        kind: "habit",
        sourceFactIds: [fHist.factKey],
        reason: "lexical_duplicate",
      },
      compatibleHistoricalKeys: [],
      factsById,
      run,
      behavior,
    });
    assert.equal(withoutHistory.observationKey, "obs-existing-tea");
    assert.equal(withoutHistory.kind, "preference");
    assert.deepEqual(withoutHistory.sourceFactIds, [f1.factKey, f2.factKey]);
  });

  it("collapses within-run duplicates (lexical and semantic), preferring matched keys", () => {
    const behavior = { timezone: "UTC", dayStartHour: 4 };
    const run = {
      runId: "run-dedup",
      observationSetId: "os-dedup",
      factSetId: "fs-dedup",
      consolidationVersion: "memory-observations-prompt-v10",
    };
    const t1 = makeTurn(1);
    const t2 = makeTurn(2);
    const t3 = makeTurn(3);
    const t4 = makeTurn(4);
    const f1 = makeFact(t1, 1, "Fact one");
    const f2 = makeFact(t2, 1, "Fact two");
    const f3 = makeFact(t3, 1, "Fact three");
    const f4 = makeFact(t4, 1, "Fact four");
    const factsById = new Map([
      [f1.factKey, f1],
      [f2.factKey, f2],
      [f3.factKey, f3],
      [f4.factKey, f4],
    ]);

    const first = buildObservationDocument(
      {
        subject: "user",
        kind: "fact",
        claim: "User runs five miles around the park lake.",
        topics: ["running"],
        sourceFactIds: [f1.factKey, f2.factKey],
        contradictionFactIds: [],
      },
      factsById,
      run,
      behavior,
    ).observation;
    const secondMatched = {
      ...buildObservationDocument(
        {
          subject: "user",
          kind: "habit",
          claim: "User regularly runs 5 miles along the waterfront trail.",
          topics: ["running"],
          sourceFactIds: [f3.factKey, f4.factKey],
          contradictionFactIds: [],
        },
        factsById,
        run,
        behavior,
      ).observation,
      observationKey: "canonical-run-existing",
    };

    const collapsed = deduplicateRunObservations(
      [first, secondMatched],
      factsById,
      run,
      behavior,
      {
        matchedKeys: new Set(["canonical-run-existing"]),
        embeddingsByIndex: new Map([
          [0, [1, 0, 0, 0]],
          [1, [0.95, Math.sqrt(1 - 0.95 * 0.95), 0, 0]],
        ]),
      },
    );
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0].observationKey, "canonical-run-existing");
    assert.equal(collapsed[0].sourceFactIds.length, 4);
  });

  it("parses optional revisesExistingId in consolidation outputs and handles pgvector math", () => {
    const parsed = parseObservationConsolidationOutput(
      JSON.stringify({
        observations: [
          {
            subject: "user",
            kind: "preference",
            claim: "User likes chamomile tea before bed.",
            topics: ["tea"],
            condition: null,
            consequence: null,
            sourceFactIds: ["fk-1", "fk-2"],
            contradictionFactIds: [],
            revisesExistingId: " E2 ",
          },
          {
            subject: "user",
            kind: "fact",
            claim: "User speaks two languages at home.",
            topics: ["languages"],
            condition: null,
            consequence: null,
            sourceFactIds: ["fk-3", "fk-4"],
            contradictionFactIds: [],
            revisesExistingId: "",
          },
        ],
      }),
      ["user"],
    );
    assert.equal(parsed.observations[0]?.revisesExistingId, "E2");
    assert.equal(parsed.observations[1]?.revisesExistingId, undefined);

    assert.deepEqual(parsePgVector("[0.25, -0.5, 1]"), [0.25, -0.5, 1]);
    assert.deepEqual(parsePgVector([1, 0]), [1, 0]);
    assert.equal(parsePgVector("[]"), null);
    assert.equal(parsePgVector("[NaN, 1]"), null);
    assert.equal(parsePgVector("not-a-vector"), null);

    const exact = cosineSimilarity([3, 4], [6, 8]);
    assert.ok(exact !== null && Math.abs(exact - 1) < 1e-12);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), null);
    assert.equal(cosineSimilarity([0, 0], [1, 0]), null);
  });
});
