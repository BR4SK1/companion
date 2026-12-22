import {
  withTransaction,
  type PostgresPool,
  type PostgresPoolClient,
} from "@companion/postgres";

import { IMAGE_MESSAGE_MARKER } from "../image/types.ts";
import {
  EMBEDDING_CODE_REVISION,
  EMBEDDING_INPUT_VERSION,
  EMBEDDING_MODEL,
  EMBEDDING_MODEL_REVISION,
} from "../memory/embeddings.ts";
import {
  MEMORY_PROFILE_PROMPT_VERSION,
  TEMPORAL_SUMMARY_PROMPT_VERSION,
  promptContentHash,
} from "../memory/prompts.ts";
import { getPromptTemporalPeriods } from "../memory/temporal/periods.ts";
import { isValidTimezone, type BehaviorTime } from "../memory/time.ts";
import type { MemoryFact } from "../memory/types.ts";
import type {
  RelationshipAnswer,
  RelationshipConfiguration,
  RelationshipParticipant,
  RelationshipQuestion,
  RelationshipTier,
} from "../relationship/types.ts";
import {
  analyzeChatTurns,
  analyzeImageJobs,
  analyzeMemoryHealth,
  analyzeRelationship,
  buildFlaggedBundle,
} from "./analyzers.ts";
import type {
  AuditCanonicalObservation,
  AuditDecisionRecord,
  AuditEmbeddingStats,
  AuditFactWithSources,
  AuditFinding,
  AuditImageJobRecord,
  AuditImageOfflineEventRecord,
  AuditIngestStateRecord,
  AuditMemoryFailureRecord,
  AuditMemoryInput,
  AuditMemoryOperationCount,
  AuditOptions,
  AuditProfileRowRecord,
  AuditProfileSnapshot,
  AuditPromptMessageRecord,
  AuditPromptModuleRecord,
  AuditRelationshipInput,
  AuditReport,
  AuditSeverity,
  AuditShadowAttemptStats,
  AuditSubjectRecord,
  AuditTemporalSummaryRecord,
  AuditTurnRecord,
  AuditVectorSimilarityPair,
} from "./types.ts";

const AUDIT_STATEMENT_TIMEOUT_MS = 15_000;
const BORDERLINE_SIMILARITY_FLOOR = 0.86;

