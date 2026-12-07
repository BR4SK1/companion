/**
 * Scheduled consolidation: turns facts into observation candidates.
 *
 * Consolidation is intentionally conservative. It selects the newest
 * completed turns, loads their production facts (the ingest pipeline already
 * extracted them through the same per-turn cache, so no extra LLM calls are
 * needed for fact extraction), consolidates them into observation candidates
 * with one LLM call, applies the observation policy — accepted candidates
 * become artifacts, rejected candidates are recorded as omissions with their
 * reasons — and then hands the run to automatic promotion.
 *
 * Evidence counting uses behavioral days: a fact's observed day is its
 * behavioral day under the provisioned boundary (`memory_behavior`).
 */

import { withTransaction, type PostgresPool } from "@companion/postgres";

import type { MemoryConfig } from "./config.ts";
import type { MemoryLlmCaller } from "./llm.ts";
import { taskPresets } from "./llm.ts";
import { hashArtifact } from "./hashing.ts";
import { assertCompleteResponse } from "./extraction.ts";
import {
  buildObservationConsolidationPrompt,
  buildObservationConsolidationResponseFormat,
  existingObservationHandle,
  factGenerationSignature,
  observationGenerationSignature,
  promptContentHash,
  observationKeyOf,
  OBSERVATION_CONSOLIDATION_PROMPT_VERSION,
  FACT_EXTRACTION_PROMPT_VERSION,
  renderFactInput,
  parseObservationConsolidationOutput,
  MemoryLlmOutputError,
} from "./prompts.ts";
import {
  evidenceStrength,
  evaluateObservationCandidate,
  OBSERVATION_POLICY_VERSION,
} from "./policy.ts";
import { selectLastCompletedTurns, sourceFingerprint } from "./source.ts";
import { getFactsByKeys, getFactsByTurns, getIngestState, updateIngestState } from "./facts.ts";
import {
  cosineSimilarity,
  EMBEDDING_MAX_INPUTS,
  parsePgVector,
  renderEmbeddingInput,
  type EmbeddingClient,
} from "./embeddings.ts";
import { areClaimsNearDuplicate, claimTokenOverlap } from "./recall.ts";
import { memoryErrorCategory, MemorySourceBudgetError } from "./errors.ts";
import { behavioralDay, type BehaviorTime } from "./time.ts";
import type {
  ConsolidationItem,
  MemoryFact,
  ObservationKind,
  ObservationOmissionReason,
  SourceTurn,
} from "./types.ts";

const MAX_CLAIM_CHARS = 1_000;
const MAX_RELATION_CHARS = 500;
export const MAX_OBSERVATION_SOURCE_CHARS = 100_000;
const MAX_EXISTING_CANONICAL_LOAD = 2_000;
const MAX_EXISTING_OBSERVATIONS_CHARS = 16_000;
const RECENT_EXISTING_RESERVE = 15;
const MAX_MERGED_SOURCE_FACT_IDS = 256;
const EXISTING_FACT_OVERLAP_THRESHOLD = 0.5;
const CROSS_KIND_FACT_OVERLAP_THRESHOLD = 0.75;
const SEMANTIC_DUPLICATE_SIMILARITY_HIGH = 0.93;
const SEMANTIC_DUPLICATE_SIMILARITY_ASSISTED = 0.89;
const SEMANTIC_DUPLICATE_MIN_TOKEN_OVERLAP = 0.35;

export interface ExistingCanonicalReference {
  readonly observationKey: string;
  readonly subject: string;
  readonly kind: string;
  readonly claim: string;
  readonly sourceFactIds: readonly string[];
  readonly lastObservedAt: Date;
  readonly topics?: readonly string[];
  readonly embedding?: readonly number[] | null;
}

export interface MatchedCanonicalObservation {
  readonly observationKey: string;
  readonly kind: ObservationKind;
  readonly sourceFactIds: readonly string[];
  readonly reason:
    | "explicit_handle"
    | "lexical_duplicate"
    | "fact_overlap"
    | "semantic_similarity";
}

function formatReferenceLine(
  handle: string,
  obs: Pick<ExistingCanonicalReference, "subject" | "kind" | "claim">,
): string {
  return `- [${handle}] [${obs.subject}/${obs.kind}] ${obs.claim.replace(/\s+/g, " ").trim()}`;
}

/**
 * Select and format active canonical observations for the consolidation prompt.
 * Scores all loaded observations against the current batch of facts (using
 * vector cosine similarity when available, lexical token overlap, and topic
 * overlap), reserves space for the most recent active observations, and tags
 * each selected row with an `[E#]` handle so the model can mark updates cleanly.
 */
