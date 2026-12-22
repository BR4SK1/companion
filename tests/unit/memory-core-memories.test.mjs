// Deterministic unit tests for stage-gated authored core memories:
// SQL tier-position gating (fail-closed at tier 0 when omitted), strict
// relevance gating (no forced lore on unrelated turns), hybrid semantic +
// lexical ranking, embedding reconciliation, and timeless prompt rendering.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  recallCoreMemories,
  reconcileCoreMemoryEmbeddings,
} from "../../apps/worker/src/memory/core-memories.ts";
import {
  EMBEDDING_DIMENSIONS,
  embeddingContentHash,
  renderEmbeddingInput,
} from "../../apps/worker/src/memory/embeddings.ts";
import { buildCanonicalMemoryContextForPrompt } from "../../apps/worker/src/memory/chat-context.ts";

describe("authored core memory recall", () => {
  it("passes fail-closed maxTierPosition=0 when omitted and respects explicit tier position", async () => {
    const seenParams = [];
    const pool = {
      async query(sql, params) {
        seenParams.push({ sql: String(sql), params });
        return { rows: [] };
      },
    };

    await recallCoreMemories(pool, { query: "rainy evening memories" });
    assert.equal(seenParams.length, 1);
    assert.match(seenParams[0].sql, /c\.min_tier_position <= \$2/);
    assert.equal(seenParams[0].params[1], 0);

    seenParams.length = 0;
    await recallCoreMemories(pool, { query: "rainy evening memories", maxTierPosition: 4 });
    assert.equal(seenParams[0].params[1], 4);
  });

  it("retrieves semantically strong core memories via shared queryVector and filters weak noise", async () => {
    const strongClaim = "I grew up watching rainy thunderstorms with hot chocolate.";
    const weakClaim = "I once organized a desk drawer.";
    const strongHash = embeddingContentHash(renderEmbeddingInput({ claim: strongClaim }));
    const weakHash = embeddingContentHash(renderEmbeddingInput({ claim: weakClaim }));

    const pool = {
      async query(sql) {
        const text = String(sql);
        if (text.includes("c.embedding IS NOT NULL")) {
          return {
            rows: [
              {
                id: "core-rain",
                subject_id: "assistant",
                subject_role: "assistant",
                claim: strongClaim,
                topics: ["childhood", "rain"],
                min_tier_position: 0,
                text_score: null,
                similarity: 0.78,
                embedding_content_hash: strongHash,
              },
              {
                id: "core-weak",
                subject_id: "assistant",
                subject_role: "assistant",
                claim: weakClaim,
                topics: ["desk"],
                min_tier_position: 0,
                text_score: null,
                similarity: 0.54,
                embedding_content_hash: weakHash,
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const unitVec = [1, ...Array(EMBEDDING_DIMENSIONS - 1).fill(0)];
    const results = await recallCoreMemories(pool, {
      query: "do you like thunderstorms?",
      maxTierPosition: 2,
      queryVector: unitVec,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, "core-rain");
    assert.equal(results[0].semanticSimilarity, 0.78);
  });

  it("reconciles missing core-memory embeddings and writes versioned hashes", async () => {
    const updates = [];
    const pool = {
      async query(sql, params) {
        const text = String(sql);
        if (text.includes("SELECT id, claim")) {
          return {
            rows: [
              { id: "core-1", claim: "I kept a tiny notebook of ideas." },
            ],
          };
        }
        if (text.includes("UPDATE memory_core_memory")) {
          updates.push(params);
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const client = {
      busy: false,
      async embed(texts, inputType) {
        assert.equal(inputType, "document");
        assert.equal(texts.length, 1);
        return [[1, ...Array(EMBEDDING_DIMENSIONS - 1).fill(0)]];
      },
    };
    const res = await reconcileCoreMemoryEmbeddings({ pool, client });
    assert.deepEqual(res, { selected: 1, stored: 1, failed: 0 });
    assert.equal(updates.length, 1);
    assert.equal(updates[0][0], "core-1");
    assert.equal(
      updates[0][2],
      embeddingContentHash(renderEmbeddingInput({ claim: "I kept a tiny notebook of ideas." })),
    );
  });

  it("re-embeds core memories whose claim changed and drains multiple batches", async () => {
    const freshClaim = "I have always preferred quiet bookstores.";
    const freshHash = embeddingContentHash(renderEmbeddingInput({ claim: freshClaim }));
    const editedClaim = "I started playing guitar when I was fourteen.";
    const updates = [];
    const embedCalls = [];

    const pool = {
      async query(sql, params) {
        const text = String(sql);
        if (text.includes("SELECT id, claim")) {
          return {
            rows: [
              {
                id: "core-fresh",
                claim: freshClaim,
                missing_embedding: false,
                embedding_content_hash: freshHash,
                version_mismatch: false,
              },
              {
                id: "core-edited",
                claim: editedClaim,
                missing_embedding: false,
                embedding_content_hash: "stale-old-hash",
                version_mismatch: false,
              },
              {
                id: "core-missing-1",
                claim: "I grew up near a small cedar lake.",
                missing_embedding: true,
                embedding_content_hash: null,
                version_mismatch: false,
              },
              {
                id: "core-missing-2",
                claim: "I make strong coffee before sunrise.",
                missing_embedding: true,
                embedding_content_hash: null,
                version_mismatch: false,
              },
            ],
          };
        }
        if (text.includes("UPDATE memory_core_memory")) {
          updates.push(params);
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const client = {
      busy: false,
      async embed(texts, inputType) {
        assert.equal(inputType, "document");
        embedCalls.push(texts.length);
        return texts.map(() => [1, ...Array(EMBEDDING_DIMENSIONS - 1).fill(0)]);
      },
    };

    const res = await reconcileCoreMemoryEmbeddings({
      pool,
      client,
      batchSize: 2,
      maxBatches: 4,
    });
    assert.deepEqual(res, { selected: 3, stored: 3, failed: 0 });
    assert.deepEqual(embedCalls, [2, 1]);
    assert.deepEqual(
      updates.map((u) => u[0]),
      ["core-edited", "core-missing-1", "core-missing-2"],
    );
  });

  it("renders timeless core memories without relative age tags even when no learned items matched", () => {
    const rendered = buildCanonicalMemoryContextForPrompt({
      items: [],
      coreMemories: [
        {
          id: "core-rain",
          subject: "sam",
          subjectRole: "assistant",
          claim: "I developed a love of rainy evenings with hot chocolate.",
          topics: ["rain"],
          minTierPosition: 0,
          score: 0.75,
        },
      ],
      subjectLabels: { user: "Alex", assistant: "Sam" },
    });
    assert.ok(rendered !== undefined);
    assert.match(rendered, /Your background memories \(timeless personal history/);
    assert.ok(rendered.includes("- I developed a love of rainy evenings with hot chocolate."));
    assert.ok(!rendered.includes("ago]"), "core memories must not carry fake relative ages");
  });
});