async function loadTurns(
  client: PostgresPoolClient,
  limit: number,
): Promise<AuditTurnRecord[]> {
  const turnRows = await client.query<{
    turn_id: string;
    status: string;
    attempt: number;
    selected_pattern_id: string | null;
    error: string | null;
    created_at: Date;
    completed_at: Date | null;
    attempt_id: string | null;
    chat_id: string | null;
    chat_state: string | null;
    request_model: string | null;
    response_model: string | null;
    max_tokens: number | null;
    reply_content: string | null;
    application_rejection: string | null;
    chat_error_kind: string | null;
    usage_prompt_tokens: number | null;
    usage_completion_tokens: number | null;
    usage_total_tokens: number | null;
    finish_reason: string | null;
  }>(
    `SELECT t.id AS turn_id, t.status, t.attempt, t.selected_pattern_id, t.error,
            t.created_at, t.completed_at,
            ta.id AS attempt_id,
            tac.id AS chat_id, tac.state AS chat_state,
            tac.request_model, tac.response_model, tac.max_tokens,
            tac.reply_content, tac.application_rejection,
            tac.error_kind AS chat_error_kind,
            tac.usage_prompt_tokens, tac.usage_completion_tokens, tac.usage_total_tokens,
            ch.finish_reason
     FROM conversation_turn t
     LEFT JOIN LATERAL (
       SELECT id
       FROM trace_attempt
       WHERE turn_id = t.id
       ORDER BY attempt DESC
       LIMIT 1
     ) ta ON true
     LEFT JOIN trace_attempt_chat tac ON tac.attempt_id = ta.id
     LEFT JOIN LATERAL (
       SELECT finish_reason
       FROM trace_attempt_chat_choice
       WHERE chat_id = tac.id
       ORDER BY position ASC
       LIMIT 1
     ) ch ON true
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $1`,
    [limit],
  );

  if (turnRows.rows.length === 0) return [];

  const turnIds = turnRows.rows.map((row) => row.turn_id);
  const attemptIds = turnRows.rows
    .map((row) => row.attempt_id)
    .filter((id): id is string => id !== null);
  const chatIds = turnRows.rows
    .map((row) => row.chat_id)
    .filter((id): id is string => id !== null);

  const userMessagesResult = await client.query<{ turn_id: string; content: string }>(
    `SELECT turn_id, content
     FROM conversation_message
     WHERE turn_id = ANY($1::uuid[]) AND role = 'user'
     ORDER BY turn_id, seq`,
    [turnIds],
  );
  const chatMessagesResult =
    chatIds.length > 0
      ? await client.query<{
          chat_id: string;
          position: number;
          role: string;
          chunk: string | null;
          content: string;
          source_message_id: string | null;
        }>(
          `SELECT chat_id, position, role, chunk, content, source_message_id
           FROM trace_attempt_chat_message
           WHERE chat_id = ANY($1::uuid[])
           ORDER BY chat_id, position`,
          [chatIds],
        )
      : { rows: [] };
  const decisionsResult =
    attemptIds.length > 0
      ? await client.query<{
          attempt_id: string;
          question_id: string;
          state: string;
          choice: string | null;
          confidence: string | number | null;
          selection: string | null;
          rejection_reason: string | null;
          error_kind: string | null;
        }>(
          `SELECT attempt_id, question_id, state, choice, confidence,
                  selection, rejection_reason, error_kind
           FROM trace_attempt_decision
           WHERE attempt_id = ANY($1::uuid[])
           ORDER BY attempt_id, question_id`,
          [attemptIds],
        )
      : { rows: [] };
  const modulesResult =
    attemptIds.length > 0
      ? await client.query<{
          attempt_id: string;
          module_key: string;
          decision_state: string;
          selected: boolean | null;
          execution_state: string;
          failure_kind: string | null;
          fallback_used: boolean;
          included: boolean;
        }>(
          `SELECT attempt_id, module_key, decision_state, selected,
                  execution_state, failure_kind, fallback_used, included
           FROM trace_attempt_prompt_module
           WHERE attempt_id = ANY($1::uuid[])
           ORDER BY attempt_id, position, module_key`,
          [attemptIds],
        )
      : { rows: [] };

  const userTextByTurn = new Map<string, string[]>();
  for (const row of userMessagesResult.rows) {
    const parts = userTextByTurn.get(row.turn_id) ?? [];
    parts.push(row.content);
    userTextByTurn.set(row.turn_id, parts);
  }

  const promptByChat = new Map<string, AuditPromptMessageRecord[]>();
  for (const row of chatMessagesResult.rows) {
    const list = promptByChat.get(row.chat_id) ?? [];
    list.push({
      position: row.position,
      role: row.role,
      chunk: row.chunk,
      content: row.content,
      sourceMessageId: row.source_message_id,
    });
    promptByChat.set(row.chat_id, list);
  }

  const decisionsByAttempt = new Map<string, AuditDecisionRecord[]>();
  for (const row of decisionsResult.rows) {
    const list = decisionsByAttempt.get(row.attempt_id) ?? [];
    list.push({
      questionId: row.question_id,
      state: row.state,
      choice: row.choice,
      confidence: row.confidence === null ? null : Number(row.confidence),
      selection: row.selection,
      rejectionReason: row.rejection_reason,
      errorKind: row.error_kind,
    });
    decisionsByAttempt.set(row.attempt_id, list);
  }

  const modulesByAttempt = new Map<string, AuditPromptModuleRecord[]>();
  for (const row of modulesResult.rows) {
    const list = modulesByAttempt.get(row.attempt_id) ?? [];
    list.push({
      moduleKey: row.module_key,
      decisionState: row.decision_state,
      selected: row.selected,
      executionState: row.execution_state,
      failureKind: row.failure_kind,
      fallbackUsed: row.fallback_used,
      included: row.included,
    });
    modulesByAttempt.set(row.attempt_id, list);
  }

  return turnRows.rows.map((row) => ({
    turnId: row.turn_id,
    status: row.status,
    attempt: row.attempt,
    selectedPatternId: row.selected_pattern_id,
    error: row.error,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    chatState: row.chat_state,
    requestModel: row.request_model,
    responseModel: row.response_model,
    maxTokens: row.max_tokens,
    replyContent: row.reply_content,
    applicationRejection: row.application_rejection,
    chatErrorKind: row.chat_error_kind,
    usagePromptTokens: row.usage_prompt_tokens,
    usageCompletionTokens: row.usage_completion_tokens,
    usageTotalTokens: row.usage_total_tokens,
    finishReason: row.finish_reason,
    userText: (userTextByTurn.get(row.turn_id) ?? []).join("\n"),
    promptMessages: row.chat_id !== null ? (promptByChat.get(row.chat_id) ?? []) : [],
    decisions: row.attempt_id !== null ? (decisionsByAttempt.get(row.attempt_id) ?? []) : [],
    promptModules: row.attempt_id !== null ? (modulesByAttempt.get(row.attempt_id) ?? []) : [],
  }));
}

