// Unit tests for the temporal summary prompt pieces and the coverage-v4
// selection: response parsing, rendering with the configured user label,
// budget scaling, turn-pair building, and bounded coverage selection.
// Deterministic — no database, no network.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildTemporalSummaryPrompt,
  buildTemporalSummaryResponseFormat,
  getTemporalPrefix,
  parseTemporalSummaryOutput,
  renderTemporalSummary,
} from "../../apps/worker/src/memory/prompts.ts";
import {
  buildTurnPairs,
  getSummaryBudget,
  selectCoveragePairs,
  splitSource,
} from "../../apps/worker/src/memory/temporal/generator.ts";
import {
  getCurrentLeafPeriod,
  getTemporalPeriod,
} from "../../apps/worker/src/memory/temporal/periods.ts";
import {
  getOpenPeriodContinuitySection,
  loadOpenPeriodContinuityFacts,
  mergeTemporalRecentMemories,
  renderOpenPeriodFactsSection,
  selectOpenPeriodFacts,
} from "../../apps/worker/src/memory/temporal/open-period.ts";

const NY4 = { timezone: "America/New_York", dayStartHour: 4 };

function output(overrides = {}) {
  return {
    eventsAndFeelings: "We talked for a long time and it felt good.",
    learnedFacts: "You are left-handed.",
    discoveredPreferences: "You prefer winter.",
    ...overrides,
  };
}