export function selectExistingObservationsForPrompt(
  existing: readonly ExistingCanonicalReference[],
  batchFacts: readonly {
    readonly subject: string;
    readonly claim: string;
    readonly topics?: readonly string[];
    readonly embedding?: readonly number[] | null;
  }[],
  options: { readonly maxChars?: number; readonly recentReserve?: number } = {},
): {
  readonly text: string;
  readonly handleToReference: ReadonlyMap<string, ExistingCanonicalReference>;
} {
  const maxChars = options.maxChars ?? MAX_EXISTING_OBSERVATIONS_CHARS;
  const recentReserve = options.recentReserve ?? RECENT_EXISTING_RESERVE;
  if (existing.length === 0 || maxChars <= 0) {
    return { text: "", handleToReference: new Map() };
  }

  const factsBySubject = new Map<string, typeof batchFacts[number][]>();
  const topicsBySubject = new Map<string, Set<string>>();
  for (const fact of batchFacts) {
    const list = factsBySubject.get(fact.subject) ?? [];
    list.push(fact);
    factsBySubject.set(fact.subject, list);

    let topicSet = topicsBySubject.get(fact.subject);
    if (topicSet === undefined) {
      topicSet = new Set<string>();
      topicsBySubject.set(fact.subject, topicSet);
    }
    for (const topic of fact.topics ?? []) {
      const normalized = topic.trim().toLowerCase();
      if (normalized.length > 0) topicSet.add(normalized);
    }
  }

  const scored = existing.map((obs) => {
    const subjectFacts = factsBySubject.get(obs.subject) ?? [];
    const subjectTopics = topicsBySubject.get(obs.subject);
    let maxCos = 0;
    let maxLex = 0;
    for (const fact of subjectFacts) {
      if (obs.embedding != null && fact.embedding != null) {
        const sim = cosineSimilarity(obs.embedding, fact.embedding);
        if (sim !== null && sim > maxCos) maxCos = sim;
      }
      const { overlap } = claimTokenOverlap(obs.claim, fact.claim);
      if (overlap > maxLex) maxLex = overlap;
    }
    let sharedTopics = 0;
    if (subjectTopics !== undefined && obs.topics !== undefined) {
      for (const topic of obs.topics) {
        if (subjectTopics.has(topic.trim().toLowerCase())) sharedTopics += 1;
      }
    }
    const topicBoost = Math.min(0.45, sharedTopics * 0.15);
    return { obs, score: maxCos + maxLex + topicBoost };
  });

  const byRecency = [...scored].sort(
    (a, b) =>
      b.obs.lastObservedAt.getTime() - a.obs.lastObservedAt.getTime() ||
      a.obs.observationKey.localeCompare(b.obs.observationKey),
  );
  const recentCandidates = byRecency.slice(0, recentReserve).map((entry) => entry.obs);

  const relevant = scored
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.obs.lastObservedAt.getTime() - a.obs.lastObservedAt.getTime() ||
        a.obs.observationKey.localeCompare(b.obs.observationKey),
    )
    .map((entry) => entry.obs);

  const rest = byRecency.map((entry) => entry.obs);

  // Reserve a bounded portion of the budget so newest active rows are not
  // crowded out by dense cosine scores across a large observation set.
  const recentReserveBudget =
    recentReserve > 0 && relevant.length > 0
      ? Math.floor(maxChars * 0.35)
      : 0;
  const reservedRecent: ExistingCanonicalReference[] = [];
  let reservedRecentChars = 0;
  for (const obs of recentCandidates) {
    const lineLen = formatReferenceLine("E999", obs).length;
    const next = reservedRecent.length === 0 ? lineLen : reservedRecentChars + 1 + lineLen;
    if (next > recentReserveBudget) break;
    reservedRecent.push(obs);
    reservedRecentChars = next;
  }

  const chosen: ExistingCanonicalReference[] = [];
  const chosenKeys = new Set<string>();
  let usedChars = 0;

  const tryAdd = (obs: ExistingCanonicalReference, budgetCap: number): boolean => {
    if (chosenKeys.has(obs.observationKey)) return false;
    const handle = existingObservationHandle(chosen.length);
    const lineLen = formatReferenceLine(handle, obs).length;
    const nextUsed = chosen.length === 0 ? lineLen : usedChars + 1 + lineLen;
    if (nextUsed > budgetCap) return false;
    chosen.push(obs);
    chosenKeys.add(obs.observationKey);
    usedChars = nextUsed;
    return true;
  };

  const relevantInitialCap = Math.max(0, maxChars - reservedRecentChars);
  for (const obs of relevant) {
    tryAdd(obs, relevantInitialCap);
  }
  for (const obs of reservedRecent) {
    tryAdd(obs, maxChars);
  }
  for (const obs of relevant) {
    tryAdd(obs, maxChars);
  }
  for (const obs of rest) {
    tryAdd(obs, maxChars);
  }

  const handleToReference = new Map<string, ExistingCanonicalReference>();
  const lines: string[] = [];
  for (const [index, obs] of chosen.entries()) {
    const handle = existingObservationHandle(index);
    handleToReference.set(handle, obs);
    lines.push(formatReferenceLine(handle, obs));
  }

  return { text: lines.join("\n"), handleToReference };
}

/**
 * Reconcile a consolidated observation candidate against active canonical
 * observations of the same subject (across observation kinds). Priority:
 * 1) explicit `[E#]` handle returned by the LLM (`revisesExistingId`),
 * 2) lexical near-duplicate claim,
 * 3) source-fact overlap (same-kind >= 50%, or cross-kind >= 75% confirmed by
 *    lexical/semantic similarity),
 * 4) high semantic vector similarity.
 */
export function reconcileObservationCandidate(
  candidate: {
    readonly subject: string;
    readonly kind: ObservationKind;
    readonly claim: string;
    readonly sourceFactIds: readonly string[];
    readonly revisesExistingId?: string;
    readonly embedding?: readonly number[] | null;
  },
  existing: readonly ExistingCanonicalReference[],
  options?: {
    readonly handleToReference?: ReadonlyMap<string, ExistingCanonicalReference>;
  },
): MatchedCanonicalObservation | null {
  const rawHandle = candidate.revisesExistingId
    ?.trim()
    .replace(/^\[|\]$/g, "")
    .trim()
    .toUpperCase();
  if (rawHandle && options?.handleToReference !== undefined) {
    const referenced = options.handleToReference.get(rawHandle);
    if (referenced !== undefined && referenced.subject === candidate.subject) {
      return {
        observationKey: referenced.observationKey,
        kind: referenced.kind as ObservationKind,
        sourceFactIds: referenced.sourceFactIds,
        reason: "explicit_handle",
      };
    }
  }

  const candidateFactSet = new Set(candidate.sourceFactIds);
  let bestMatch: MatchedCanonicalObservation | null = null;
  let bestScore = -1;

  for (const current of existing) {
    if (current.subject !== candidate.subject) continue;

    const sameKind = current.kind === candidate.kind;
    const textMatch = areClaimsNearDuplicate(candidate.claim, current.claim);
    let overlapCount = 0;
    for (const factKey of current.sourceFactIds) {
      if (candidateFactSet.has(factKey)) overlapCount += 1;
    }
    const candidateOverlap =
      candidateFactSet.size > 0 ? overlapCount / candidateFactSet.size : 0;
    const minFactCount = Math.min(candidateFactSet.size, current.sourceFactIds.length);
    const minOverlap = minFactCount > 0 ? overlapCount / minFactCount : 0;
    const tokenStats = claimTokenOverlap(candidate.claim, current.claim);
    const vecSim =
      candidate.embedding != null && current.embedding != null
        ? cosineSimilarity(candidate.embedding, current.embedding)
        : null;

    let reason: MatchedCanonicalObservation["reason"] | null = null;
    let score = -1;

    if (textMatch) {
      reason = "lexical_duplicate";
      score = 4 + (sameKind ? 0.2 : 0) + candidateOverlap + (vecSim ?? 0);
    } else if (sameKind && candidateOverlap >= EXISTING_FACT_OVERLAP_THRESHOLD) {
      reason = "fact_overlap";
      score = 2 + candidateOverlap + (vecSim ?? 0);
    } else if (
      !sameKind &&
      Math.max(candidateOverlap, minOverlap) >= CROSS_KIND_FACT_OVERLAP_THRESHOLD &&
      (tokenStats.overlap >= SEMANTIC_DUPLICATE_MIN_TOKEN_OVERLAP ||
        (vecSim !== null && vecSim >= 0.88))
    ) {
      reason = "fact_overlap";
      score = 2 + Math.max(candidateOverlap, minOverlap) + (vecSim ?? 0);
    } else if (
      vecSim !== null &&
      (vecSim >= SEMANTIC_DUPLICATE_SIMILARITY_HIGH ||
        (vecSim >= SEMANTIC_DUPLICATE_SIMILARITY_ASSISTED &&
          tokenStats.overlap >= SEMANTIC_DUPLICATE_MIN_TOKEN_OVERLAP))
    ) {
      reason = "semantic_similarity";
      score = 3 + (sameKind ? 0.2 : 0) + vecSim;
    }

    if (reason !== null && score > bestScore) {
      bestScore = score;
      bestMatch = {
        observationKey: current.observationKey,
        kind: current.kind as ObservationKind,
        sourceFactIds: current.sourceFactIds,
        reason,
      };
    }
  }

  return bestMatch;
}