async function loadMemoryInput(
  client: PostgresPoolClient,
  options: AuditOptions,
  now: Date,
): Promise<AuditMemoryInput> {
  const ingestRowResult = await client.query<{
    initialized_at: Date | null;
    watermark_turn_id: string | null;
    watermark_end_at: Date | null;
    last_ingest_at: Date | null;
    new_facts_since_consolidation: number;
    last_consolidated_at: Date | null;
  }>(
    `SELECT initialized_at, watermark_turn_id, watermark_end_at,
            last_ingest_at, new_facts_since_consolidation, last_consolidated_at
     FROM memory_ingest_state
     WHERE id = true`,
  );
  const opsResult = await client.query<{ kind: string; outcome: string; n: number }>(
    `SELECT kind, outcome, count(*)::int AS n
     FROM memory_operation
     WHERE started_at >= $1
     GROUP BY kind, outcome
     ORDER BY kind, outcome`,
    [options.since],
  );
  const failuresResult = await client.query<{
    kind: string;
    started_at: Date;
    detail: string | null;
    run_id: string | null;
    promotion_id: string | null;
  }>(
    `SELECT kind, started_at, detail, run_id, promotion_id
     FROM memory_operation
     WHERE started_at >= $1 AND outcome = 'failed'
     ORDER BY started_at DESC
     LIMIT 15`,
    [options.since],
  );
  const factCountsResult = await client.query<{ total: number; missing_sources: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (
              WHERE f.source_type = 'conversation'
                AND NOT EXISTS (
                  SELECT 1 FROM memory_fact_source_message m WHERE m.fact_id = f.id
                )
            )::int AS missing_sources
     FROM memory_fact f
     WHERE f.created_at >= $1`,
    [options.since],
  );
  const canonicalCountsResult = await client.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n
     FROM memory_canonical_observation
     GROUP BY status`,
  );
  const activeObsResult = await client.query<{
    canonical_observation_id: string;
    canonical_identity_key: string;
    subject_id: string;
    kind: string;
    claim: string;
    condition: string | null;
    consequence: string | null;
    topics: string[];
    support_count: number;
    distinct_turn_count: number;
    distinct_day_count: number;
    contradiction_count: number;
    evidence_strength: string;
    source_fact_keys: string[];
    contradiction_fact_keys: string[];
    content_hash: string;
    revision: number;
    last_observed_at: Date;
  }>(
    `SELECT canonical_observation_id, canonical_identity_key, subject_id, kind,
            claim, condition, consequence, topics,
            support_count, distinct_turn_count, distinct_day_count, contradiction_count,
            evidence_strength, source_fact_keys, contradiction_fact_keys,
            content_hash, revision, last_observed_at
     FROM memory_canonical_observation
     WHERE status = 'active'
     ORDER BY last_observed_at DESC, canonical_observation_id ASC`,
  );
  const subjectsResult = await client.query<{
    id: string;
    role: string;
    profile_enabled: boolean;
  }>(
    `SELECT id, role, profile_enabled
     FROM memory_subject
     ORDER BY position, id`,
  );
  const promptsResult = await client.query<{
    kind: string;
    version: string;
    system_prompt: string;
  }>(
    `SELECT kind, version, system_prompt
     FROM memory_prompt
     WHERE (kind = 'observation_profile' AND version = $1)
        OR (kind = 'temporal_summary' AND version = $2)`,
    [MEMORY_PROFILE_PROMPT_VERSION, TEMPORAL_SUMMARY_PROMPT_VERSION],
  );
  const profileRowsResult = await client.query<{
    subject_id: string;
    fingerprint: string;
    prompt_version: string;
    prompt_content_hash: string;
    content: string;
    source_count: number;
    model: string | null;
    generated_at: Date | null;
  }>(
    `SELECT subject_id, fingerprint, prompt_version, prompt_content_hash,
            content, source_count, model, generated_at
     FROM memory_observation_profile`,
  );
  const staleSourcesResult = await client.query<{
    subject_id: string;
    stale_count: number;
  }>(
    `SELECT s.subject_id,
            count(*) FILTER (
              WHERE c.canonical_observation_id IS NULL
                 OR c.status <> 'active'
                 OR c.content_hash <> s.content_hash
                 OR c.revision <> s.revision
            )::int AS stale_count
     FROM memory_observation_profile_source s
     LEFT JOIN memory_canonical_observation c
       ON c.canonical_observation_id = s.observation_id
     GROUP BY s.subject_id`,
  );
  const inactiveClaimsResult = await client.query<{
    subject_id: string;
    inactive_claim_count: number;
  }>(
    `SELECT pc.subject_id,
            count(*) FILTER (
              WHERE c.canonical_observation_id IS NULL OR c.status <> 'active'
            )::int AS inactive_claim_count
     FROM memory_observation_profile_claim pc
     LEFT JOIN memory_canonical_observation c
       ON c.canonical_observation_id = pc.observation_id
     GROUP BY pc.subject_id`,
  );
  const behaviorResult = await client.query<{
    timezone: string | null;
    day_start_hour: number;
  }>(
    `SELECT t.timezone, b.day_start_hour
     FROM memory_behavior b
     JOIN companion_time_settings t ON t.id = true
     WHERE b.id = 'behavior'`,
  );
  const vectorRegclassResult = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('public.memory_semantic_embedding') IS NOT NULL AS exists`,
  );

  const rawIngest = ingestRowResult.rows[0];
  const ingestState: AuditIngestStateRecord | null =
    rawIngest === undefined
      ? null
      : {
          initializedAt: rawIngest.initialized_at,
          watermarkTurnId: rawIngest.watermark_turn_id,
          watermarkEndAt: rawIngest.watermark_end_at,
          lastIngestAt: rawIngest.last_ingest_at,
          newFactsSinceConsolidation: rawIngest.new_facts_since_consolidation,
          lastConsolidatedAt: rawIngest.last_consolidated_at,
        };

  let turnsBehindWatermark = 0;
  if (ingestState !== null && ingestState.initializedAt !== null) {
    if (ingestState.watermarkTurnId !== null) {
      const lagResult = await client.query<{ n: number }>(
        `WITH turn_ends AS (
           SELECT turn_id,
                  max(created_at) AS end_at,
                  count(*) FILTER (WHERE role = 'user') AS user_count,
                  count(*) FILTER (WHERE role = 'assistant') AS assistant_count
           FROM conversation_message
           WHERE turn_id IS NOT NULL
           GROUP BY turn_id
         ),
         wm AS (
           SELECT s.watermark_turn_id,
                  COALESCE(te.end_at, s.watermark_end_at) AS watermark_end_at
           FROM memory_ingest_state s
           LEFT JOIN turn_ends te ON te.turn_id = s.watermark_turn_id
           WHERE s.id = true
         )
         SELECT count(*)::int AS n
         FROM conversation_turn t
         JOIN turn_ends agg ON agg.turn_id = t.id
         CROSS JOIN wm
         WHERE t.status = 'completed'
           AND agg.user_count > 0
           AND agg.assistant_count > 0
           AND wm.watermark_end_at IS NOT NULL
           AND (agg.end_at, t.id) > (wm.watermark_end_at, wm.watermark_turn_id)`,
      );
      turnsBehindWatermark = lagResult.rows[0]?.n ?? 0;
    } else {
      const lagResult = await client.query<{ n: number }>(
        `WITH turn_ends AS (
           SELECT turn_id,
                  max(created_at) AS end_at,
                  count(*) FILTER (WHERE role = 'user') AS user_count,
                  count(*) FILTER (WHERE role = 'assistant') AS assistant_count
           FROM conversation_message
           WHERE turn_id IS NOT NULL
           GROUP BY turn_id
         )
         SELECT count(*)::int AS n
         FROM conversation_turn t
         JOIN turn_ends agg ON agg.turn_id = t.id
         WHERE t.status = 'completed'
           AND agg.user_count > 0
           AND agg.assistant_count > 0
           AND agg.end_at > $1`,
        [ingestState.initializedAt],
      );
      turnsBehindWatermark = lagResult.rows[0]?.n ?? 0;
    }
  }

  const operations: AuditMemoryOperationCount[] = opsResult.rows.map((row) => ({
    kind: row.kind,
    outcome: row.outcome,
    count: row.n,
  }));

  const recentFailures: AuditMemoryFailureRecord[] = failuresResult.rows.map((row) => ({
    kind: row.kind,
    startedAt: row.started_at.toISOString(),
    detail: row.detail,
    runId: row.run_id,
    promotionId: row.promotion_id,
  }));

  const canonicalStatusCounts: Record<string, number> = {};
  for (const row of canonicalCountsResult.rows) {
    canonicalStatusCounts[row.status] = row.n;
  }

  const activeObservations: AuditCanonicalObservation[] = activeObsResult.rows.map((row) => ({
    canonicalObservationId: row.canonical_observation_id,
    canonicalIdentityKey: row.canonical_identity_key,
    subjectId: row.subject_id,
    kind: row.kind as AuditCanonicalObservation["kind"],
    claim: row.claim,
    condition: row.condition,
    consequence: row.consequence,
    topics: row.topics,
    supportCount: row.support_count,
    distinctTurnCount: row.distinct_turn_count,
    distinctDayCount: row.distinct_day_count,
    contradictionCount: row.contradiction_count,
    evidenceStrength: row.evidence_strength as AuditCanonicalObservation["evidenceStrength"],
    sourceFactKeys: row.source_fact_keys,
    contradictionFactKeys: row.contradiction_fact_keys,
    contentHash: row.content_hash,
    revision: row.revision,
    lastObservedAt: row.last_observed_at,
  }));

  // Evidence facts for all active canonical observations
  const referencedFactKeys = [
    ...new Set(
      activeObservations.flatMap((obs) => [
        ...obs.sourceFactKeys,
        ...obs.contradictionFactKeys,
      ]),
    ),
  ];
  const evidenceFactsByKey = new Map<string, MemoryFact>();
  if (referencedFactKeys.length > 0) {
    const factsResult = await client.query<{
      id: string;
      fact_key: string;
      turn_id: string | null;
      article_reaction_id: string | null;
      subject_id: string;
      kind: string;
      claim: string;
      condition: string | null;
      consequence: string | null;
      topics: string[];
      observed_at: Date;
      explicitness: string;
      evidence_basis: string;
      extraction_version: string;
      ingest_version: string;
    }>(
      `SELECT id, fact_key, turn_id, article_reaction_id, subject_id, kind,
              claim, condition, consequence, topics, observed_at,
              explicitness, evidence_basis, extraction_version, ingest_version
       FROM memory_fact
       WHERE fact_key = ANY($1::text[])`,
      [referencedFactKeys],
    );
    for (const row of factsResult.rows) {
      evidenceFactsByKey.set(row.fact_key, {
        id: row.id,
        factKey: row.fact_key,
        turnId: row.turn_id,
        turnKey: row.turn_id,
        articleReactionId: row.article_reaction_id,
        subject: row.subject_id,
        kind: row.kind as MemoryFact["kind"],
        claim: row.claim,
        condition: row.condition,
        consequence: row.consequence,
        topics: row.topics,
        observedAt: row.observed_at,
        explicitness: row.explicitness as MemoryFact["explicitness"],
        evidenceBasis: row.evidence_basis as MemoryFact["evidenceBasis"],
        extractionVersion: row.extraction_version,
        ingestVersion: row.ingest_version,
      });
    }
  }

  // Subjects & profiles
  const subjects: AuditSubjectRecord[] = subjectsResult.rows.map((row) => ({
    id: row.id,
    role: row.role,
    profileEnabled: row.profile_enabled,
  }));

  let expectedProfilePromptHash: string | null = null;
  let expectedTemporalPromptContentHash: string | null = null;
  for (const row of promptsResult.rows) {
    if (row.kind === "observation_profile") {
      expectedProfilePromptHash = promptContentHash(row.system_prompt);
    } else if (row.kind === "temporal_summary") {
      expectedTemporalPromptContentHash = promptContentHash(row.system_prompt);
    }
  }

  const profileRowBySubject = new Map<string, AuditProfileRowRecord>();
  for (const row of profileRowsResult.rows) {
    profileRowBySubject.set(row.subject_id, {
      subjectId: row.subject_id,
      fingerprint: row.fingerprint,
      promptVersion: row.prompt_version,
      promptContentHash: row.prompt_content_hash,
      content: row.content,
      sourceCount: row.source_count,
      model: row.model,
      generatedAt: row.generated_at,
    });
  }
  const staleBySubject = new Map(
    staleSourcesResult.rows.map((row) => [row.subject_id, row.stale_count]),
  );
  const inactiveClaimsBySubject = new Map(
    inactiveClaimsResult.rows.map((row) => [row.subject_id, row.inactive_claim_count]),
  );
  const activeCountBySubject = new Map<string, number>();
  for (const obs of activeObservations) {
    activeCountBySubject.set(obs.subjectId, (activeCountBySubject.get(obs.subjectId) ?? 0) + 1);
  }

  const profiles: AuditProfileSnapshot[] = subjects
    .filter((subject) => subject.profileEnabled)
    .map((subject) => ({
      subjectId: subject.id,
      row: profileRowBySubject.get(subject.id) ?? null,
      activeObservationCount: activeCountBySubject.get(subject.id) ?? 0,
      staleSourceCount: staleBySubject.get(subject.id) ?? 0,
      inactiveClaimCount: inactiveClaimsBySubject.get(subject.id) ?? 0,
      expectedPromptContentHash: expectedProfilePromptHash,
    }));

  // Behavior & temporal summaries
  const rawBehavior = behaviorResult.rows[0];
  const behavior: BehaviorTime | null =
    rawBehavior !== undefined &&
    rawBehavior.timezone !== null &&
    isValidTimezone(rawBehavior.timezone)
      ? {
          timezone: rawBehavior.timezone,
          dayStartHour: rawBehavior.day_start_hour,
        }
      : null;

  const promptPeriods = behavior !== null ? getPromptTemporalPeriods(now, behavior) : [];
  const promptPeriodKeys = promptPeriods.map((period) => period.periodKey);

  const temporalResult = await client.query<{
    kind: string;
    period_key: string;
    timezone: string;
    start_at: Date;
    end_at: Date;
    status: string;
    message_count: number;
    content: string;
    prompt_version: string;
    prompt_content_hash: string;
    error: string | null;
  }>(
    `SELECT kind, period_key, timezone, start_at, end_at, status,
            message_count, content, prompt_version, prompt_content_hash, error
     FROM memory_temporal_summary
     WHERE created_at >= $1 OR period_key = ANY($2::text[])
     ORDER BY start_at DESC`,
    [options.since, promptPeriodKeys],
  );

  const temporalSummaries: AuditTemporalSummaryRecord[] = temporalResult.rows.map((row) => ({
    kind: row.kind,
    periodKey: row.period_key,
    timezone: row.timezone,
    startAt: row.start_at,
    endAt: row.end_at,
    status: row.status,
    messageCount: row.message_count,
    content: row.content,
    promptVersion: row.prompt_version,
    promptContentHash: row.prompt_content_hash,
    error: row.error,
  }));

  const periodMessageCounts = new Map<string, number>();
  for (const period of promptPeriods) {
    if (now.getTime() < period.endAt.getTime()) continue;
    const msgCountResult = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM conversation_message
       WHERE created_at >= $1 AND created_at < $2
         AND role IN ('user', 'assistant')
         AND NOT (turn_id IS NULL AND content = $3)`,
      [period.startAt, period.endAt, IMAGE_MESSAGE_MARKER],
    );
    periodMessageCounts.set(
      `${period.kind}:${period.periodKey}`,
      msgCountResult.rows[0]?.n ?? 0,
    );
  }

  // Vector embeddings & semantic shadow
  const vectorTableAvailable = vectorRegclassResult.rows[0]?.exists === true;
  let vectorSimilarityPairs: AuditVectorSimilarityPair[] = [];
  let embeddings: AuditEmbeddingStats | null = null;
  let shadowAttempts: AuditShadowAttemptStats | null = null;

  if (vectorTableAvailable) {
    const similarityFloor = Math.min(
      options.duplicateSimilarityMin,
      BORDERLINE_SIMILARITY_FLOOR,
    );
    const obsCovResult = await client.query<{ total: number; embedded: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE e.embedding IS NOT NULL)::int AS embedded
       FROM memory_canonical_observation o
       LEFT JOIN memory_semantic_embedding e
         ON e.canonical_observation_id = o.canonical_observation_id
       WHERE o.status = 'active'`,
    );
    const factCovResult = await client.query<{ total: number; embedded: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE e.embedding IS NOT NULL)::int AS embedded
       FROM memory_fact f
       LEFT JOIN memory_semantic_embedding e ON e.fact_id = f.id
       WHERE f.created_at >= $1`,
      [options.since],
    );
    const embErrorsResult = await client.query<{ last_error_category: string; n: number }>(
      `SELECT last_error_category, count(*)::int AS n
       FROM memory_semantic_embedding
       WHERE last_error_category IS NOT NULL
       GROUP BY last_error_category`,
    );
    const shadowResult = await client.query<{
      outcome: string;
      error_category: string | null;
      n: number;
    }>(
      `SELECT outcome, error_category, count(*)::int AS n
       FROM memory_semantic_shadow_attempt
       WHERE started_at >= $1
       GROUP BY outcome, error_category`,
      [options.since],
    );
    const vectorPairsResult = await client.query<{
      id_a: string;
      id_b: string;
      subject_id: string;
      similarity: number;
    }>(
      `SELECT o1.canonical_observation_id AS id_a,
              o2.canonical_observation_id AS id_b,
              o1.subject_id,
              (1 - (e1.embedding <=> e2.embedding))::real AS similarity
       FROM memory_canonical_observation o1
       JOIN memory_semantic_embedding e1
         ON e1.canonical_observation_id = o1.canonical_observation_id
       JOIN memory_canonical_observation o2
         ON o2.subject_id = o1.subject_id
        AND o2.status = 'active'
        AND o1.canonical_observation_id < o2.canonical_observation_id
       JOIN memory_semantic_embedding e2
         ON e2.canonical_observation_id = o2.canonical_observation_id
       WHERE o1.status = 'active'
         AND e1.embedding IS NOT NULL
         AND e2.embedding IS NOT NULL
         AND (1 - (e1.embedding <=> e2.embedding)) >= $1
       ORDER BY similarity DESC
       LIMIT 300`,
      [similarityFloor],
    );

    const coreTableResult = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public.memory_core_memory') IS NOT NULL AS exists`,
    );
    let coreMemoriesTotal: number | undefined;
    let coreMemoriesEmbedded: number | undefined;
    if (coreTableResult.rows[0]?.exists === true) {
      const coreCovResult = await client.query<{ total: number; embedded: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (
                  WHERE embedding IS NOT NULL
                    AND embedding_content_hash IS NOT NULL
                    AND embedding_input_version = $1
                    AND embedding_model = $2
                    AND embedding_model_revision = $3
                    AND embedding_code_revision = $4
                )::int AS embedded
         FROM memory_core_memory
         WHERE enabled = true`,
        [
          EMBEDDING_INPUT_VERSION,
          EMBEDDING_MODEL,
          EMBEDDING_MODEL_REVISION,
          EMBEDDING_CODE_REVISION,
        ],
      );
      coreMemoriesTotal = coreCovResult.rows[0]?.total ?? 0;
      coreMemoriesEmbedded = coreCovResult.rows[0]?.embedded ?? 0;
    }

    const errorCategories: Record<string, number> = {};
    let errorRows = 0;
    for (const row of embErrorsResult.rows) {
      errorCategories[row.last_error_category] = row.n;
      errorRows += row.n;
    }

    embeddings = {
      activeObservationsTotal: obsCovResult.rows[0]?.total ?? 0,
      activeObservationsEmbedded: obsCovResult.rows[0]?.embedded ?? 0,
      factsInWindowTotal: factCovResult.rows[0]?.total ?? 0,
      factsInWindowEmbedded: factCovResult.rows[0]?.embedded ?? 0,
      ...(coreMemoriesTotal !== undefined ? { coreMemoriesTotal } : {}),
      ...(coreMemoriesEmbedded !== undefined ? { coreMemoriesEmbedded } : {}),
      errorRows,
      errorCategories,
    };

    let shadowOk = 0;
    let shadowFailed = 0;
    let shadowSkipped = 0;
    const shadowErrorCategories: Record<string, number> = {};
    for (const row of shadowResult.rows) {
      if (row.outcome === "ok") shadowOk += row.n;
      else if (row.outcome === "failed") shadowFailed += row.n;
      else if (row.outcome === "skipped") shadowSkipped += row.n;
      if (row.error_category !== null) {
        shadowErrorCategories[row.error_category] =
          (shadowErrorCategories[row.error_category] ?? 0) + row.n;
      }
    }
    shadowAttempts = {
      ok: shadowOk,
      failed: shadowFailed,
      skipped: shadowSkipped,
      errorCategories: shadowErrorCategories,
    };

    vectorSimilarityPairs = vectorPairsResult.rows.map((row) => ({
      idA: row.id_a,
      idB: row.id_b,
      subjectId: row.subject_id,
      similarity: Number(row.similarity),
    }));
  }

  // Recent facts + source messages for flagged export
  let recentFactsWithSources: AuditFactWithSources[] = [];
  const shouldExport = options.exportFlagged || options.sampleTurns > 0;
  if (shouldExport && options.factsLimit > 0) {
    const recentFactsResult = await client.query<{
      id: string;
      fact_key: string;
      subject_id: string;
      kind: string;
      claim: string;
      condition: string | null;
      consequence: string | null;
      explicitness: string;
      evidence_basis: string;
      source_type: string;
      observed_at: Date;
      turn_id: string | null;
    }>(
      `SELECT id, fact_key, subject_id, kind, claim, condition, consequence,
              explicitness, evidence_basis, source_type, observed_at, turn_id
       FROM memory_fact
       WHERE created_at >= $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [options.since, options.factsLimit],
    );
    const factIds = recentFactsResult.rows.map((row) => row.id);
    const sourcesByFactId = new Map<
      string,
      Array<{ seq: number; role: string; content: string }>
    >();
    if (factIds.length > 0) {
      const sourceMsgsResult = await client.query<{
        fact_id: string;
        seq: string | number;
        role: string;
        content: string;
      }>(
        `SELECT fs.fact_id, m.seq, m.role, m.content
         FROM memory_fact_source_message fs
         JOIN conversation_message m ON m.id = fs.message_id
         WHERE fs.fact_id = ANY($1::uuid[])
         ORDER BY fs.fact_id, fs.position`,
        [factIds],
      );
      for (const row of sourceMsgsResult.rows) {
        const list = sourcesByFactId.get(row.fact_id) ?? [];
        list.push({
          seq: Number(row.seq),
          role: row.role,
          content: row.content,
        });
        sourcesByFactId.set(row.fact_id, list);
      }
    }
    recentFactsWithSources = recentFactsResult.rows.map((row) => ({
      factKey: row.fact_key,
      subjectId: row.subject_id,
      kind: row.kind,
      claim: row.claim,
      condition: row.condition,
      consequence: row.consequence,
      explicitness: row.explicitness,
      evidenceBasis: row.evidence_basis,
      sourceType: row.source_type,
      observedAt: row.observed_at.toISOString(),
      turnId: row.turn_id,
      sourceMessages: sourcesByFactId.get(row.id) ?? [],
    }));
  }

  return {
    ingestState,
    turnsBehindWatermark,
    operations,
    recentFailures,
    factsInWindow: factCountsResult.rows[0]?.total ?? 0,
    factsMissingSourceMessages: factCountsResult.rows[0]?.missing_sources ?? 0,
    canonicalStatusCounts,
    activeObservations,
    evidenceFactsByKey,
    vectorSimilarityPairs,
    vectorTableAvailable,
    subjects,
    profiles,
    behavior,
    expectedTemporalPromptContentHash,
    temporalSummaries,
    periodMessageCounts,
    embeddings,
    shadowAttempts,
    recentFactsWithSources,
  };
}