describe("temporal summary prompts", () => {
  const period = getTemporalPeriod("day", new Date("2026-06-17T18:00:00Z"), NY4);

  it("labels the periods with application-owned openers", () => {
    assert.equal(getTemporalPrefix("night"), "Last night");
    assert.equal(getTemporalPrefix("morning"), "This morning");
    assert.equal(getTemporalPrefix("afternoon"), "This afternoon");
    assert.equal(getTemporalPrefix("day"), "Yesterday");
    assert.equal(getTemporalPrefix("week"), "Last week");
    assert.equal(getTemporalPrefix("month"), "Last month");
  });

  it("embeds the period window and source material in the user message", () => {
    const spec = buildTemporalSummaryPrompt(
      "SYSTEM",
      period,
      "SOURCE BODY",
      1200,
    );
    assert.equal(spec.systemPrompt, "SYSTEM");
    assert.equal(spec.messages.length, 1);
    assert.ok(spec.messages[0].content.includes("Memory period: day"));
    assert.ok(spec.messages[0].content.includes("SOURCE MATERIAL"));
    assert.ok(spec.messages[0].content.includes("SOURCE BODY"));
    assert.ok(spec.messages[0].content.includes(period.startAt.toISOString()));
    assert.ok(spec.messages[0].content.includes(period.endAt.toISOString()));
  });

  it("bounds the schema fields by the memory budget", () => {
    const format = buildTemporalSummaryResponseFormat(1500);
    const properties = format.json_schema.schema.properties;
    assert.equal(properties.eventsAndFeelings.maxLength, 1500);
    assert.deepEqual(format.json_schema.schema.required, [
      "eventsAndFeelings",
      "learnedFacts",
      "discoveredPreferences",
    ]);
  });

  it("parses the three-field output and rejects empty output", () => {
    const parsed = parseTemporalSummaryOutput(JSON.stringify(output()));
    assert.equal(parsed.learnedFacts, "You are left-handed.");
    assert.throws(
      () => parseTemporalSummaryOutput(JSON.stringify({ eventsAndFeelings: "", learnedFacts: "", discoveredPreferences: "" })),
      /empty/,
    );
    assert.throws(
      () => parseTemporalSummaryOutput(JSON.stringify({ eventsAndFeelings: "x", learnedFacts: "y" })),
      /schema/,
    );
    assert.throws(() => parseTemporalSummaryOutput("not json"), /JSON/);
  });

  it("renders with the configured user label and normalizes second person", () => {
    const rendered = renderTemporalSummary(
      period,
      output({
        learnedFacts: "you are left-handed, and your sister visited",
      }),
      2000,
      "Sam",
    );
    assert.ok(rendered.startsWith("Yesterday, "));
    assert.ok(rendered.includes("Sam is left-handed"));
    assert.ok(rendered.includes("Sam's sister visited"));
    assert.ok(!/\byou\b/i.test(rendered));
    // Structured fields keep their labels; events first without one.
    assert.ok(rendered.includes("What I learned:"));
    assert.ok(rendered.includes("Preferences I noticed:"));
  });

  it("preserves second-person pronouns inside quoted dialogue, sentences already naming the user, and fixed idioms", () => {
    const rendered = renderTemporalSummary(
      period,
      output({
        eventsAndFeelings:
          "When Sam said, 'Haha yeah you get me,' that landed warmly for me. Sam kissed my forehead and began, yeah honestly with you, and trailed off. I teased that all yours was a dangerous thing to say to me.",
        learnedFacts: "you are left-handed.",
        discoveredPreferences: "You prefer winter.",
      }),
      2000,
      "Sam",
    );
    assert.ok(rendered.includes("When Sam said, 'Haha yeah you get me,' that landed warmly for me."));
    assert.ok(rendered.includes("Sam kissed my forehead and began, yeah honestly with you, and trailed off."));
    assert.ok(rendered.includes("I teased that all yours was a dangerous thing to say to me."));
    assert.ok(rendered.includes("What I learned: Sam is left-handed."));
    assert.ok(rendered.includes("Preferences I noticed: Sam prefer winter."));
  });

  it("strips a model-added repeated opener", () => {
    const rendered = renderTemporalSummary(
      period,
      output({ eventsAndFeelings: "Yesterday, we talked." }),
      2000,
      "Sam",
    );
    assert.ok(!rendered.startsWith("Yesterday, Yesterday"));
    assert.ok(rendered.startsWith("Yesterday, we talked"));
  });

  it("rejects detached attribution and non-first-person prose", () => {
    assert.throws(
      () =>
        renderTemporalSummary(
          period,
          output({ eventsAndFeelings: "The user and the assistant talked." }),
          2000,
          "Sam",
        ),
      /detached third-person attribution/,
    );
    assert.throws(
      () =>
        renderTemporalSummary(
          period,
          output({
            eventsAndFeelings: "Sam and everyone had fun.",
            learnedFacts: "",
            discoveredPreferences: "",
          }),
          2000,
          "Sam",
        ),
      /not written in first person/,
    );
  });

  it("scales the budget with message count and clamps it", () => {
    const tiny = getSummaryBudget(2);
    assert.equal(tiny.maxTokens, 6000);
    assert.equal(tiny.maxMemoryChars, 600);
    assert.deepEqual(getSummaryBudget(0), getSummaryBudget(1));

    const small = getSummaryBudget(10);
    assert.equal(small.maxTokens, 6000);
    assert.equal(small.maxMemoryChars, 680);

    const medium = getSummaryBudget(40);
    assert.equal(medium.maxTokens, 6000);
    assert.equal(medium.maxMemoryChars, 1220);

    const large = getSummaryBudget(2000);
    assert.equal(large.maxTokens, 8000);
    assert.equal(large.maxMemoryChars, 1800);
  });
});

