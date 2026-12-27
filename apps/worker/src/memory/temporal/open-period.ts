/**
 * Open-period continuity context for ended earlier sessions.
 *
 * Engagement session scoping (`gone`) intentionally wipes raw prior-session
 * turns from the `conversation` array so the chat model does not resume an
 * ended scene or conversation. Within an open leaf temporal period (for
 * example the 17:00..04:00 `night` window before it closes and summarizes),
 * that hard wipe would otherwise leave the model blind to topics already
 * discussed earlier in the same period.
 *
 * This module bridges that gap without extra LLM calls or schema changes by
 * surfacing a bounded, chronological selection of already-extracted
 * `memory_fact` rows from earlier turns in the current open leaf period that
 * are NOT present in the current conversation history. Raw interaction beats
 * (`observed_interaction`, `conditional_pattern`) are excluded so ended scenes
 * stay closed, while factual continuity is preserved.
 */

import type { PostgresPool } from "@companion/postgres";

import type { BehaviorTime } from "../time.ts";
import type { FactKind, TemporalPeriod } from "../types.ts";
import { getCurrentLeafPeriod } from "./periods.ts";

export interface OpenPeriodFactRecord {
  readonly id: string;
  readonly turnId: string;
  readonly subjectId: string;
  readonly subjectRole: "user" | "assistant" | "relationship";
  readonly sourceLabel: string;
  readonly kind: FactKind;
  readonly claim: string;
  readonly observedAt: Date;
}

export interface SelectOpenPeriodFactsOptions {
  readonly maxItems?: number;
  readonly maxChars?: number;
  readonly maxClaimChars?: number;
}

export interface RenderOpenPeriodFactsInput extends SelectOpenPeriodFactsOptions {
  readonly period: TemporalPeriod;
  readonly timezone: string;
  readonly facts: readonly OpenPeriodFactRecord[];
}

export const OPEN_PERIOD_EXCLUDED_KINDS: readonly FactKind[] = [
  "observed_interaction",
  "conditional_pattern",
];

const OPEN_PERIOD_MAX_QUERY_ROWS = 250;
const OPEN_PERIOD_DEFAULT_MAX_ITEMS = 12;
const OPEN_PERIOD_DEFAULT_MAX_CHARS = 1500;
const OPEN_PERIOD_DEFAULT_MAX_CLAIM_CHARS = 200;
const MIN_FACT_TURNS_FOR_FACT_ONLY_POOL = 4;

const OPEN_TAG_BY_LEAF_KIND = {
  morning: "earlier_this_morning",
  afternoon: "earlier_this_afternoon",
  night: "earlier_tonight",
} as const;

const OPEN_PERIOD_FRAMING =
  "Notes from ended earlier conversation(s) in this period (background continuity only — those exchanges have already ended, so do not resume them mid-scene or re-ask things already answered):";

const timeFormatters = new Map<string, Intl.DateTimeFormat>();

function localTimeFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = timeFormatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "numeric",
      minute: "2-digit",
    });
    timeFormatters.set(timezone, formatter);
  }
  return formatter;
}