async function loadImageInputs(
  client: PostgresPoolClient,
  since: Date,
): Promise<{
  readonly jobs: AuditImageJobRecord[];
  readonly offlineEvents: AuditImageOfflineEventRecord[];
}> {
  const jobsResult = await client.query<{
    id: string;
    turn_id: string | null;
    offline_event_id: string | null;
    status: string;
    attempts: number;
    pattern_id: string | null;
    error_category: string | null;
    skip_reason: string | null;
    created_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
  }>(
    `SELECT id, turn_id, offline_event_id, status, attempts, pattern_id,
            error_category, skip_reason, created_at, started_at, finished_at
     FROM image_job
     WHERE created_at >= $1 OR status IN ('pending', 'running')
     ORDER BY created_at ASC, id ASC`,
    [since],
  );
  const eventsResult = await client.query<{
    id: string;
    started_at: Date;
    return_at: Date;
    publish_by: Date;
    completed_at: Date | null;
    closed_at: Date | null;
    photo_access: number;
    message_id: string | null;
  }>(
    `SELECT id, started_at, return_at, publish_by, completed_at, closed_at,
            photo_access, message_id
     FROM image_offline_event
     WHERE closed_at IS NULL OR started_at >= $1
     ORDER BY started_at DESC`,
    [since],
  );

  return {
    jobs: jobsResult.rows.map((row) => ({
      id: row.id,
      turnId: row.turn_id,
      offlineEventId: row.offline_event_id,
      status: row.status,
      attempts: row.attempts,
      patternId: row.pattern_id,
      errorCategory: row.error_category,
      skipReason: row.skip_reason,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    })),
    offlineEvents: eventsResult.rows.map((row) => ({
      id: row.id,
      startedAt: row.started_at,
      returnAt: row.return_at,
      publishBy: row.publish_by,
      completedAt: row.completed_at,
      closedAt: row.closed_at,
      photoAccess: Number(row.photo_access),
      messageId: row.message_id,
    })),
  };
}