describe("coverage-v4 selection", () => {
  function message(index, turnId, role, content, minutes) {
    return {
      id: `m${String(index)}`,
      turnId,
      role,
      content,
      createdAt: new Date(Date.parse("2026-06-15T08:00:00Z") + minutes * 60_000),
      turnCompleted: true,
    };
  }

  it("groups messages into turn pairs with segments and scores", () => {
    const messages = [];
    for (let turn = 0; turn < 8; turn += 1) {
      messages.push(message(turn * 2, `t${String(turn)}`, "user", `hello ${String(turn)}`, turn * 30));
      messages.push(message(turn * 2 + 1, `t${String(turn)}`, "assistant", `hi ${String(turn)}?`, turn * 30 + 5));
    }
    const pairs = buildTurnPairs(messages);
    assert.equal(pairs.length, 8);
    // Four segments over eight pairs: two pairs per segment.
    assert.deepEqual(
      pairs.map((pair) => pair.segment),
      [0, 0, 1, 1, 2, 2, 3, 3],
    );
    // The last segment outranks earlier ones; unfinished threads (the "?" in
    // each assistant reply) add score.
    for (const pair of pairs) assert.ok(pair.score > 0);
  });

  it("falls back to per-message grouping for unassigned messages", () => {
    const pairs = buildTurnPairs([
      message(0, null, "user", "loose message", 0),
    ]);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].id, "message-0");
    assert.equal(pairs[0].userText, "loose message");
    assert.equal(pairs[0].assistantText, "");
  });

  it("caps the selection at twelve pairs with three per segment", () => {
    const messages = [];
    for (let turn = 0; turn < 40; turn += 1) {
      messages.push(message(turn * 2, `t${String(turn)}`, "user", `msg ${String(turn)}`, turn * 10));
      messages.push(message(turn * 2 + 1, `t${String(turn)}`, "assistant", `reply ${String(turn)}`, turn * 10 + 3));
    }
    const pairs = buildTurnPairs(messages);
    const selected = selectCoveragePairs(pairs);
    assert.equal(selected.length, 12);
    const perSegment = [0, 0, 0, 0];
    for (const pair of selected) perSegment[pair.segment] += 1;
    for (const count of perSegment) assert.ok(count <= 3);
    // Selected pairs are returned oldest first.
    for (let index = 1; index < selected.length; index += 1) {
      assert.ok(selected[index - 1].startAt.getTime() <= selected[index].startAt.getTime());
    }
  });

  it("splits oversized unit lists into bounded chunks", () => {
    const units = Array.from({ length: 7 }, (_, index) => ({
      sourceIds: [`s${String(index)}`],
      text: "x".repeat(100),
    }));
    // 400_000 cap: small units stay in one chunk.
    assert.equal(splitSource(units).length, 1);
    const huge = [
      { sourceIds: ["a"], text: "x".repeat(250_000) },
      { sourceIds: ["b"], text: "x".repeat(250_000) },
    ];
    const chunks = splitSource(huge);
    assert.equal(chunks.length, 2);
    assert.deepEqual(splitSource([]), [[]]);
  });
});

