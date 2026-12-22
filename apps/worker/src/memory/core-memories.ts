/**
 * Authored, stage-gated core backstory recall and embedding reconciliation.
 *
 * Core memories live in `memory_core_memory`, completely separate from rolling
 * learned conversation observations (`memory_canonical_observation`) and profile
 * synthesis (`profiles-v2.ts`), so permanent backstory never crowds out learned
 * conversation facts and never leaks intimate memories into early familiarity
 * stages (`min_tier_position <= maxTierPosition`).
 */

import type { PostgresPool } from "@companion/postgres";

import {
  EMBEDDING_CODE_REVISION,
  EMBEDDING_INPUT_VERSION,
  EMBEDDING_MAX_INPUTS,
  EMBEDDING_MODEL,
  EMBEDDING_MODEL_REVISION,
  embeddingContentHash,
  renderEmbeddingInput,
  vectorLiteral,
  type EmbeddingClient,
} from "./embeddings.ts";
import { memoryErrorCategory } from "./errors.ts";
import {
  areClaimsNearDuplicate,
  buildTsQueryText,
  normalizedLexicalScore,
  normalizedSemanticScore,
  recentRecallPenalty,
  sanitizeTextQuery,
} from "./recall.ts";
import type { CoreMemoryRecallItem } from "./types.ts";

export const DEFAULT_CORE_MEMORY_LIMIT = 2;
const DEFAULT_CORE_MEMORY_MAX_CHARS = 1_200;
const CORE_MEMORY_CANDIDATE_LIMIT = 12;
const MIN_CORE_SEMANTIC_SIMILARITY = 0.62;
const MIN_CORE_LEXICAL_SCORE = 0.35;
const SEMANTIC_WEIGHT = 0.7;
const LEXICAL_WEIGHT = 0.3;

const CORE_VECTOR = "to_tsvector('english', c.claim)";

interface CoreMemoryCandidateRow {
  id: string;
  subject_id: string;
  subject_role: string;
  claim: string;
  topics: string[];
  min_tier_position: number;
  text_score: number | null;
  similarity?: number | null;
  embedding_content_hash?: string | null;
}

function validatedCoreSimilarity(row: {
  readonly claim: string;
  readonly similarity?: number | null;
  readonly embedding_content_hash?: string | null;
}): number | null {
  if (row.similarity === undefined || row.similarity === null || !Number.isFinite(row.similarity)) {
    return null;
  }
  if (typeof row.embedding_content_hash !== "string" || row.embedding_content_hash.length === 0) {
    return null;
  }
  const expected = embeddingContentHash(renderEmbeddingInput({ claim: row.claim }));
  if (expected !== row.embedding_content_hash) return null;
  return Math.max(-1, Math.min(1, row.similarity));
}

export interface RecallCoreMemoriesOptions {
  readonly query: string;
  /** Maximum `min_tier_position` allowed for this turn (fail-closed default: 0). */
  readonly maxTierPosition?: number | null;
  readonly limit?: number;
  readonly maxChars?: number;
  readonly embeddingClient?: EmbeddingClient;
  /** Optional pre-computed query vector to share one embedding call across recall surfaces. */
  readonly queryVector?: readonly number[];
  readonly recentlyRecalledIds?: ReadonlySet<string>;
  readonly log?: (message: string) => void;
}

/**
 * Retrieve up to `limit` (default 2) genuinely relevant, stage-eligible core
 * memories using hybrid pgvector + lexical matching. Returns an empty array
 * when no core memory clears the relevance bar, avoiding forced lore on
 * ordinary turns.
 */