/**
 * Match a consolidated observation candidate to an already-active canonical
 * observation of the same `subject`. Kept as a key-returning wrapper over
 * `reconcileObservationCandidate`.
 */
export function matchExistingCanonicalObservationKey(
  candidate: {
    readonly subject: string;
    readonly kind: ObservationKind;
    readonly claim: string;
    readonly sourceFactIds: readonly string[];
    readonly revisesExistingId?: string;
    readonly embedding?: readonly number[] | null;
  },
  existing: readonly ExistingCanonicalReference[],
): string | null {
  return reconcileObservationCandidate(candidate, existing)?.observationKey ?? null;
}

export async function loadActiveCanonicalReferences(
  pool: PostgresPool,
  subjects: readonly string[],
  sourceFilter: "conversation" | "article" = "conversation",
): Promise<ExistingCanonicalReference[]> {
  if (subjects.length === 0) return [];
  const regclass = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.memory_semantic_embedding') IS NOT NULL AS exists`,
  );
  const hasVectors = regclass.rows[0]?.exists === true;
  const turnFilter =
    sourceFilter === "article"
      ? "o.distinct_turn_count = 0"
      : "o.distinct_turn_count > 0";

  const result = await pool.query<{
    observation_key: string;
    subject_id: string;
    kind: string;
    claim: string;
    topics: string[];
    source_fact_keys: string[];
    last_observed_at: Date;
    embedding_text: string | null;
  }>(
    hasVectors
      ? `SELECT o.observation_key, o.subject_id, o.kind, o.claim, o.topics,
                o.source_fact_keys, o.last_observed_at, e.embedding::text AS embedding_text
         FROM memory_canonical_observation o
         LEFT JOIN memory_semantic_embedding e
           ON e.canonical_observation_id = o.canonical_observation_id
         WHERE o.status = 'active'
           AND o.subject_id = ANY($1::text[])
           AND ${turnFilter}
         ORDER BY o.last_observed_at DESC, o.canonical_observation_id
         LIMIT $2`
      : `SELECT o.observation_key, o.subject_id, o.kind, o.claim, o.topics,
                o.source_fact_keys, o.last_observed_at, NULL::text AS embedding_text
         FROM memory_canonical_observation o
         WHERE o.status = 'active'
           AND o.subject_id = ANY($1::text[])
           AND ${turnFilter}
         ORDER BY o.last_observed_at DESC, o.canonical_observation_id
         LIMIT $2`,
    [subjects, MAX_EXISTING_CANONICAL_LOAD],
  );
  return result.rows.map((row) => ({
    observationKey: row.observation_key,
    subject: row.subject_id,
    kind: row.kind,
    claim: row.claim,
    topics: row.topics,
    sourceFactIds: row.source_fact_keys,
    lastObservedAt: row.last_observed_at,
    embedding: parsePgVector(row.embedding_text),
  }));
}

export interface FittedConsolidationWindow {
  readonly turns: SourceTurn[];
  readonly facts: MemoryFact[];
  readonly sourceChars: number;
  readonly trimmedTurns: number;
  readonly trimmedFacts: number;
}

function toPromptFact(fact: MemoryFact & { turnKey: string }) {
  return {
    id: factIdentifier(fact),
    subject: fact.subject,
    kind: fact.kind,
    claim: fact.claim,
    topics: fact.topics,
    condition: fact.condition ?? undefined,
    consequence: fact.consequence ?? undefined,
    observedAt: fact.observedAt,
    turnId: fact.turnKey,
  };
}

/**
 * Fit the newest contiguous suffix of completed turns into the consolidation
 * fact-count and source-character budgets.
 *
 * `turns` is oldest-first (as returned by `selectLastCompletedTurns`). When all
 * turns fit, they are returned unchanged. Otherwise oldest turns are dropped
 * until the remaining turns fit both `maxFacts` and `maxSourceChars`. If even
 * the newest turn with facts cannot fit on its own, throws
 * `MemorySourceBudgetError` instead of silently consolidating zero facts.
 */
export function fitTurnsToConsolidationBudget(
  turns: readonly SourceTurn[],
  facts: readonly MemoryFact[],
  budget: { readonly maxFacts: number; readonly maxSourceChars: number },
): FittedConsolidationWindow {
  const turnFacts = facts.filter(
    (fact): fact is MemoryFact & { turnKey: string } => fact.turnKey !== null,
  );
  if (turnFacts.length === 0) {
    return {
      turns: [...turns],
      facts: [],
      sourceChars: 0,
      trimmedTurns: 0,
      trimmedFacts: 0,
    };
  }

  const factsByTurn = new Map<string, Array<MemoryFact & { turnKey: string }>>();
  for (const fact of turnFacts) {
    const group = factsByTurn.get(fact.turnKey);
    if (group === undefined) {
      factsByTurn.set(fact.turnKey, [fact]);
    } else {
      group.push(fact);
    }
  }

  // `renderFactInput` joins each fact block with "\n\n", so the rendered
  // character length of any subset of facts is exact and order-invariant:
  // sum(blockLengths) + 2 * (count - 1).
  const selectedTurnsReversed: SourceTurn[] = [];
  let selectedFactCount = 0;
  let selectedChars = 0;

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const group = factsByTurn.get(turn.turnKey) ?? [];
    if (group.length === 0) {
      selectedTurnsReversed.push(turn);
      continue;
    }
    const nextFactCount = selectedFactCount + group.length;
    if (nextFactCount > budget.maxFacts) {
      break;
    }
    const groupRenderedLength = renderFactInput(group.map(toPromptFact)).length;
    const nextChars = selectedChars === 0
      ? groupRenderedLength
      : selectedChars + 2 + groupRenderedLength;
    if (nextChars > budget.maxSourceChars) {
      break;
    }
    selectedTurnsReversed.push(turn);
    selectedFactCount = nextFactCount;
    selectedChars = nextChars;
  }

  if (selectedFactCount === 0) {
    throw new MemorySourceBudgetError(
      `Newest turn with facts exceeds consolidation budget (maxFacts=${String(budget.maxFacts)}, maxSourceChars=${String(budget.maxSourceChars)})`,
    );
  }

  const selectedTurns = selectedTurnsReversed.reverse();
  const selectedTurnKeys = new Set(selectedTurns.map((turn) => turn.turnKey));
  const selectedFacts = turnFacts.filter((fact) => selectedTurnKeys.has(fact.turnKey));

  return {
    turns: selectedTurns,
    facts: selectedFacts,
    sourceChars: selectedChars,
    trimmedTurns: turns.length - selectedTurns.length,
    trimmedFacts: turnFacts.length - selectedFacts.length,
  };
}