async function loadRelationshipInput(
  client: PostgresPoolClient,
): Promise<AuditRelationshipInput | null> {
  const settingsResult = await client.query<{
    relationship_type: string;
    timezone: string | null;
    day_start_hour: number;
    tier_movement_enabled: boolean;
    tier_up_min_days: number | null;
    tier_up_min_active_streak: number | null;
    tier_down_missed_streak: number | null;
    answer_extraction_prompt: string;
    clarification_guidance: string;
  }>(
    `SELECT r.relationship_type, t.timezone AS timezone, r.day_start_hour,
            r.tier_movement_enabled, r.tier_up_min_days,
            r.tier_up_min_active_streak, r.tier_down_missed_streak,
            r.answer_extraction_prompt, r.clarification_guidance
     FROM relationship_settings r
     JOIN companion_time_settings t ON t.id = true
     WHERE r.id = true`,
  );
  const settings = settingsResult.rows[0];
  if (settings === undefined) return null;
  if (settings.timezone === null || !isValidTimezone(settings.timezone)) return null;
  if (
    settings.relationship_type.trim().length === 0 ||
    settings.answer_extraction_prompt.trim().length === 0 ||
    settings.clarification_guidance.trim().length === 0
  ) {
    return null;
  }
  if (!Number.isInteger(settings.day_start_hour) || settings.day_start_hour < 0 || settings.day_start_hour > 23) {
    return null;
  }
  if (
    settings.tier_movement_enabled &&
    (settings.tier_up_min_days === null ||
      settings.tier_up_min_active_streak === null ||
      settings.tier_down_missed_streak === null)
  ) {
    return null;
  }

  const tierResult = await client.query<{
    id: string;
    tier_key: string;
    position: number;
    minimum_familiarity: string | number;
    label: string;
    prompt: string;
    behavioral_guidance: string;
  }>(
    `SELECT id, tier_key, position, minimum_familiarity, label, prompt, behavioral_guidance
     FROM relationship_tier
     ORDER BY position`,
  );
  const questionResult = await client.query<{
    id: string;
    question_key: string;
    type_key: string;
    interpretation_guidance: string;
    type_weight?: string | number;
    tier_id: string;
    tier_position: number;
    question_text: string;
    position: number;
  }>(
    `SELECT q.id, q.question_key, q.type_key, qt.interpretation_guidance,
            qt.weight AS type_weight,
            q.tier_id, t.position AS tier_position, q.question_text, q.position
     FROM relationship_question q
     JOIN relationship_question_type qt ON qt.type_key = q.type_key
     JOIN relationship_tier t ON t.id = q.tier_id
     WHERE q.enabled = true
     ORDER BY t.position, q.position, q.question_key`,
  );
  const firstMessageResult = await client.query<{ effective_at: Date }>(
    `SELECT effective_at FROM conversation_message ORDER BY seq LIMIT 1`,
  );
  const activityDaysResult = await client.query<{ activity_day: string }>(
    `SELECT DISTINCT
       to_char(
         ((effective_at AT TIME ZONE $1::text) -
           make_interval(hours => $2::integer))::date,
         'YYYY-MM-DD'
       ) AS activity_day
     FROM conversation_message
     WHERE role = 'user'
     ORDER BY activity_day`,
    [settings.timezone, settings.day_start_hour],
  );
  const answersResult = await client.query<{
    question_id: string;
    question_key: string;
    question_text: string;
    participant: string;
    current_answer: string;
    clarification_needed: boolean;
    asked?: boolean;
    authored?: boolean;
    updated_at: Date;
  }>(
    `SELECT a.question_id, q.question_key, q.question_text, a.participant,
            a.current_answer, a.clarification_needed, a.asked, a.authored, a.updated_at
     FROM relationship_answer a
     JOIN relationship_question q ON q.id = a.question_id
     WHERE q.enabled = true
     ORDER BY q.position, q.question_key, a.participant`,
  );

  const tiers: RelationshipTier[] = tierResult.rows.map((row) => ({
    id: row.id,
    key: row.tier_key,
    position: Number(row.position),
    minimumFamiliarity: Number(row.minimum_familiarity),
    label: row.label,
    prompt: row.prompt,
    behavioralGuidance: row.behavioral_guidance,
  }));
  const questions: RelationshipQuestion[] = questionResult.rows.map((row) => ({
    id: row.id,
    key: row.question_key,
    typeKey: row.type_key,
    typeGuidance: row.interpretation_guidance,
    typeWeight:
      row.type_weight !== undefined && Number.isFinite(Number(row.type_weight))
        ? Number(row.type_weight)
        : 1,
    tierId: row.tier_id,
    tierPosition: Number(row.tier_position),
    text: row.question_text,
    position: Number(row.position),
  }));

  if (tiers.length === 0 || questions.length === 0 || tiers[0]!.minimumFamiliarity !== 0) {
    return null;
  }
  for (let i = 1; i < tiers.length; i += 1) {
    if (
      tiers[i]!.position <= tiers[i - 1]!.position ||
      tiers[i]!.minimumFamiliarity <= tiers[i - 1]!.minimumFamiliarity
    ) {
      return null;
    }
  }

  const configuration: RelationshipConfiguration = {
    relationshipType: settings.relationship_type,
    behaviorTime: {
      timezone: settings.timezone,
      dayStartHour: Number(settings.day_start_hour),
    },
    tierMovement: {
      enabled: settings.tier_movement_enabled,
      upMinDays: settings.tier_up_min_days,
      upMinActiveStreak: settings.tier_up_min_active_streak,
      downMissedStreak: settings.tier_down_missed_streak,
    },
    answerExtractionPrompt: settings.answer_extraction_prompt,
    clarificationGuidance: settings.clarification_guidance,
    tiers,
    questions,
  };

  const answers: RelationshipAnswer[] = answersResult.rows.map((row) => ({
    questionId: row.question_id,
    questionKey: row.question_key,
    questionText: row.question_text,
    participant: row.participant as RelationshipParticipant,
    answer: row.current_answer,
    clarificationNeeded: row.clarification_needed,
    ...(row.asked !== undefined ? { asked: row.asked } : {}),
    ...(row.authored !== undefined ? { authored: row.authored } : {}),
    updatedAt: row.updated_at,
  }));

  return {
    configuration,
    firstConversationAt: firstMessageResult.rows[0]?.effective_at ?? null,
    userActivityDays: activityDaysResult.rows.map((row) => row.activity_day),
    answers,
  };
}