export async function recallCoreMemories(
  pool: PostgresPool,
  input: RecallCoreMemoriesOptions,
): Promise<readonly CoreMemoryRecallItem[]> {
  const query = input.query.trim();
  if (!query) return [];
  const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_CORE_MEMORY_LIMIT, 6));
  const maxChars = Math.max(200, input.maxChars ?? DEFAULT_CORE_MEMORY_MAX_CHARS);
  const maxTierPosition =
    typeof input.maxTierPosition === "number" && Number.isInteger(input.maxTierPosition) && input.maxTierPosition >= 0
      ? input.maxTierPosition
      : 0;
  const log = input.log ?? (() => undefined);

  const sanitized = sanitizeTextQuery(query);
  const tsQueryText = buildTsQueryText(sanitized);

  let queryVectorLiteral: string | null = null;
  if (input.queryVector !== undefined) {
    try {
      queryVectorLiteral = vectorLiteral(input.queryVector);
    } catch {
      queryVectorLiteral = null;
    }
  } else if (input.embeddingClient !== undefined) {
    try {
      const [vector] = await input.embeddingClient.embed([query], "query");
      if (vector !== undefined) {
        queryVectorLiteral = vectorLiteral(vector);
      }
    } catch (error) {
      log(
        `[MEMORY] core-memory query embedding failed (${memoryErrorCategory(error)}); continuing with lexical match`,
      );
    }
  }

  let lexicalPromise: Promise<{ rows: CoreMemoryCandidateRow[] }> = Promise.resolve({ rows: [] });
  if (tsQueryText.length > 0) {
    const lexParams: unknown[] = [CORE_MEMORY_CANDIDATE_LIMIT, maxTierPosition, tsQueryText];
    let embedSelect = "";
    if (queryVectorLiteral !== null) {
      lexParams.push(
        queryVectorLiteral,
        EMBEDDING_INPUT_VERSION,
        EMBEDDING_MODEL,
        EMBEDDING_MODEL_REVISION,
        EMBEDDING_CODE_REVISION,
      );
      embedSelect =
        `, CASE WHEN c.embedding IS NOT NULL AND c.embedding_input_version = $5 AND c.embedding_model = $6 AND c.embedding_model_revision = $7 AND c.embedding_code_revision = $8` +
        ` THEN (1 - (c.embedding <=> $4::vector(768)))::real ELSE NULL END AS similarity` +
        `, c.embedding_content_hash`;
    }
    const lexSql = `SELECT c.id, c.subject_id, s.role AS subject_role, c.claim, c.topics, c.min_tier_position,
              ts_rank(${CORE_VECTOR}, q.query, 1) AS text_score${embedSelect}
       FROM memory_core_memory c
       JOIN memory_subject s ON s.id = c.subject_id
       CROSS JOIN (SELECT websearch_to_tsquery('english', $3) AS query) q
       WHERE c.enabled = true
         AND c.min_tier_position <= $2
         AND q.query @@ ${CORE_VECTOR}
       ORDER BY text_score DESC, c.id ASC
       LIMIT $1`;
    lexicalPromise = pool.query<CoreMemoryCandidateRow>(lexSql, lexParams);
  }

  let semanticPromise: Promise<{ rows: CoreMemoryCandidateRow[] }> = Promise.resolve({ rows: [] });
  let semanticFailed = false;
  if (queryVectorLiteral !== null) {
    const semSql = `SELECT c.id, c.subject_id, s.role AS subject_role, c.claim, c.topics, c.min_tier_position,
              NULL::real AS text_score,
              (1 - (c.embedding <=> $3::vector(768)))::real AS similarity,
              c.embedding_content_hash
       FROM memory_core_memory c
       JOIN memory_subject s ON s.id = c.subject_id
       WHERE c.enabled = true
         AND c.min_tier_position <= $2
         AND c.embedding IS NOT NULL
         AND c.embedding_input_version = $4
         AND c.embedding_model = $5
         AND c.embedding_model_revision = $6
         AND c.embedding_code_revision = $7
       ORDER BY c.embedding <=> $3::vector(768) ASC
       LIMIT $1`;
    semanticPromise = pool
      .query<CoreMemoryCandidateRow>(semSql, [
        CORE_MEMORY_CANDIDATE_LIMIT,
        maxTierPosition,
        queryVectorLiteral,
        EMBEDDING_INPUT_VERSION,
        EMBEDDING_MODEL,
        EMBEDDING_MODEL_REVISION,
        EMBEDDING_CODE_REVISION,
      ])
      .catch((error) => {
        semanticFailed = true;
        log(`[MEMORY] core-memory semantic lookup failed (${memoryErrorCategory(error)}); using lexical candidates`);
        return { rows: [] };
      });
  }

  const [lexRes, semRes] = await Promise.all([lexicalPromise, semanticPromise]);
  const semanticUsed = queryVectorLiteral !== null && !semanticFailed;

  const merged = new Map<string, { row: CoreMemoryCandidateRow; textScore: number; similarity: number | null }>();
  for (const row of lexRes.rows) {
    merged.set(row.id, {
      row,
      textScore: row.text_score ?? 0,
      similarity: semanticUsed ? validatedCoreSimilarity(row) : null,
    });
  }
  for (const row of semRes.rows) {
    const sim = validatedCoreSimilarity(row);
    if (sim === null) continue;
    const existing = merged.get(row.id);
    if (existing !== undefined) {
      existing.similarity = existing.similarity === null ? sim : Math.max(existing.similarity, sim);
    } else {
      merged.set(row.id, { row, textScore: 0, similarity: sim });
    }
  }

  const scored: CoreMemoryRecallItem[] = [];
  for (const { row, textScore, similarity } of merged.values()) {
    const lexRel = normalizedLexicalScore(textScore);
    let relevance: number | null = null;
    if (semanticUsed && similarity !== null) {
      if (similarity < MIN_CORE_SEMANTIC_SIMILARITY && lexRel < MIN_CORE_LEXICAL_SCORE) {
        continue;
      }
      relevance = SEMANTIC_WEIGHT * normalizedSemanticScore(similarity) + LEXICAL_WEIGHT * lexRel;
    } else {
      if (lexRel < MIN_CORE_LEXICAL_SCORE) {
        continue;
      }
      relevance = semanticUsed ? lexRel * 0.75 : lexRel;
    }
    const cooldownKey = `core:${row.id}`;
    const penalty = input.recentlyRecalledIds?.has(cooldownKey)
      ? recentRecallPenalty(relevance)
      : 0;
    const score = Math.max(0, relevance - penalty);
    scored.push({
      id: row.id,
      subject: row.subject_id,
      subjectRole: row.subject_role as "user" | "assistant" | "relationship",
      claim: row.claim,
      topics: row.topics,
      minTierPosition: row.min_tier_position,
      score,
      ...(similarity !== null ? { semanticSimilarity: similarity } : {}),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const selected: CoreMemoryRecallItem[] = [];
  let usedChars = 0;
  for (const item of scored) {
    if (selected.length >= limit) break;
    if (selected.some((existing) => areClaimsNearDuplicate(existing.claim, item.claim))) {
      continue;
    }
    const itemChars = item.claim.length + 10;
    if (selected.length > 0 && usedChars + itemChars > maxChars) break;
    selected.push(item);
    usedChars += itemChars;
  }
  return selected;
}

/**
 * Backfill/refresh pgvector embeddings for enabled `memory_core_memory` rows
 * whose vector is missing, stale relative to the current claim text, or built
 * under an older embedding model/version.
 *
 * Scans enabled core memories and verifies `embedding_content_hash` against
 * the rendered claim so edits made via SQL or config-manager are always
 * re-embedded. Processes up to `maxBatches` sequential batches per call so
 * freshly seeded core-memory sets finish embedding promptly on startup.
 */
export async function reconcileCoreMemoryEmbeddings(input: {
  readonly pool: PostgresPool;
  readonly client: EmbeddingClient;
  readonly batchSize?: number;
  readonly maxBatches?: number;
}): Promise<{ readonly selected: number; readonly stored: number; readonly failed: number }> {
  const batchSize = Math.max(1, Math.min(input.batchSize ?? EMBEDDING_MAX_INPUTS, EMBEDDING_MAX_INPUTS));
  const maxBatches = Math.max(1, Math.min(input.maxBatches ?? 1, 64));
  const candidates = await input.pool.query<{
    id: string;
    claim: string;
    missing_embedding?: boolean;
    embedding_content_hash?: string | null;
    version_mismatch?: boolean;
  }>(
    `SELECT id, claim,
            (embedding IS NULL) AS missing_embedding,
            embedding_content_hash,
            (
              embedding_input_version IS DISTINCT FROM $1
              OR embedding_model IS DISTINCT FROM $2
              OR embedding_model_revision IS DISTINCT FROM $3
              OR embedding_code_revision IS DISTINCT FROM $4
            ) AS version_mismatch
     FROM memory_core_memory
     WHERE enabled = true
     ORDER BY (embedding IS NULL) DESC, updated_at ASC, id ASC
     LIMIT 2000`,
    [
      EMBEDDING_INPUT_VERSION,
      EMBEDDING_MODEL,
      EMBEDDING_MODEL_REVISION,
      EMBEDDING_CODE_REVISION,
    ],
  );

  const stale: Array<{ readonly id: string; readonly rendered: string; readonly hash: string }> = [];
  const maxItems = batchSize * maxBatches;
  for (const row of candidates.rows) {
    const rendered = renderEmbeddingInput({ claim: row.claim });
    const expectedHash = embeddingContentHash(rendered);
    const needsEmbedding =
      row.missing_embedding === true ||
      row.version_mismatch === true ||
      typeof row.embedding_content_hash !== "string" ||
      row.embedding_content_hash !== expectedHash;
    if (!needsEmbedding) continue;
    stale.push({ id: row.id, rendered, hash: expectedHash });
    if (stale.length >= maxItems) break;
  }

  if (stale.length === 0) {
    return { selected: 0, stored: 0, failed: 0 };
  }

  let selected = 0;
  let stored = 0;
  let failed = 0;

  for (let offset = 0; offset < stale.length; offset += batchSize) {
    const chunk = stale.slice(offset, offset + batchSize);
    selected += chunk.length;
    let vectors: readonly (readonly number[])[];
    try {
      vectors = await input.client.embed(
        chunk.map((item) => item.rendered),
        "document",
      );
    } catch {
      failed += chunk.length;
      break;
    }
    for (let i = 0; i < chunk.length; i += 1) {
      const item = chunk[i]!;
      const vector = vectors[i];
      if (vector === undefined) {
        failed += 1;
        continue;
      }
      await input.pool.query(
        `UPDATE memory_core_memory
         SET content_hash = $3,
             embedding = $2::vector(768),
             embedding_content_hash = $3,
             embedding_input_version = $4,
             embedding_model = $5,
             embedding_model_revision = $6,
             embedding_code_revision = $7,
             updated_at = now()
         WHERE id = $1`,
        [
          item.id,
          vectorLiteral(vector),
          item.hash,
          EMBEDDING_INPUT_VERSION,
          EMBEDDING_MODEL,
          EMBEDDING_MODEL_REVISION,
          EMBEDDING_CODE_REVISION,
        ],
      );
      stored += 1;
    }
  }

  return { selected, stored, failed };
}