export interface ConsolidationDeps {
  readonly pool: PostgresPool;
  readonly config: MemoryConfig;
  readonly subjects: readonly string[];
  readonly systemPrompt: string;
  /** Content hash of the fact-extraction prompt that produced the facts this
   *  run reads (the fact-set artifact identity binds to it). */
  readonly factExtractionPromptContentHash: string;
  readonly callLlm: MemoryLlmCaller;
  /** Optional embedding client for semantic candidate deduplication (fail-open). */
  readonly embeddingClient?: EmbeddingClient;
  /** The behavioral-day boundary (provisioned configuration). */
  readonly behavior: BehaviorTime;
  readonly log?: (message: string) => void;
}

export interface ConsolidationRunResult {
  readonly runId: string;
  readonly selectedTurnCount: number;
  readonly factCount: number;
  readonly observations: number;
  readonly omissions: number;
  readonly llmCalls: number;
}

interface RunRow {
  run_id: string;
  status: string;
  facts_status: string;
  observations_status: string;
  source_fingerprint: string;
  fact_set_id: string;
  observation_set_id: string;
  fact_generation_signature: string;
  observation_generation_signature: string;
  max_turns: number;
  observation_count: number | null;
}

export async function getMemoryRun(
  pool: PostgresPool,
  runId: string,
): Promise<RunRow | null> {
  const result = await pool.query<RunRow>(
    `SELECT run_id, status, facts_status, observations_status, source_fingerprint,
            fact_set_id, observation_set_id, fact_generation_signature,
            observation_generation_signature, max_turns, observation_count
     FROM memory_run WHERE run_id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function getRunTurnIds(pool: PostgresPool, runId: string): Promise<string[]> {
  const result = await pool.query<{ turn_id: string }>(
    `SELECT turn_id FROM memory_run_turn WHERE run_id = $1 ORDER BY position`,
    [runId],
  );
  return result.rows.map((row) => row.turn_id);
}

export async function countObservationsByRun(
  pool: PostgresPool,
  runId: string,
): Promise<number> {
  const result = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM memory_observation WHERE run_id = $1`,
    [runId],
  );
  return Number(result.rows[0]?.n ?? 0);
}

function factIdentifier(fact: MemoryFact): string {
  return fact.factKey;
}