function overallSeverity(findings: readonly AuditFinding[]): AuditSeverity {
  if (findings.some((finding) => finding.severity === "fail")) return "fail";
  if (findings.some((finding) => finding.severity === "warn")) return "warn";
  return "ok";
}

/**
 * Run the full read-only quality and health audit inside one PostgreSQL
 * `REPEATABLE READ READ ONLY` transaction so every section observes one
 * consistent database snapshot.
 */
export async function runAudit(
  pool: PostgresPool,
  options: AuditOptions,
): Promise<AuditReport> {
  const now = options.now ?? new Date();

  const snapshot = await withTransaction(
    pool,
    async (client) => {
      await client.query(`SELECT set_config('statement_timeout', $1, true)`, [
        `${String(AUDIT_STATEMENT_TIMEOUT_MS)}ms`,
      ]);
      const identityResult = await client.query<{ db: string; role: string }>(
        `SELECT current_database() AS db, current_user AS role`,
      );
      const turns = await loadTurns(client, options.turns);
      const memory = await loadMemoryInput(client, options, now);
      const images = await loadImageInputs(client, options.since);
      const relationship = await loadRelationshipInput(client);
      return {
        target: {
          database: identityResult.rows[0]?.db ?? "unknown",
          role: identityResult.rows[0]?.role ?? "unknown",
        },
        turns,
        memory,
        images,
        relationship,
      };
    },
    { readOnly: true, isolationLevel: "repeatable read" },
  );

  const expectProfiles = snapshot.memory.subjects.some(
    (subject) =>
      subject.profileEnabled &&
      snapshot.memory.activeObservations.some((obs) => obs.subjectId === subject.id),
  );

  const chatAnalysis = analyzeChatTurns(snapshot.turns, { expectProfiles });
  const memoryAnalysis = analyzeMemoryHealth(snapshot.memory, {
    duplicateSimilarityMin: options.duplicateSimilarityMin,
    now,
  });
  const imageAnalysis = analyzeImageJobs(
    snapshot.images.jobs,
    snapshot.images.offlineEvents,
    snapshot.turns.length,
    now,
  );
  const relationshipSection = analyzeRelationship(snapshot.relationship, {
    now,
    questionsLimit: options.questionsLimit,
  });

  const findings: AuditFinding[] = [
    ...chatAnalysis.findings,
    ...memoryAnalysis.findings,
    ...imageAnalysis.findings,
  ].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "fail" ? -1 : 1;
    return a.section.localeCompare(b.section) || a.code.localeCompare(b.code);
  });

  const includeBundle = options.exportFlagged || options.sampleTurns > 0;
  const flaggedBundle = includeBundle
    ? buildFlaggedBundle({
        turns: snapshot.turns,
        flaggedTurnIds: chatAnalysis.flaggedTurnIds,
        recallItemsByTurnId: chatAnalysis.recallItemsByTurnId,
        sampleTurns: options.sampleTurns,
        memory: snapshot.memory,
        memoryAnalysis,
      })
    : undefined;

  return {
    generatedAt: now.toISOString(),
    target: snapshot.target,
    window: {
      since: options.since.toISOString(),
      turnsRequested: options.turns,
      turnsAnalyzed: snapshot.turns.length,
      duplicateSimilarityMin: options.duplicateSimilarityMin,
    },
    overallStatus: overallSeverity(findings),
    findings,
    chat: chatAnalysis.section,
    memory: memoryAnalysis.section,
    images: imageAnalysis.section,
    relationship: relationshipSection,
    ...(flaggedBundle !== undefined ? { flaggedBundle } : {}),
  };
}