function formatLocalClock(date: Date, timezone: string): string {
  try {
    return localTimeFormatter(timezone).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeClaim(claim: string, maxClaimChars: number): string {
  const singleLine = claim.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxClaimChars) return singleLine;
  const budget = Math.max(1, maxClaimChars - 3);
  const slice = singleLine.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  const snapped =
    lastSpace >= Math.floor(budget * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${snapped.trimEnd()}...`;
}

function factPriorityScore(fact: OpenPeriodFactRecord): number {
  const kindScore =
    fact.kind === "fact"
      ? 3
      : fact.kind === "preference" || fact.kind === "habit"
      ? 1
      : 0;
  const roleScore = fact.subjectRole === "user" ? 2 : 0;
  return kindScore + roleScore;
}

function evenlySample<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  const sampled: T[] = [];
  const step = items.length / count;
  for (let index = 0; index < count; index += 1) {
    sampled.push(items[Math.floor(index * step)]!);
  }
  return sampled;
}

function formatOpenPeriodLine(
  fact: OpenPeriodFactRecord,
  timezone: string,
  maxClaimChars: number,
): string {
  const clock = formatLocalClock(fact.observedAt, timezone);
  const label = escapeXml(fact.sourceLabel.trim() || fact.subjectId);
  const claim = escapeXml(normalizeClaim(fact.claim, maxClaimChars));
  return `- [${clock}] (${label}) ${claim}`;
}

/**
 * Deterministically select a bounded, chronologically ordered set of
 * continuity facts from earlier ended turns in the current open leaf period.
 *
 * - Excludes raw interaction/reflex beats (`observed_interaction`,
 *   `conditional_pattern`) so ended scenes stay closed.
 * - Keeps at most one highest-signal fact per turn (preferring `user` facts
 *   and `fact` over `preference`/`boundary`).
 * - When many turns exist in the period, preserves both the newest turns and
 *   an evenly spaced sample of earlier turns (favoring `user` facts) so early
 *   topics from the same evening are not pushed out by later turns.
 */
export function selectOpenPeriodFacts(
  facts: readonly OpenPeriodFactRecord[],
  options: SelectOpenPeriodFactsOptions & { readonly timezone?: string } = {},
): OpenPeriodFactRecord[] {
  const maxItems = Math.max(1, options.maxItems ?? OPEN_PERIOD_DEFAULT_MAX_ITEMS);
  const maxChars = Math.max(100, options.maxChars ?? OPEN_PERIOD_DEFAULT_MAX_CHARS);
  const maxClaimChars = Math.max(
    40,
    options.maxClaimChars ?? OPEN_PERIOD_DEFAULT_MAX_CLAIM_CHARS,
  );
  const timezone = options.timezone ?? "UTC";

  const excludedKinds = new Set<FactKind>(OPEN_PERIOD_EXCLUDED_KINDS);
  const eligible = facts
    .filter(
      (fact) =>
        !excludedKinds.has(fact.kind) &&
        typeof fact.claim === "string" &&
        fact.claim.trim().length > 0,
    )
    .slice()
    .sort(
      (a, b) =>
        a.observedAt.getTime() - b.observedAt.getTime() ||
        a.id.localeCompare(b.id),
    );

  if (eligible.length === 0) return [];

  // Group by turn in chronological order and keep the single highest-signal
  // fact for each turn so one verbose exchange cannot crowd out other turns.
  const turnOrder: string[] = [];
  const byTurn = new Map<string, OpenPeriodFactRecord[]>();
  for (const fact of eligible) {
    let bucket = byTurn.get(fact.turnId);
    if (bucket === undefined) {
      bucket = [];
      byTurn.set(fact.turnId, bucket);
      turnOrder.push(fact.turnId);
    }
    bucket.push(fact);
  }

  const perTurn: OpenPeriodFactRecord[] = [];
  for (const turnId of turnOrder) {
    const items = byTurn.get(turnId)!;
    let best = items[0]!;
    let bestScore = factPriorityScore(best);
    for (let index = 1; index < items.length; index += 1) {
      const candidate = items[index]!;
      const candidateScore = factPriorityScore(candidate);
      if (
        candidateScore > bestScore ||
        (candidateScore === bestScore &&
          candidate.kind === "fact" &&
          best.kind !== "fact")
      ) {
        best = candidate;
        bestScore = candidateScore;
      }
    }
    perTurn.push(best);
  }

  const factOnly = perTurn.filter((fact) => fact.kind === "fact");
  const pool =
    factOnly.length >= MIN_FACT_TURNS_FOR_FACT_ONLY_POOL ? factOnly : perTurn;

  let selected: OpenPeriodFactRecord[];
  if (pool.length <= maxItems) {
    selected = [...pool];
  } else {
    const recentCount = Math.floor(maxItems / 2);
    const earlierCount = maxItems - recentCount;
    const newest = pool.slice(pool.length - recentCount);
    const earlier = pool.slice(0, pool.length - recentCount);

    const userEarlier = earlier.filter((fact) => fact.subjectRole === "user");
    const otherEarlier = earlier.filter((fact) => fact.subjectRole !== "user");
    const pickedEarlier =
      userEarlier.length >= earlierCount
        ? evenlySample(userEarlier, earlierCount)
        : [
            ...userEarlier,
            ...evenlySample(otherEarlier, earlierCount - userEarlier.length),
          ];

    const indexById = new Map(pool.map((fact, index) => [fact.id, index]));
    selected = [...pickedEarlier, ...newest].sort(
      (a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0),
    );
  }

  // Enforce the character budget while protecting the earliest anchor and the
  // most recent few turns when trimming.
  const kept = [...selected];
  const lineLength = (fact: OpenPeriodFactRecord): number =>
    formatOpenPeriodLine(fact, timezone, maxClaimChars).length + 1;
  let totalChars = kept.reduce((sum, fact) => sum + lineLength(fact), 0);

  while (kept.length > 1 && totalChars > maxChars) {
    let dropIndex = -1;
    let lowestDropRank = Number.POSITIVE_INFINITY;
    for (let index = 0; index < kept.length; index += 1) {
      const fact = kept[index]!;
      const isEarliest = index === 0 ? 1 : 0;
      const isRecentTail = index >= kept.length - 3 ? 2 : 0;
      const isUser = fact.subjectRole === "user" ? 1 : 0;
      const isFact = fact.kind === "fact" ? 1 : 0;
      const rank =
        isRecentTail * 100 +
        isEarliest * 40 +
        isFact * 10 +
        isUser * 5 +
        index * 0.001;
      if (rank < lowestDropRank) {
        lowestDropRank = rank;
        dropIndex = index;
      }
    }
    if (dropIndex < 0) break;
    const [removed] = kept.splice(dropIndex, 1);
    totalChars -= lineLength(removed!);
  }

  return kept;
}

/**
 * Render the open-period continuity XML section (e.g. `<earlier_tonight>`).
 * Returns undefined when no eligible earlier-session facts exist.
 */
export function renderOpenPeriodFactsSection(
  input: RenderOpenPeriodFactsInput,
): string | undefined {
  if (
    input.period.kind !== "morning" &&
    input.period.kind !== "afternoon" &&
    input.period.kind !== "night"
  ) {
    return undefined;
  }

  const maxClaimChars = Math.max(
    40,
    input.maxClaimChars ?? OPEN_PERIOD_DEFAULT_MAX_CLAIM_CHARS,
  );
  const selected = selectOpenPeriodFacts(input.facts, {
    ...(input.maxItems !== undefined ? { maxItems: input.maxItems } : {}),
    ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
    maxClaimChars,
    timezone: input.timezone,
  });
  if (selected.length === 0) return undefined;

  const tag = OPEN_TAG_BY_LEAF_KIND[input.period.kind];
  const date = escapeXml(input.period.periodKey.slice(0, 10));
  const lines = selected.map((fact) =>
    formatOpenPeriodLine(fact, input.timezone, maxClaimChars),
  );
  return [
    `<${tag} date="${date}">`,
    OPEN_PERIOD_FRAMING,
    ...lines,
    `</${tag}>`,
  ].join("\n");
}

/**
 * Merge optional closed temporal summaries (`<recent_memories>...</recent_memories>`)
 * with an optional open-period continuity section (`<earlier_*>`).
 */
export function mergeTemporalRecentMemories(
  closedRecentText: string | undefined,
  openPeriodSection: string | undefined,
): string | undefined {
  const closed = closedRecentText?.trim();
  const open = openPeriodSection?.trim();
  if (!closed && !open) return undefined;
  if (!open) return closed;
  if (!closed) {
    return `<recent_memories>\n${open}\n</recent_memories>`;
  }
  const closingTag = "</recent_memories>";
  if (closed.endsWith(closingTag)) {
    const prefix = closed.slice(0, -closingTag.length).trimEnd();
    return `${prefix}\n${open}\n${closingTag}`;
  }
  return `${closed}\n${open}`;
}

interface OpenPeriodFactRow {
  id: string;
  turn_id: string;
  subject_id: string;
  subject_role: string;
  source_label: string;
  kind: string;
  claim: string;
  observed_at: Date;
}

/**
 * Load conversation-sourced `memory_fact` rows from earlier turns in the
 * current open leaf period that are not in `excludedTurnIds` (the active turn
 * and turns already present in the current conversation history).
 */
export async function loadOpenPeriodContinuityFacts(
  pool: PostgresPool,
  input: {
    readonly startAt: Date;
    readonly endAt: Date;
    readonly excludedTurnIds: readonly string[];
  },
): Promise<OpenPeriodFactRecord[]> {
  const excluded = [...new Set(input.excludedTurnIds.filter((id) => id.trim().length > 0))];
  const params: unknown[] = [input.startAt, input.endAt, OPEN_PERIOD_EXCLUDED_KINDS];
  let excludeClause = "";
  if (excluded.length > 0) {
    params.push(excluded);
    excludeClause = ` AND NOT (f.turn_id = ANY($${String(params.length)}::uuid[]))`;
  }
  params.push(OPEN_PERIOD_MAX_QUERY_ROWS);
  const limitParam = `$${String(params.length)}`;

  const result = await pool.query<OpenPeriodFactRow>(
    `SELECT f.id, f.turn_id, f.subject_id, s.role AS subject_role,
            s.source_label, f.kind, f.claim, f.observed_at
     FROM memory_fact f
     JOIN memory_subject s ON s.id = f.subject_id
     WHERE f.turn_id IS NOT NULL
       AND f.observed_at >= $1
       AND f.observed_at < $2
       AND NOT (f.kind = ANY($3::text[]))${excludeClause}
     ORDER BY f.observed_at DESC, f.id DESC
     LIMIT ${limitParam}`,
    params,
  );

  return result.rows.reverse().map((row) => ({
    id: row.id,
    turnId: row.turn_id,
    subjectId: row.subject_id,
    subjectRole: row.subject_role as OpenPeriodFactRecord["subjectRole"],
    sourceLabel: row.source_label,
    kind: row.kind as FactKind,
    claim: row.claim,
    observedAt: row.observed_at,
  }));
}

/**
 * Convenience loader for the chat prompt: resolves the current open leaf
 * period for `now`, queries earlier ended-session facts in that period, and
 * renders the bounded `<earlier_*>` XML section when non-empty.
 */
export async function getOpenPeriodContinuitySection(
  pool: PostgresPool,
  input: {
    readonly now: Date;
    readonly behavior: BehaviorTime;
    readonly excludedTurnIds: readonly string[];
  },
): Promise<string | undefined> {
  const period = getCurrentLeafPeriod(input.now, input.behavior);
  const facts = await loadOpenPeriodContinuityFacts(pool, {
    startAt: period.startAt,
    endAt: input.now,
    excludedTurnIds: input.excludedTurnIds,
  });
  return renderOpenPeriodFactsSection({
    period,
    timezone: input.behavior.timezone,
    facts,
  });
}