function normalizeText(value: string, maxChars: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function normalizeOptionalText(value: string, maxChars: number): string | undefined {
  if (!value) return undefined;
  const normalized = normalizeText(value, maxChars);
  return normalized || undefined;
}

/**
 * Build one observation document (the accepted-artifact shape) from a
 * consolidation item and its resolved facts. Source-aware: turn breadth is
 * counted over the support facts' non-null turn keys only, so an
 * article-sourced observation honestly records zero turn evidence (its
 * breadth is distinct independent reactions, validated at promotion time).
 */
export function buildObservationDocument(
  item: ConsolidationItem,
  factsById: ReadonlyMap<string, MemoryFact>,
  run: { runId: string; observationSetId: string; factSetId: string; consolidationVersion: string },
  behavior: BehaviorTime,
): {
  observation: {
    observationKey: string;
    subject: string;
    kind: ConsolidationItem["kind"];
    claim: string;
    condition: string | undefined;
    consequence: string | undefined;
    topics: string[];
    supportCount: number;
    distinctTurnCount: number;
    distinctDayCount: number;
    contradictionCount: number;
    firstObservedAt: Date;
    lastObservedAt: Date;
    sourceFactIds: string[];
    contradictionFactIds: string[];
    evidenceStrength: string;
  };
} {
  const supportIds = [...new Set(item.sourceFactIds)];
  const contradictionIds = [...new Set(item.contradictionFactIds ?? [])];
  const allIds = [...supportIds, ...contradictionIds];
  const allFacts = allIds.map((id) => factsById.get(id));
  if (allFacts.some((fact) => fact === undefined)) {
    throw new MemoryLlmOutputError("Observation referenced an unknown fact");
  }
  const supportFacts = supportIds.map((id) => factsById.get(id)!);
  const claim = normalizeText(item.claim, MAX_CLAIM_CHARS);
  if (!claim) {
    throw new MemoryLlmOutputError("Observation claim was empty after normalization");
  }
  const condition = item.condition !== undefined
    ? normalizeOptionalText(item.condition, MAX_RELATION_CHARS)
    : undefined;
  const consequence = item.consequence !== undefined
    ? normalizeOptionalText(item.consequence, MAX_RELATION_CHARS)
    : undefined;
  const observationKey = observationKeyOf({
    subject: item.subject,
    kind: item.kind,
    claim,
    condition,
    consequence,
  });
  const observedTimes = allFacts.map((fact) => (fact as MemoryFact).observedAt.getTime());
  return {
    observation: {
      observationKey,
      subject: item.subject,
      kind: item.kind,
      claim,
      condition,
      consequence,
      topics: [...item.topics],
      supportCount: supportIds.length,
      distinctTurnCount: new Set(
        supportFacts
          .map((fact) => fact.turnKey)
          .filter((turnKey): turnKey is string => turnKey !== null),
      ).size,
      distinctDayCount: new Set(supportFacts.map((fact) => behavioralDay(fact.observedAt, behavior))).size,
      contradictionCount: contradictionIds.length,
      firstObservedAt: new Date(Math.min(...observedTimes)),
      lastObservedAt: new Date(Math.max(...observedTimes)),
      sourceFactIds: supportIds,
      contradictionFactIds: contradictionIds,
      evidenceStrength: evidenceStrength(item, supportFacts, behavior),
    },
  };
}

export type BuiltObservation = ReturnType<typeof buildObservationDocument>["observation"];

/**
 * Union new source fact keys with historical source fact keys (excluding any
 * contradiction keys), keeping all new keys and filling remaining capacity up
 * to `maxIds` with the newest historical facts.
 */
export function mergeAccumulatedSourceFactIds(
  primaryFactIds: readonly string[],
  historicalFactIds: readonly string[],
  contradictionFactIds: readonly string[],
  factsById: ReadonlyMap<string, MemoryFact>,
  maxIds: number = MAX_MERGED_SOURCE_FACT_IDS,
): string[] {
  const excluded = new Set(contradictionFactIds);
  const keptPrimary: string[] = [];
  const seen = new Set<string>();
  for (const key of primaryFactIds) {
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    keptPrimary.push(key);
  }
  if (keptPrimary.length >= maxIds) {
    return keptPrimary.slice(0, maxIds);
  }
  const remaining = maxIds - keptPrimary.length;
  const candidates: Array<{ key: string; observedAtMs: number }> = [];
  for (const key of historicalFactIds) {
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    const fact = factsById.get(key);
    if (fact === undefined) continue;
    candidates.push({ key, observedAtMs: fact.observedAt.getTime() });
  }
  candidates.sort((a, b) => b.observedAtMs - a.observedAtMs || a.key.localeCompare(b.key));
  return [...keptPrimary, ...candidates.slice(0, remaining).map((c) => c.key)];
}

/**
 * Rebuild a matched observation using the existing canonical `observationKey`
 * and `kind`, merging compatible historical source facts up to the promotion
 * cap while falling back to the new run's facts if merging would fail policy.
 */
export function applyMatchedObservationWithEvidence(input: {
  readonly observation: BuiltObservation;
  readonly match: MatchedCanonicalObservation;
  readonly compatibleHistoricalKeys: readonly string[];
  readonly factsById: ReadonlyMap<string, MemoryFact>;
  readonly run: {
    readonly runId: string;
    readonly observationSetId: string;
    readonly factSetId: string;
    readonly consolidationVersion: string;
  };
  readonly behavior: BehaviorTime;
}): BuiltObservation {
  const { observation, match, compatibleHistoricalKeys, factsById, run, behavior } = input;
  const mergedSourceIds = mergeAccumulatedSourceFactIds(
    observation.sourceFactIds,
    compatibleHistoricalKeys,
    observation.contradictionFactIds,
    factsById,
  );

  const rebuildWith = (
    sourceIds: readonly string[],
    kind: ObservationKind,
  ): BuiltObservation => {
    const rebuilt = buildObservationDocument(
      {
        subject: observation.subject,
        kind,
        claim: observation.claim,
        topics: observation.topics,
        ...(observation.condition !== undefined ? { condition: observation.condition } : {}),
        ...(observation.consequence !== undefined
          ? { consequence: observation.consequence }
          : {}),
        sourceFactIds: sourceIds,
        contradictionFactIds: observation.contradictionFactIds,
      },
      factsById,
      run,
      behavior,
    ).observation;
    return { ...rebuilt, observationKey: match.observationKey };
  };

  const isPromotionCompatible = (candidate: BuiltObservation): boolean => {
    const check = evaluateObservationCandidate(
      {
        subject: candidate.subject,
        kind: candidate.kind,
        claim: candidate.claim,
        topics: candidate.topics,
        ...(candidate.condition !== undefined ? { condition: candidate.condition } : {}),
        ...(candidate.consequence !== undefined ? { consequence: candidate.consequence } : {}),
        sourceFactIds: candidate.sourceFactIds,
        contradictionFactIds: candidate.contradictionFactIds,
      },
      factsById,
    );
    if (!check.eligible) return false;
    if (
      (candidate.kind === "habit" || candidate.kind === "conditional_pattern") &&
      candidate.distinctDayCount < 2
    ) {
      return false;
    }
    return true;
  };

  const attempts: ReadonlyArray<readonly [readonly string[], ObservationKind]> = [
    [mergedSourceIds, match.kind],
    [observation.sourceFactIds, match.kind],
    [mergedSourceIds, observation.kind],
  ];
  for (const [sourceIds, kind] of attempts) {
    const candidate = rebuildWith(sourceIds, kind);
    if (isPromotionCompatible(candidate)) {
      return candidate;
    }
  }
  return rebuildWith(observation.sourceFactIds, observation.kind);
}

/**
 * Collapse duplicate observations produced within the same consolidation run
 * (identical `observationKey` or same-subject lexical/semantic near-duplicates),
 * preserving matched canonical keys and unioning evidence.
 */
export function deduplicateRunObservations(
  observations: readonly BuiltObservation[],
  factsById: ReadonlyMap<string, MemoryFact>,
  run: { runId: string; observationSetId: string; factSetId: string; consolidationVersion: string },
  behavior: BehaviorTime,
  options?: {
    readonly embeddingsByIndex?: ReadonlyMap<number, readonly number[]>;
    readonly matchedKeys?: ReadonlySet<string>;
  },
): BuiltObservation[] {
  interface Cluster {
    winner: BuiltObservation;
    winnerMatched: boolean;
    winnerEmbedding: readonly number[] | undefined;
    merged: boolean;
    sourceFactIds: string[];
  }
  const clusters: Cluster[] = [];

  for (let i = 0; i < observations.length; i += 1) {
    const item = observations[i]!;
    const itemVec = options?.embeddingsByIndex?.get(i);
    const itemMatched = options?.matchedKeys?.has(item.observationKey) ?? false;

    const matchCluster = clusters.find((cluster) => {
      if (cluster.winner.observationKey === item.observationKey) return true;
      if (cluster.winner.subject !== item.subject) return false;
      if (areClaimsNearDuplicate(cluster.winner.claim, item.claim)) return true;
      if (itemVec !== undefined && cluster.winnerEmbedding !== undefined) {
        const sim = cosineSimilarity(itemVec, cluster.winnerEmbedding);
        if (
          sim !== null &&
          (sim >= SEMANTIC_DUPLICATE_SIMILARITY_HIGH ||
            (sim >= SEMANTIC_DUPLICATE_SIMILARITY_ASSISTED &&
              claimTokenOverlap(cluster.winner.claim, item.claim).overlap >=
                SEMANTIC_DUPLICATE_MIN_TOKEN_OVERLAP))
        ) {
          return true;
        }
      }
      return false;
    });

    if (matchCluster === undefined) {
      clusters.push({
        winner: item,
        winnerMatched: itemMatched,
        winnerEmbedding: itemVec,
        merged: false,
        sourceFactIds: [...item.sourceFactIds],
      });
      continue;
    }

    const itemBeatsWinner =
      itemMatched !== matchCluster.winnerMatched
        ? itemMatched
        : item.supportCount !== matchCluster.winner.supportCount
          ? item.supportCount > matchCluster.winner.supportCount
          : item.lastObservedAt.getTime() > matchCluster.winner.lastObservedAt.getTime();

    if (itemBeatsWinner) {
      matchCluster.winner = item;
      matchCluster.winnerMatched = itemMatched;
      if (itemVec !== undefined) matchCluster.winnerEmbedding = itemVec;
    }

    const mergedSet = new Set(matchCluster.sourceFactIds);
    for (const factKey of item.sourceFactIds) mergedSet.add(factKey);
    matchCluster.sourceFactIds = [...mergedSet];
    matchCluster.merged = true;
  }

  return clusters.map((cluster) => {
    if (!cluster.merged) return cluster.winner;
    const mergedIds = mergeAccumulatedSourceFactIds(
      cluster.winner.sourceFactIds,
      cluster.sourceFactIds,
      cluster.winner.contradictionFactIds,
      factsById,
    );
    const rebuilt = buildObservationDocument(
      {
        subject: cluster.winner.subject,
        kind: cluster.winner.kind,
        claim: cluster.winner.claim,
        topics: cluster.winner.topics,
        ...(cluster.winner.condition !== undefined ? { condition: cluster.winner.condition } : {}),
        ...(cluster.winner.consequence !== undefined
          ? { consequence: cluster.winner.consequence }
          : {}),
        sourceFactIds: mergedIds,
        contradictionFactIds: cluster.winner.contradictionFactIds,
      },
      factsById,
      run,
      behavior,
    ).observation;
    return { ...rebuilt, observationKey: cluster.winner.observationKey };
  });
}

/** Distinct behavioral days among the support facts' observed times. */
export function distinctSupportDayCount(
  dates: ReadonlyArray<{ observedAt: Date }>,
  behavior: BehaviorTime,
): number {
  const days = new Set<string>();
  for (const fact of dates) {
    days.add(behavioralDay(fact.observedAt, behavior));
  }
  return days.size;
}

export async function runScheduledConsolidation(
  deps: ConsolidationDeps,
  now: Date = new Date(),
): Promise<ConsolidationRunResult> {
  const { pool, config } = deps;
  const runId = `auto-${now.getTime()}`;
  const log = deps.log ?? ((message: string) => console.log(message));

  const factSignature = factSignatureFor(config, deps.factExtractionPromptContentHash);
  const observationSignature = observationGenerationSignature(
    OBSERVATION_CONSOLIDATION_PROMPT_VERSION,
    {
      model: config.model,
      taskMaxTokens: config.observationMaxOutputTokens,
      taskTemperature: 0.1,
      maxFacts: config.observationMaxFacts,
      maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
      promptContentHash: promptContentHash(deps.systemPrompt),
    },
  );

  const stateBefore = await getIngestState(pool);
  const countedBefore = stateBefore?.newFactsSinceConsolidation ?? 0;

  const rawTurns = await selectLastCompletedTurns(pool, config.observationMaxTurns);
  if (rawTurns.length === 0) {
    throw new Error("No completed turns matched the bounded selector");
  }
  // Load production facts before persisting the run so the recorded turn list,
  // source fingerprint, and artifact identities match the exact fitted window.
  const rawFacts = await getFactsByTurns(pool, rawTurns.map((turn) => turn.turnId));
  const fitted = fitTurnsToConsolidationBudget(rawTurns, rawFacts, {
    maxFacts: config.observationMaxFacts,
    maxSourceChars: MAX_OBSERVATION_SOURCE_CHARS,
  });
  if (fitted.trimmedTurns > 0) {
    log(
      `[MEMORY] consolidation window trimmed to fit budget: turns=${String(fitted.turns.length)}/${String(rawTurns.length)} facts=${String(fitted.facts.length)}/${String(rawFacts.length)} chars=${String(fitted.sourceChars)}/${String(MAX_OBSERVATION_SOURCE_CHARS)}`,
    );
  }
  const turns = fitted.turns;
  const facts = fitted.facts;

  const sourceHash = sourceFingerprint(turns);
  const factSetId = hashArtifact("fact-set", sourceHash, factSignature, "cacheable");
  const observationSetId = hashArtifact(
    "observation-set",
    factSetId,
    observationSignature,
    "cacheable",
  );
  const consolidationVersion = OBSERVATION_CONSOLIDATION_PROMPT_VERSION;

  await pool.query(
    `INSERT INTO memory_run
       (run_id, status, facts_status, observations_status, max_turns,
        source_fingerprint, fact_set_id, observation_set_id,
        fact_generation_signature, observation_generation_signature)
     VALUES ($1, 'planned', 'complete', 'pending', $2, $3, $4, $5, $6, $7)`,
    [
      runId,
      turns.length,
      sourceHash,
      factSetId,
      observationSetId,
      factSignature,
      observationSignature,
    ],
  );
  await pool.query(
    `INSERT INTO memory_run_turn (run_id, position, turn_id)
     SELECT $1, i.ord - 1, i.turn_id
     FROM unnest($2::uuid[]) WITH ORDINALITY AS i(turn_id, ord)`,
    [runId, turns.map((turn) => turn.turnId)],
  );

  try {
    await pool.query(
      `UPDATE memory_run SET status = 'facts-ready', fact_count = $2 WHERE run_id = $1`,
      [runId, facts.length],
    );

    const observations = await consolidateObservations(deps, {
      runId,
      observationSetId,
      factSetId,
      consolidationVersion,
      observationSignature,
      turns,
      facts,
    });

    // Consume exactly the facts counted when this run started (relative
    // subtract, so facts written by a concurrent ingest stay counted), and
    // stamp the interval only after the run's artifacts are durable. Pending
    // promotion recovery does not depend on this counter: completed runs are
    // reconciled by promotion id.
    await updateIngestState(pool, {
      lastConsolidatedAt: now,
      consumeFacts: countedBefore,
    });
    log(
      `scheduled consolidation ${runId} complete: ${facts.length} fact(s), ${observations} observation artifact(s)`,
    );
    return {
      runId,
      selectedTurnCount: turns.length,
      factCount: facts.length,
      observations,
      omissions: await countOmissions(pool, runId),
      llmCalls: 1,
    };
  } catch (error) {
    await pool.query(
      `UPDATE memory_run
       SET status = 'failed',
           facts_status = CASE WHEN facts_status = 'complete' THEN 'complete' ELSE 'failed' END,
           observations_status = 'failed',
           error = $2
       WHERE run_id = $1`,
      // Durable metadata: a fixed category, never error text (error messages
      // can carry model-derived content).
      [runId, memoryErrorCategory(error)],
    ).catch(() => undefined);
    throw error;
  }
}

function factSignatureFor(config: MemoryConfig, promptContentHashValue: string): string {
  return factGenerationSignature(FACT_EXTRACTION_PROMPT_VERSION, {
    model: config.model,
    providerBaseUrl: config.openrouterBaseUrl,
    taskMaxTokens: 8000,
    taskTemperature: 0.1,
    batchTurns: config.factBatchTurns,
    batchMaxChars: config.factBatchMaxChars,
    promptContentHash: promptContentHashValue,
  });
}

async function consolidateObservations(
  deps: ConsolidationDeps,
  input: {
    runId: string;
    observationSetId: string;
    factSetId: string;
    consolidationVersion: string;
    observationSignature: string;
    turns: readonly SourceTurn[];
    facts: readonly MemoryFact[];
  },
): Promise<number> {
  const { pool } = deps;
  const facts = input.facts;
  // Artifacts are per-run and immutable: observation_set_id is a stable
  // logical identity shared across runs over the same source window, so a
  // re-run must never delete another run's artifacts or evidence (that would
  // erase the provenance promotion items and canonical history point at).
  // Each run's artifacts are keyed UNIQUE (run_id, observation_key) and
  // inserted idempotently; failed runs leave their partial artifacts in place.

  if (facts.length === 0) {
    await pool.query(
      `UPDATE memory_run
       SET status = 'observations-ready', observations_status = 'complete',
           observation_count = 0, observation_candidate_count = 0,
           observation_accepted_count = 0, observation_omitted_count = 0,
           completed_at = now()
       WHERE run_id = $1`,
      [input.runId],
    );
    return 0;
  }
  if (facts.length > deps.config.observationMaxFacts) {
    throw new MemorySourceBudgetError(
      `Fact set contains ${facts.length} facts; reduce the bounded selector (limit ${deps.config.observationMaxFacts})`,
    );
  }

  // Turn-sourced facts only: observation consolidation builds evidence from
  // conversation turns; article-sourced facts (turnKey null) carry their
  // provenance in the reaction link and never feed turn consolidation.
  const turnFacts = facts.filter(
    (fact): fact is MemoryFact & { turnKey: string } => fact.turnKey !== null,
  );
  const factsForPrompt = turnFacts.map(toPromptFact);
  const source = renderFactInput(factsForPrompt);
  if (source.length > MAX_OBSERVATION_SOURCE_CHARS) {
    throw new MemorySourceBudgetError(
      `Observation source is ${source.length} characters; reduce the bounded selector (limit ${MAX_OBSERVATION_SOURCE_CHARS})`,
    );
  }
  const existingCanonical = await loadActiveCanonicalReferences(pool, deps.subjects, "conversation");
  const factEmbeddingsById = new Map<string, readonly number[]>();
  if (turnFacts.length > 0 && existingCanonical.some((ref) => ref.embedding != null)) {
    const embResult = await pool.query<{ fact_id: string; embedding_text: string }>(
      `SELECT fact_id, embedding::text AS embedding_text
       FROM memory_semantic_embedding
       WHERE fact_id = ANY($1::uuid[])
         AND embedding IS NOT NULL`,
      [turnFacts.map((fact) => fact.id)],
    );
    for (const row of embResult.rows) {
      const parsed = parsePgVector(row.embedding_text);
      if (parsed !== null) factEmbeddingsById.set(row.fact_id, parsed);
    }
  }
  const selectedExisting = selectExistingObservationsForPrompt(
    existingCanonical,
    turnFacts.map((fact) => ({
      subject: fact.subject,
      claim: fact.claim,
      topics: fact.topics,
      embedding: factEmbeddingsById.get(fact.id) ?? null,
    })),
  );
  const prompt = buildObservationConsolidationPrompt(
    deps.systemPrompt,
    source,
    selectedExisting.text || undefined,
  );
  const result = await deps.callLlm({
    systemPrompt: prompt.systemPrompt,
    userMessage: prompt.messages[0]!.content,
    taskPreset: taskPresets(deps.config).memoryObservationConsolidation,
    responseFormat:
      buildObservationConsolidationResponseFormat(deps.subjects) as Record<string, unknown>,
  });
  assertCompleteResponse(result.finishReason, "Memory observation consolidation");

  const output = parseObservationConsolidationOutput(result.text, deps.subjects);
  const factsById = new Map(facts.map((fact) => [factIdentifier(fact), fact]));
  const runInfo = {
    runId: input.runId,
    observationSetId: input.observationSetId,
    factSetId: input.factSetId,
    consolidationVersion: input.consolidationVersion,
  };
  const observationCandidates = output.observations.map((item) => {
    const allIds = [...item.sourceFactIds, ...(item.contradictionFactIds ?? [])];
    if (new Set(allIds).size !== allIds.length) {
      throw new MemoryLlmOutputError(
        "Observation reused a fact as both support and contradiction",
      );
    }
    for (const id of allIds) {
      if (!factsById.has(id)) {
        throw new MemoryLlmOutputError(
          "Observation referenced an unknown fact id",
        );
      }
    }
    return {
      observation: buildObservationDocument(item, factsById, runInfo, deps.behavior).observation,
      revisesExistingId: item.revisesExistingId,
    };
  });

  // Policy filter: accepted candidates become artifacts; rejected candidates
  // are recorded as omissions with their reasons.
  const omissionReasonCounts = new Map<ObservationOmissionReason, number>();
  const accepted: Array<{
    readonly observation: BuiltObservation;
    readonly revisesExistingId?: string;
  }> = [];
  const omissions: Array<{
    observation: BuiltObservation;
    reason: ObservationOmissionReason;
  }> = [];
  for (const candidate of observationCandidates) {
    const { observation } = candidate;
    const decision = evaluateObservationCandidate(
      {
        subject: observation.subject,
        kind: observation.kind,
        claim: observation.claim,
        topics: observation.topics,
        ...(observation.condition !== undefined ? { condition: observation.condition } : {}),
        ...(observation.consequence !== undefined
          ? { consequence: observation.consequence }
          : {}),
        sourceFactIds: observation.sourceFactIds,
        contradictionFactIds: observation.contradictionFactIds,
      },
      factsById,
    );
    if (decision.eligible) {
      accepted.push(candidate);
      continue;
    }
    if (decision.reason !== undefined) {
      omissionReasonCounts.set(
        decision.reason,
        (omissionReasonCounts.get(decision.reason) ?? 0) + 1,
      );
      omissions.push({ observation, reason: decision.reason });
    }
  }

  // Reconcile accepted observations against already-active canonical
  // observations (explicit [E#] handle, lexical duplicate, fact overlap, then
  // optional fail-open semantic similarity), accumulate source evidence on
  // revisions, and deduplicate within the run.
  const matches: Array<MatchedCanonicalObservation | null> = accepted.map((entry) =>
    reconcileObservationCandidate(
      {
        subject: entry.observation.subject,
        kind: entry.observation.kind,
        claim: entry.observation.claim,
        sourceFactIds: entry.observation.sourceFactIds,
        ...(entry.revisesExistingId !== undefined
          ? { revisesExistingId: entry.revisesExistingId }
          : {}),
      },
      existingCanonical,
      { handleToReference: selectedExisting.handleToReference },
    ),
  );

  const candidateEmbeddingsByIndex = new Map<number, readonly number[]>();
  const unmatchedIndices = matches
    .map((match, idx) => (match === null ? idx : -1))
    .filter((idx) => idx >= 0);

  if (
    unmatchedIndices.length > 0 &&
    deps.embeddingClient !== undefined &&
    !deps.embeddingClient.busy &&
    existingCanonical.some((ref) => ref.embedding != null)
  ) {
    for (let offset = 0; offset < unmatchedIndices.length; offset += EMBEDDING_MAX_INPUTS) {
      const batchIndices = unmatchedIndices.slice(offset, offset + EMBEDDING_MAX_INPUTS);
      const texts = batchIndices.map((idx) => {
        const obs = accepted[idx]!.observation;
        return renderEmbeddingInput({
          claim: obs.claim,
          condition: obs.condition,
          consequence: obs.consequence,
        });
      });
      try {
        const vectors = await deps.embeddingClient.embed(texts, "document");
        for (let k = 0; k < batchIndices.length; k += 1) {
          const idx = batchIndices[k]!;
          const vector = vectors[k];
          if (vector === undefined) continue;
          candidateEmbeddingsByIndex.set(idx, vector);
          const obs = accepted[idx]!.observation;
          matches[idx] = reconcileObservationCandidate(
            {
              subject: obs.subject,
              kind: obs.kind,
              claim: obs.claim,
              sourceFactIds: obs.sourceFactIds,
              embedding: vector,
            },
            existingCanonical,
          );
        }
      } catch {
        break;
      }
    }
  }

  const allFactsById = new Map(factsById);
  const missingHistoricalKeys = [
    ...new Set(
      matches
        .filter((match): match is MatchedCanonicalObservation => match !== null)
        .flatMap((match) => match.sourceFactIds)
        .filter((key) => !allFactsById.has(key)),
    ),
  ];
  if (missingHistoricalKeys.length > 0) {
    const historicalFacts = await getFactsByKeys(pool, missingHistoricalKeys);
    for (const fact of historicalFacts) {
      if (fact.turnKey !== null) {
        allFactsById.set(fact.factKey, fact);
      }
    }
  }

  const matchedKeys = new Set<string>();
  const resolvedObservations: BuiltObservation[] = accepted.map((entry, idx) => {
    const { observation } = entry;
    const match = matches[idx] ?? null;
    if (match === null) return observation;
    matchedKeys.add(match.observationKey);
    const compatibleHistoricalKeys = match.sourceFactIds.filter((key) => {
      const fact = allFactsById.get(key);
      return fact !== undefined && fact.turnKey !== null;
    });
    return applyMatchedObservationWithEvidence({
      observation,
      match,
      compatibleHistoricalKeys,
      factsById: allFactsById,
      run: runInfo,
      behavior: deps.behavior,
    });
  });

  const uniqueObservations = deduplicateRunObservations(
    resolvedObservations,
    allFactsById,
    runInfo,
    deps.behavior,
    {
      embeddingsByIndex: candidateEmbeddingsByIndex,
      matchedKeys,
    },
  );

  for (const observation of uniqueObservations) {
    // One transaction per artifact: the artifact row and its evidence links
    // commit together, so a crash can never leave an artifact without its
    // provenance (and a retried run heals idempotently instead of skipping).
    await withTransaction(pool, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO memory_observation
           (run_id, observation_set_id, observation_key, subject_id, kind, claim,
            condition, consequence, topics, support_count, distinct_turn_count,
            distinct_day_count, contradiction_count, first_observed_at, last_observed_at,
            evidence_strength, status, consolidation_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'active', $17)
         ON CONFLICT (run_id, observation_key) DO NOTHING
         RETURNING id`,
        [
          input.runId,
          input.observationSetId,
          observation.observationKey,
          observation.subject,
          observation.kind,
          observation.claim,
          observation.condition ?? null,
          observation.consequence ?? null,
          observation.topics,
          observation.supportCount,
          observation.distinctTurnCount,
          observation.distinctDayCount,
          observation.contradictionCount,
          observation.firstObservedAt,
          observation.lastObservedAt,
          observation.evidenceStrength,
          input.consolidationVersion,
        ],
      );
      let artifactId = inserted.rows[0]?.id;
      if (artifactId === undefined) {
        const existing = await client.query<{ id: string }>(
          `SELECT id FROM memory_observation WHERE run_id = $1 AND observation_key = $2`,
          [input.runId, observation.observationKey],
        );
        artifactId = existing.rows[0]?.id;
        if (artifactId === undefined) {
          throw new Error(
            `Artifact ${observation.observationKey} vanished during consolidation`,
          );
        }
      }
      const evidenceRows = [
        ...observation.sourceFactIds.map((factKey, index) => ({
          factKey,
          role: "support" as const,
          position: index,
        })),
        ...observation.contradictionFactIds.map((factKey, index) => ({
          factKey,
          role: "contradiction" as const,
          position: index,
        })),
      ];
      if (evidenceRows.length > 0) {
        await client.query(
          `INSERT INTO memory_observation_evidence (observation_id, fact_id, role, position)
           SELECT $1, f.id, i.role, i.position
           FROM unnest($2::text[], $3::text[], $4::int[]) AS i(fact_key, role, position)
           JOIN memory_fact f ON f.fact_key = i.fact_key
           ON CONFLICT (observation_id, fact_id, role) DO NOTHING`,
          [
            artifactId,
            evidenceRows.map((row2) => row2.factKey),
            evidenceRows.map((row2) => row2.role),
            evidenceRows.map((row2) => row2.position),
          ],
        );
      }
    });
  }

  for (const [index, omission] of omissions.entries()) {
    const omissionId = hashArtifact(
      "observation-omission",
      input.runId,
      String(index),
      omission.observation.observationKey,
    );
    // Omission row and its evidence links commit together: aggregate
    // provenance (which facts supported or contradicted the rejected
    // candidate) is never missing while the omission row exists.
    const evidenceRows = [
      ...omission.observation.sourceFactIds.map((factKey, position) => ({
        factKey,
        role: "support" as const,
        position,
      })),
      ...omission.observation.contradictionFactIds.map((factKey, position) => ({
        factKey,
        role: "contradiction" as const,
        position,
      })),
    ];
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO memory_observation_omission
           (omission_id, run_id, observation_set_id, observation_key, subject_id, kind,
            claim, condition, consequence, topics, support_count, distinct_turn_count,
            distinct_day_count, contradiction_count, first_observed_at, last_observed_at,
            reason, policy_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         ON CONFLICT (omission_id) DO NOTHING`,
        [
          omissionId,
          input.runId,
          input.observationSetId,
          omission.observation.observationKey,
          omission.observation.subject,
          omission.observation.kind,
          omission.observation.claim,
          omission.observation.condition ?? null,
          omission.observation.consequence ?? null,
          omission.observation.topics,
          omission.observation.supportCount,
          omission.observation.distinctTurnCount,
          omission.observation.distinctDayCount,
          omission.observation.contradictionCount,
          omission.observation.firstObservedAt,
          omission.observation.lastObservedAt,
          omission.reason,
          OBSERVATION_POLICY_VERSION,
        ],
      );
      if (evidenceRows.length > 0) {
        await client.query(
          `INSERT INTO memory_observation_omission_evidence (omission_id, fact_id, role, position)
           SELECT o.id, f.id, i.role, i.position
           FROM memory_observation_omission o
           CROSS JOIN unnest($2::text[], $3::text[], $4::int[]) AS i(fact_key, role, position)
           JOIN memory_fact f ON f.fact_key = i.fact_key
           WHERE o.omission_id = $1
           ON CONFLICT (omission_id, fact_id, role) DO NOTHING`,
          [
            omissionId,
            evidenceRows.map((row) => row.factKey),
            evidenceRows.map((row) => row.role),
            evidenceRows.map((row) => row.position),
          ],
        );
      }
    });
  }

  const storedCount = await countObservationsByRun(pool, input.runId);
  await pool.query(
    `UPDATE memory_run
     SET status = 'observations-ready', observations_status = 'complete',
         observation_count = $2,
         observation_llm_calls = 1,
         observation_candidate_count = $3,
         observation_accepted_count = $4,
         observation_omitted_count = $5,
         completed_at = now()
     WHERE run_id = $1`,
    [
      input.runId,
      storedCount,
      observationCandidates.length,
      storedCount,
      omissions.length,
    ],
  );
  return storedCount;
}

async function countOmissions(pool: PostgresPool, runId: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM memory_observation_omission WHERE run_id = $1`,
    [runId],
  );
  return Number(result.rows[0]?.n ?? 0);
}