describe("open-period continuity", () => {
  function fact(overrides = {}) {
    return {
      id: "f-1",
      turnId: "00000000-0000-0000-0000-000000000001",
      subjectId: "user",
      subjectRole: "user",
      sourceLabel: "Sam",
      kind: "fact",
      claim: "Sam visited the natural history museum.",
      observedAt: new Date("2026-12-26T23:20:00Z"), // 6:20 PM EST
      ...overrides,
    };
  }

  it("resolves the currently open leaf period including late-night rollover", () => {
    // 2026-12-26 09:00 EST -> morning [04:00, 12:00)
    const morning = getCurrentLeafPeriod(new Date("2026-12-26T14:00:00Z"), NY4);
    assert.equal(morning.kind, "morning");
    assert.equal(morning.periodKey, "2026-12-26-morning");

    // 2026-12-26 12:00 EST exact boundary -> afternoon [12:00, 17:00)
    const noon = getCurrentLeafPeriod(new Date("2026-12-26T17:00:00Z"), NY4);
    assert.equal(noon.kind, "afternoon");
    assert.equal(noon.periodKey, "2026-12-26-afternoon");

    // 2026-12-26 23:00 EST -> night [17:00, next 04:00)
    const evening = getCurrentLeafPeriod(new Date("2026-12-27T04:00:00Z"), NY4);
    assert.equal(evening.kind, "night");
    assert.equal(evening.periodKey, "2026-12-26-night");

    // 2026-12-27 01:30 EST (before dayStartHour 4) -> still 2026-12-26-night
    const lateNight = getCurrentLeafPeriod(new Date("2026-12-27T06:30:00Z"), NY4);
    assert.equal(lateNight.kind, "night");
    assert.equal(lateNight.periodKey, "2026-12-26-night");

    // 2026-12-27 04:00 EST -> new behavioral day morning
    const nextMorning = getCurrentLeafPeriod(new Date("2026-12-27T09:00:00Z"), NY4);
    assert.equal(nextMorning.kind, "morning");
    assert.equal(nextMorning.periodKey, "2026-12-27-morning");
  });

  it("excludes interaction beats and picks the highest-signal fact per turn", () => {
    const selected = selectOpenPeriodFacts([
      fact({
        id: "f-inter",
        turnId: "t1",
        kind: "observed_interaction",
        claim: "Raw roleplay beat that must stay excluded.",
      }),
      fact({
        id: "f-cond",
        turnId: "t1",
        kind: "conditional_pattern",
        claim: "Physical reflex that must stay excluded.",
      }),
      fact({
        id: "f-pref",
        turnId: "t1",
        subjectRole: "assistant",
        sourceLabel: "Alex",
        kind: "preference",
        claim: "Assistant reflection on the same turn.",
      }),
      fact({
        id: "f-user-fact",
        turnId: "t1",
        subjectRole: "user",
        sourceLabel: "Sam",
        kind: "fact",
        claim: "Sam saw seven fossils at the museum.",
      }),
      fact({
        id: "f-t2",
        turnId: "t2",
        subjectRole: "assistant",
        sourceLabel: "Alex",
        kind: "preference",
        claim: "Alex enjoyed hearing about the fossils.",
        observedAt: new Date("2026-12-26T23:25:00Z"),
      }),
    ], { timezone: "America/New_York" });

    assert.equal(selected.length, 2);
    assert.equal(selected[0].id, "f-user-fact");
    assert.equal(selected[1].id, "f-t2");
  });

  it("narrows to fact turns when enough factual turns exist and spreads across early + recent turns", () => {
    const baseMs = Date.parse("2026-12-26T22:15:00Z"); // 5:15 PM EST
    const items = [];
    for (let i = 0; i < 16; i += 1) {
      items.push(
        fact({
          id: `f-${String(i).padStart(2, "0")}`,
          turnId: `t-${String(i).padStart(2, "0")}`,
          subjectRole: i % 3 === 0 ? "assistant" : "user",
          sourceLabel: i % 3 === 0 ? "Alex" : "Sam",
          kind: "fact",
          claim: `Topic number ${String(i)} discussed earlier tonight.`,
          observedAt: new Date(baseMs + i * 10 * 60_000),
        }),
      );
    }
    // Add a preference-only turn that should be dropped once >=4 fact turns exist.
    items.push(
      fact({
        id: "f-pref-only",
        turnId: "t-pref",
        subjectRole: "assistant",
        sourceLabel: "Alex",
        kind: "preference",
        claim: "Passing preference from a roleplay turn.",
        observedAt: new Date(baseMs + 5 * 60_000),
      }),
    );

    const selected = selectOpenPeriodFacts(items, {
      maxItems: 8,
      maxChars: 1500,
      timezone: "America/New_York",
    });

    assert.equal(selected.length, 8);
    assert.ok(!selected.some((item) => item.id === "f-pref-only"));
    // Keeps earliest sampled user turn and the newest 4 turns in chronological order.
    assert.equal(selected[0].id, "f-01");
    assert.equal(selected[selected.length - 1].id, "f-15");
    for (let i = 1; i < selected.length; i += 1) {
      assert.ok(selected[i - 1].observedAt.getTime() <= selected[i].observedAt.getTime());
    }
  });

  it("enforces maxChars while preserving earliest anchor and newest tail", () => {
    const baseMs = Date.parse("2026-12-26T22:15:00Z");
    const items = Array.from({ length: 10 }, (_, i) =>
      fact({
        id: `f-${String(i)}`,
        turnId: `t-${String(i)}`,
        subjectRole: i === 0 || i >= 7 ? "user" : "assistant",
        sourceLabel: i === 0 || i >= 7 ? "Sam" : "Alex",
        claim: `Detailed recap item ${String(i)} ` + "word ".repeat(30),
        observedAt: new Date(baseMs + i * 10 * 60_000),
      }),
    );

    const selected = selectOpenPeriodFacts(items, {
      maxItems: 10,
      maxChars: 750,
      maxClaimChars: 160,
      timezone: "America/New_York",
    });

    assert.ok(selected.length < 10);
    assert.equal(selected[0].id, "f-0");
    assert.equal(selected[selected.length - 1].id, "f-9");
  });

  it("renders period-specific XML tags with local timestamps and XML escaping", () => {
    const night = getCurrentLeafPeriod(new Date("2026-12-27T04:00:00Z"), NY4);
    const rendered = renderOpenPeriodFactsSection({
      period: night,
      timezone: "America/New_York",
      facts: [
        fact({
          claim: "Sam shared <details> & photos about the exhibit.",
          observedAt: new Date("2026-12-26T23:20:00Z"), // 6:20 PM EST
        }),
      ],
    });
    assert.ok(rendered !== undefined);
    assert.ok(rendered.startsWith('<earlier_tonight date="2026-12-26">\n'));
    assert.ok(rendered.includes("ended earlier conversation(s)"));
    assert.ok(rendered.includes("- [6:20 PM] (Sam) Sam shared &lt;details&gt; &amp; photos about the exhibit."));
    assert.ok(rendered.endsWith("\n</earlier_tonight>"));

    const morning = getCurrentLeafPeriod(new Date("2026-12-26T14:00:00Z"), NY4);
    const morningRendered = renderOpenPeriodFactsSection({
      period: morning,
      timezone: "America/New_York",
      facts: [fact({ observedAt: new Date("2026-12-26T13:05:00Z") })],
    });
    assert.ok(morningRendered?.startsWith('<earlier_this_morning date="2026-12-26">'));

    const afternoon = getCurrentLeafPeriod(new Date("2026-12-26T20:00:00Z"), NY4);
    const afternoonRendered = renderOpenPeriodFactsSection({
      period: afternoon,
      timezone: "America/New_York",
      facts: [fact({ observedAt: new Date("2026-12-26T18:10:00Z") })],
    });
    assert.ok(afternoonRendered?.startsWith('<earlier_this_afternoon date="2026-12-26">'));

    assert.equal(
      renderOpenPeriodFactsSection({
        period: night,
        timezone: "America/New_York",
        facts: [fact({ kind: "observed_interaction" })],
      }),
      undefined,
    );
  });

  it("merges open-period section cleanly with closed recent memories", () => {
    const open = '<earlier_tonight date="2026-12-26">\n- [6:20 PM] (Sam) Museum.\n</earlier_tonight>';
    const closed = '<recent_memories>\n<this_afternoon date="2026-12-26">\nSummary.\n</this_afternoon>\n</recent_memories>';

    assert.equal(mergeTemporalRecentMemories(undefined, undefined), undefined);
    assert.equal(mergeTemporalRecentMemories(closed, undefined), closed);
    assert.equal(
      mergeTemporalRecentMemories(undefined, open),
      `<recent_memories>\n${open}\n</recent_memories>`,
    );
    assert.equal(
      mergeTemporalRecentMemories(closed, open),
      `<recent_memories>\n<this_afternoon date="2026-12-26">\nSummary.\n</this_afternoon>\n${open}\n</recent_memories>`,
    );
  });

  it("queries open-period facts with deduplicated turn exclusions and reverses DESC rows", async () => {
    const queries = [];
    const fakePool = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return {
          rows: [
            {
              id: "f-2",
              turn_id: "00000000-0000-0000-0000-000000000002",
              subject_id: "user",
              subject_role: "user",
              source_label: "Sam",
              kind: "fact",
              claim: "Second ended-session fact.",
              observed_at: new Date("2026-12-27T01:25:00Z"),
            },
            {
              id: "f-1",
              turn_id: "00000000-0000-0000-0000-000000000001",
              subject_id: "user",
              subject_role: "user",
              source_label: "Sam",
              kind: "fact",
              claim: "First ended-session fact.",
              observed_at: new Date("2026-12-26T23:20:00Z"),
            },
          ],
        };
      },
    };

    const rows = await loadOpenPeriodContinuityFacts(fakePool, {
      startAt: new Date("2026-12-26T22:00:00Z"),
      endAt: new Date("2026-12-27T04:00:00Z"),
      excludedTurnIds: ["t-active", "t-active", ""],
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, "f-1");
    assert.equal(rows[1].id, "f-2");
    assert.ok(queries[0].sql.includes("NOT (f.turn_id = ANY($4::uuid[]))"));
    assert.deepEqual(queries[0].params[3], ["t-active"]);

    const section = await getOpenPeriodContinuitySection(fakePool, {
      now: new Date("2026-12-27T04:00:00Z"),
      behavior: NY4,
      excludedTurnIds: [],
    });
    assert.ok(section !== undefined);
    assert.ok(!queries[1].sql.includes("f.turn_id = ANY"));
    assert.ok(section.includes('<earlier_tonight date="2026-12-26">'));
    assert.ok(section.indexOf("First ended-session fact.") < section.indexOf("Second ended-session fact."));
  });
});
