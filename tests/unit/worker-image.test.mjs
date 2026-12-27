import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  loadImageConfig,
  ImageConfigError,
  DEFAULT_IMAGE_PATTERN_IDS,
} from "../../apps/worker/src/image/config.ts";
import { isPhotoWorthy } from "../../apps/worker/src/image/gate.ts";
import { isFullyDressed, photoAccessForTier } from "../../apps/worker/src/image/photo-access.ts";
import { createOfflinePhotoRuntime } from "../../apps/worker/src/image/offline-runtime.ts";
import { parseImageDimensions } from "../../apps/worker/src/image/webp.ts";
import {
  createImageServiceClients,
  ImageClientError,
} from "../../apps/worker/src/image/client.ts";
import {
  fallbackSceneDescription,
  renderRecentImagesContext,
} from "../../apps/worker/src/image/context.ts";
import { startImageRuntime } from "../../apps/worker/src/image/runtime.ts";
import { imageMigrations } from "../../apps/worker/src/image/migrations.ts";
import { runEngineOnce } from "../../apps/worker/src/work/engine.ts";

function webpVp8x(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

describe("image configuration", () => {
  it("is disabled when no module settings are supplied", () => {
    const config = loadImageConfig({});
    assert.equal(config.enabled, false);
  });

  it("fails startup on a partial configuration naming the missing variables", () => {
    assert.throws(
      () => loadImageConfig({ WORKER_IMAGE_SERVICE_URL: "http://image:3015" }),
      (error) =>
        error instanceof ImageConfigError &&
        /WORKER_IMPLEMENTATION_SERVICE_URL/.test(error.message) &&
        /WORKER_IMAGE_USER_ID/.test(error.message),
    );
  });

  it("parses a full configuration with defaults and overrides", () => {
    const config = loadImageConfig({
      WORKER_IMPLEMENTATION_SERVICE_URL: "http://implementation:3014/",
      WORKER_IMAGE_SERVICE_URL: "http://image:3015",
      WORKER_IMAGE_USER_ID: "owner-scope",
    });
    assert.equal(config.enabled, true);
    assert.equal(config.implementationUrl, "http://implementation:3014");
    assert.deepEqual(config.patternIds, DEFAULT_IMAGE_PATTERN_IDS);
    assert.equal(config.timeoutMs, 180_000);

    const overridden = loadImageConfig({
      WORKER_IMPLEMENTATION_SERVICE_URL: "http://implementation:3014",
      WORKER_IMAGE_SERVICE_URL: "http://image:3015",
      WORKER_IMAGE_USER_ID: "owner-scope",
      WORKER_IMAGE_PATTERN_IDS: "a, b",
    });
    assert.deepEqual(overridden.patternIds, ["a", "b"]);
  });
});

describe("image familiarity and return", () => {
  it("maps base tiers by configured key, defaults to no photos, and requires a higher sequence tier", () => {
    const tiers = ["new", "acquaintance", "comfortable", "relationship"].map((key, position) => ({ key, position }));
    const access = (tier, outfit = "acquaintance", teasing = "comfortable", sequence = "relationship") =>
      photoAccessForTier(tiers[tier], tiers, outfit, teasing, sequence);
    assert.equal(access(0), 0);
    assert.equal(access(1), 1);
    assert.equal(access(2), 2);
    assert.equal(access(3), 3);
    assert.equal(access(3, null), 0);
    assert.equal(access(3, "acquaintance", "comfortable", null), 2);
    assert.equal(access(3, "new"), 0);
    assert.equal(access(3, "comfortable", "acquaintance"), 1);
  });

  it("allows fully dressed outfit snapshots with both visible layers", () => {
    const top = { slot: "top", state: "on" };
    const bottom = { slot: "bottom", state: "on" };
    assert.equal(isFullyDressed({ occasion: "daytime", items: [top, bottom] }), true);
    assert.equal(isFullyDressed({ occasion: "daytime", items: [top] }), false);
    assert.equal(isFullyDressed({ occasion: "daytime", items: [{ ...top, state: "open" }, bottom] }), false);
    assert.equal(isFullyDressed({ occasion: "swimsuit", items: [top, bottom] }), false);
  });

  it("attempts ready-album delivery directly when the routine reports return", async () => {
    const calls = [];
    const id = "morning-change:2026-11-25";
    const runtime = createOfflinePhotoRuntime({
      store: {
        markReturned: async (event) => calls.push(event.id),
        expireAlbums: async () => {},
        nextAlbum: async () => id,
      },
      publishAlbum: async (eventId) => calls.push(eventId),
    });
    assert.equal(await runtime.observeTick({ offlinePhotoEvent: {
      id,
      startedAt: "2026-11-25T15:00:00.000Z",
      returnAt: "2026-11-25T15:05:00.000Z",
      completedAt: "2026-11-25T15:05:00.000Z",
      publishBy: "2026-11-25T15:10:00.000Z",
      shots: [],
    }}), true);
    assert.deepEqual(calls, [id, id]);
  });

  it("flushes due offline albums via publishAlbumBeforeTurn ahead of queued return turns", async () => {
    const events = [];
    const id = "morning-change:2026-12-27";
    const runtime = createOfflinePhotoRuntime({
      store: {
        expireAlbums: async () => { events.push("expire"); },
        nextDueAlbumForReturn: async () => id,
      },
      publishAlbum: async () => {
        events.push("passive-publish");
        return false;
      },
      publishAlbumBeforeTurn: async (eventId) => {
        events.push(`before-turn:${eventId}`);
        return true;
      },
    });
    assert.equal(await runtime.flushDueBeforeTurn(), true);
    assert.deepEqual(events, ["expire", `before-turn:${id}`]);
  });

  it("runs beforeClaimTurn ahead of claimNextTurn and forwards availabilityHoldStarted to onTurnPublished", async () => {
    const order = [];
    let publishedOutcome = null;
    const result = await runEngineOnce({
      leaseSeconds: 30,
      pollSeconds: 1,
      beforeClaimTurn: async () => {
        order.push("beforeClaimTurn");
      },
      store: {
        claimNextTurn: async () => {
          order.push("claimNextTurn");
          return {
            kind: "claimed",
            work: {
              turn: { id: "turn-brb", attempt: 1, createdAt: "2026-12-27T16:17:38.000Z" },
              messages: [{ id: "m-1", role: "user", content: "sure go change" }],
            },
          };
        },
        renewLease: async () => true,
        publishReply: async () => {
          order.push("publishReply");
          return "published";
        },
      },
      processTurn: async () => ({
        reply: "ok brb!",
        selectedPatternId: "cozy_roleplay",
        availabilityHoldStarted: true,
      }),
      onTurnPublished: (_turnId, outcome) => {
        order.push("onTurnPublished");
        publishedOutcome = outcome;
      },
    });
    assert.equal(result, "worked");
    assert.deepEqual(order, [
      "beforeClaimTurn",
      "claimNextTurn",
      "publishReply",
      "onTurnPublished",
    ]);
    assert.equal(publishedOutcome?.availabilityHoldStarted, true);
  });
});

describe("photo-worthiness gate", () => {
  const patterns = ["cozy_roleplay"];
  it("accepts a configured pattern", () => {
    assert.equal(
      isPhotoWorthy({ patternId: "cozy_roleplay", userText: "hi", patternIds: patterns }),
      true,
    );
  });
  it("accepts an explicit picture request", () => {
    assert.equal(
      isPhotoWorthy({ patternId: "everyday", userText: "send me a selfie?", patternIds: patterns }),
      true,
    );
  });
  it("accepts an active reconciled scene", () => {
    assert.equal(
      isPhotoWorthy({ patternId: "everyday", userText: "hi", patternIds: patterns, roleplayInScene: true }),
      true,
    );
  });
  it("rejects ordinary chat", () => {
    assert.equal(
      isPhotoWorthy({ patternId: "everyday", userText: "what is the weather?", patternIds: patterns, roleplayInScene: false }),
      false,
    );
    assert.equal(
      isPhotoWorthy({ patternId: null, userText: "tell me a story", patternIds: patterns }),
      false,
    );
  });
});

describe("image dimension parsing", () => {
  it("reads WebP VP8X dimensions", () => {
    assert.deepEqual(parseImageDimensions("image/webp", webpVp8x(768, 1344)), {
      width: 768,
      height: 1344,
    });
  });
  it("reads PNG dimensions", () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(100, 16);
    png.writeUInt32BE(50, 20);
    assert.deepEqual(parseImageDimensions("image/png", png), { width: 100, height: 50 });
  });
  it("rejects bytes that do not match their mime type", () => {
    assert.equal(parseImageDimensions("image/webp", Buffer.from("not an image")), null);
    assert.equal(parseImageDimensions("image/gif", webpVp8x(10, 10)), null);
  });
});

describe("image service clients", () => {
  function clients(fetchImpl) {
    return createImageServiceClients({
      implementationUrl: "http://implementation:3014",
      imageServiceUrl: "http://image:3015",
      userId: "owner-scope",
      timeoutMs: 1_000,
      fetchImpl,
    });
  }

  it("parses a reconcile snapshot bundle", async () => {
    const seen = [];
    const snapshot = await clients(async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          turnId: "turn-1",
          snapshot: {
            schedule: { date: "2026-11-17", block: "daytime", location: "living room", surface: "couch", activity: "relaxing", balconyDay: false },
            clothing: { occasion: "daytime", items: [{ itemId: "i1", slot: "top", tags: "grey hoodie", state: "on" }], plannedOccasion: "daytime" },
            roleplay: { inScene: true, chapter: "teasing", activity: "kissing", posture: "kneeling" },
          },
          sections: { schedule: "included", clothing: "included", roleplay: "included" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }).reconcile({
      turnId: "turn-1",
      userText: "come here",
      companionResponse: "leaning in",
      localDateTime: "2026-11-17T12:00:00-05:00",
      familiarityTier: "comfortable",
    });
    assert.equal(seen[0].url, "http://implementation:3014/v1/reconcile");
    assert.equal(seen[0].body.userId, "owner-scope");
    assert.equal(seen[0].body.companionResponse, "leaning in");
    assert.equal(seen[0].body.familiarityTier, "comfortable");
    assert.equal(snapshot.schedule.location, "living room");
    assert.equal(snapshot.clothing.items[0].tags, "grey hoodie");
    assert.equal(snapshot.roleplay.inScene, true);
    assert.equal(snapshot.roleplay.posture, "kneeling");
  });

  it("forwards reconciled roleplay.posture to image-service render requests", async () => {
    const webp = webpVp8x(768, 1344);
    let renderBody;
    await clients(async (url, init) => {
      if (url.endsWith("/v1/render")) {
        renderBody = JSON.parse(init.body);
        return Response.json({
          success: true,
          promptId: "rp-posture-1",
          plan: { poseCategory: "kneeling" },
          images: [{ filename: "rp.webp", mimeType: "image/webp", dataBase64: webp.toString("base64") }],
        });
      }
      throw new Error(`unexpected url ${url}`);
    }).render({
      turnId: "turn-rp",
      userText: "stay right there",
      companionResponse: "*smiles softly*",
      localDateTime: "2026-11-17T21:00:00-05:00",
      snapshot: {
        schedule: { date: "2026-11-17", block: "evening", location: "bedroom", surface: "bed", activity: "relaxing", balconyDay: false },
        clothing: null,
        roleplay: { inScene: true, chapter: "escalation", activity: "straddling", posture: "kneeling" },
      },
      priorPose: { poseCategory: "kneeling" },
    });
    assert.equal(renderBody.roleplay.posture, "kneeling");
  });

  it("parses a render with a real WebP and plan summary", async () => {
    const webp = webpVp8x(768, 1344);
    const result = await clients(async (url, init) => {
      assert.equal(url, "http://image:3015/v1/render");
      const body = JSON.parse(init.body);
      assert.equal(body.schedule.location, "bedroom");
      return new Response(
        JSON.stringify({
          success: true,
          promptId: "prompt-1",
          durationMs: 42,
          sceneDescription:
            "You were sitting on the bed in a grey hoodie, smiling at the camera.",
          plan: { location: "bedroom", timePeriod: "evening", poseCategory: "sitting", poseVariantId: "couch-1", expressionKey: "smile", handGesture: "wave", cameraAngle: "front", intimacy: "casual", clothingSummary: "grey hoodie" },
          images: [{ filename: "a.webp", subfolder: "", mimeType: "image/webp", sizeBytes: webp.byteLength, dataBase64: webp.toString("base64") }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }).render({
      turnId: "turn-1",
      userText: "hi",
      companionResponse: "hello",
      localDateTime: "2026-11-17T12:00:00-05:00",
      snapshot: {
        schedule: { date: "2026-11-17", block: "evening", location: "bedroom", surface: "bed", activity: "relaxing", balconyDay: false },
        clothing: null,
        roleplay: null,
      },
      priorPose: null,
    });
    assert.equal(result.promptId, "prompt-1");
    assert.equal(result.plan.poseVariantId, "couch-1");
    assert.equal(
      result.sceneDescription,
      "You were sitting on the bed in a grey hoodie, smiling at the camera.",
    );
    assert.equal(result.images[0].width, 768);
    assert.equal(result.images[0].height, 1344);
  });

  it("lets the image service choose a bed pose for ordinary bedtime photos", async () => {
    for (const [block, surface] of [["evening", "on bed"], ["late_night", "in bed"]]) {
      const schedule = {
        date: "2026-11-25", block, location: "bedroom", surface, activity: "resting", balconyDay: false,
      };
      const clothing = {
        occasion: "pajamas",
        items: [
          { slot: "top", tags: "pajama shirt", state: "on" },
          { slot: "bottom", tags: "pajama shorts", state: "on" },
        ],
      };
      const webp = webpVp8x(768, 1344);
      let request;
      await clients(async (_url, init) => {
        request = JSON.parse(init.body);
        return Response.json({
          success: true,
          promptId: "bedtime-photo",
          plan: { poseCategory: "lying" },
          images: [{ filename: "bed.webp", mimeType: "image/webp", dataBase64: webp.toString("base64") }],
        });
      }).render({
        turnId: "bedtime-turn",
        userText: "show me a photo",
        companionResponse: "I'm in bed",
        localDateTime: "2026-11-25T22:17:00-05:00",
        snapshot: { schedule, clothing, roleplay: null },
        priorPose: { poseCategory: "standing" },
      });
      assert.deepEqual(request, {
        userId: "owner-scope",
        turnId: "bedtime-turn",
        localDateTime: "2026-11-25T22:17:00-05:00",
        schedule,
        clothing,
        userMessage: "show me a photo",
        companionResponse: "I'm in bed",
        roleplay: null,
        priorPose: { poseCategory: "standing" },
      });
    }
  });

  it("maps failures to fixed categories without upstream text", async () => {
    await assert.rejects(
      clients(async () =>
        new Response(JSON.stringify({ error: "secret detail" }), { status: 503 }),
      ).reconcile({ turnId: "t", userText: "u", companionResponse: "r", localDateTime: "2026-11-17T12:00:00-05:00" }),
      (error) => error instanceof ImageClientError && error.category === "reconcile_http_error" && !/secret/.test(error.message),
    );
    await assert.rejects(
      clients(async () => {
        throw new Error("network secret");
      }).reconcile({ turnId: "t", userText: "u", companionResponse: "r", localDateTime: "2026-11-17T12:00:00-05:00" }),
      (error) => error instanceof ImageClientError && error.category === "reconcile_unavailable",
    );
    await assert.rejects(
      clients(async () =>
        new Response(JSON.stringify({ success: true, images: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      ).render({
        turnId: "t", userText: "u", companionResponse: "r", localDateTime: "2026-11-17T12:00:00-05:00",
        snapshot: { schedule: { date: "d", block: "b", location: "bedroom", surface: "bed", activity: "a", balconyDay: false }, clothing: null, roleplay: null },
        priorPose: null,
      }),
      (error) => error instanceof ImageClientError && error.category === "render_invalid_response",
    );
  });
});

describe("image migrations", () => {
  it("creates typed relational job and asset tables without a JSONB payload", () => {
    assert.equal(imageMigrations.length, 4);
    assert.equal(imageMigrations[0].id, "0032_image_generation");
    assert.match(imageMigrations[0].sql, /CREATE TABLE image_job/);
    assert.match(imageMigrations[0].sql, /CREATE TABLE image_asset/);
    assert.match(imageMigrations[0].sql, /data bytea NOT NULL/);
    assert.doesNotMatch(imageMigrations[0].sql, /jsonb/i);

    assert.equal(imageMigrations[1].id, "0033_image_scene_description");
    assert.match(imageMigrations[1].sql, /ADD COLUMN scene_description text/);
    assert.match(imageMigrations[1].sql, /'image'/);
    assert.doesNotMatch(imageMigrations[1].sql, /jsonb/i);
  });
});

describe("recent image prompt context", () => {
  it("returns null when no photos were sent in the current session", () => {
    assert.equal(
      renderRecentImagesContext({
        images: [],
        now: new Date("2026-11-24T18:00:00.000Z"),
        lastAssistantTurnId: "turn-1",
      }),
      null,
    );
  });

  it("renders session photos chronologically and marks a photo delivered after the last reply", () => {
    const rendered = renderRecentImagesContext({
      images: [
        {
          jobId: "job-1",
          turnId: "turn-1",
          messageId: "msg-img-1",
          publishedAt: "2026-11-24T17:48:00.000Z",
          threadOrder: 10,
          afterLastHistory: false,
          sceneDescription: "You were sitting back on the couch in the living room.",
        },
        {
          jobId: "job-2",
          turnId: "turn-3",
          messageId: "msg-img-2",
          publishedAt: "2026-11-24T17:59:00.000Z",
          threadOrder: 15,
          afterLastHistory: true,
          sceneDescription:
            "You were reclining back on the bed wearing a grey hoodie, looking at the camera with an affectionate smile.",
        },
      ],
      now: new Date("2026-11-24T18:00:00.000Z"),
      lastAssistantTurnId: "turn-3",
    });

    assert.ok(rendered !== null);
    assert.match(rendered, /Authoritative record of photos already sent/);
    assert.match(rendered, /bracketed photo descriptions like \[photo: \.\.\.\]/);
    assert.match(
      rendered,
      /- Earlier photo \(sent 12 minutes ago\): You were sitting back on the couch/,
    );
    assert.match(
      rendered,
      /- Most recent photo \(sent right after your last reply, 1 minute ago\): You were reclining back on the bed/,
    );
  });

  it("groups multi-photo offline albums under one set entry without dropping shots", () => {
    const rendered = renderRecentImagesContext({
      images: [
        {
          jobId: "job-prev",
          turnId: "turn-1",
          messageId: "msg-single",
          publishedAt: "2026-11-24T17:40:00.000Z",
          threadOrder: 10,
          afterLastHistory: false,
          sceneDescription: "You were sitting on the couch in the living room.",
        },
        ...[0, 1, 2, 3].map((position) => ({
          jobId: `job-off-${position}`,
          turnId: null,
          messageId: "msg-album",
          publishedAt: "2026-11-24T17:58:00.000Z",
          threadOrder: 15,
          afterLastHistory: true,
          sceneDescription: `Offline shot ${position}.`,
        })),
      ],
      now: new Date("2026-11-24T18:00:00.000Z"),
      lastAssistantTurnId: "turn-2",
    });

    assert.ok(rendered !== null);
    assert.match(
      rendered,
      /- Earlier photo \(sent 20 minutes ago\): You were sitting on the couch/,
    );
    assert.match(
      rendered,
      /- Most recent photo set \(4 photos sent together\) \(sent right after your last reply, 2 minutes ago\):\n  1\. Offline shot 0\.\n  2\. Offline shot 1\.\n  3\. Offline shot 2\.\n  4\. Offline shot 3\./,
    );
  });

  it("renders an offline album delivered before a new session without claiming it followed a last reply", () => {
    const rendered = renderRecentImagesContext({
      images: [0, 1].map((position) => ({
        jobId: `job-off-${position}`,
        turnId: null,
        messageId: "msg-album",
        publishedAt: "2026-11-24T17:45:00.000Z",
        threadOrder: 12,
        afterLastHistory: false,
        sceneDescription: `Offline shot ${position}.`,
      })),
      now: new Date("2026-11-24T18:00:00.000Z"),
      lastAssistantTurnId: null,
    });

    assert.ok(rendered !== null);
    assert.match(
      rendered,
      /- Most recent photo set \(2 photos sent together\) \(sent 15 minutes ago\):\n  1\. Offline shot 0\.\n  2\. Offline shot 1\./,
    );
  });

  it("builds a fallback description from persisted plan columns when scene_description is absent", () => {
    assert.equal(
      fallbackSceneDescription({
        location: "bedroom",
        timePeriod: "evening",
        poseCategory: "lying",
        poseVariantId: "bed_lying_on_side",
        expression: "affectionate",
        handGesture: "none",
        cameraAngle: "from_above",
        intimacy: "casual",
        clothingSummary: "grey hoodie (on), sweatpants (on)",
      }),
      "You were lying in the bedroom during evening. Outfit: grey hoodie (on), sweatpants (on). Expression: affectionate.",
    );
    assert.equal(
      fallbackSceneDescription({
        location: null,
        timePeriod: null,
        poseCategory: null,
        poseVariantId: null,
        expression: null,
        handGesture: null,
        cameraAngle: null,
        intimacy: null,
        clothingSummary: null,
      }),
      null,
    );
  });
});

describe("image runtime post-turn reconciliation", () => {
  function sampleJob(overrides = {}) {
    return {
      id: "job-1",
      turnId: "turn-1",
      status: "running",
      attempts: 1,
      photoAccess: null,
      patternId: "everyday",
      userText: "I'm going to pull off my hoodie.",
      companionResponse: "*slides my hoodie off and tosses it on the chair*",
      localDateTime: "2026-11-24T20:00:00-05:00",
      promptId: null,
      plan: {
        location: null,
        timePeriod: null,
        poseCategory: null,
        poseVariantId: null,
        expression: null,
        handGesture: null,
        cameraAngle: null,
        intimacy: null,
        clothingSummary: null,
      },
      sceneDescription: null,
      errorCategory: null,
      messageId: null,
      createdAt: "2026-11-24T20:00:00.000Z",
      ...overrides,
    };
  }

  function sampleSnapshot(roleplay) {
    return {
      schedule: {
        date: "2026-11-24",
        block: "evening",
        location: "bedroom",
        surface: "bed",
        activity: "relaxing",
        balconyDay: false,
      },
      clothing: {
        occasion: "daytime",
        items: [{ slot: "top", tags: "grey hoodie", state: "off" }],
      },
      roleplay,
    };
  }

  it("reconciles clothing and roleplay on non-photo turns before marking them skipped", async () => {
    const events = [];
    let pending = sampleJob();
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const runtime = startImageRuntime({
      store: {
        resetStaleRunning: async () => 0,
        nextRendered: async () => null,
        claimNextDue: async () => {
          const job = pending;
          pending = null;
          return job;
        },
        markSkipped: async (jobId, reason) => {
          events.push({ kind: "skipped", jobId, reason });
          resolveDone();
        },
        saveRendered: async () => {
          events.push({ kind: "rendered" });
          resolveDone();
        },
        failJob: async ({ category }) => {
          events.push({ kind: "failed", category });
          resolveDone();
        },
        releaseRendered: async () => {},
        loadPriorPose: async () => null,
      },
      clients: {
        reconcile: async (req) => {
          events.push({ kind: "reconcile", turnId: req.turnId });
          return sampleSnapshot({ inScene: false, chapter: null, activity: null, posture: null });
        },
        render: async () => {
          events.push({ kind: "render" });
          throw new Error("should not render non-photo turn");
        },
        renderOfflineShot: async () => {
          throw new Error("unused");
        },
      },
      patternIds: ["cozy_roleplay"],
      maxAttempts: 3,
      pollMs: 60_000,
      publishImageMessage: async () => true,
    });
    await done;
    await runtime.close();
    assert.deepEqual(events, [
      { kind: "reconcile", turnId: "turn-1" },
      { kind: "skipped", jobId: "job-1", reason: "not_photo_worthy" },
    ]);
  });

  it("renders when reconciliation reports an active roleplay scene even on a non-photo pattern", async () => {
    const events = [];
    let pending = sampleJob({
      patternId: "everyday",
      userText: "keep going",
      companionResponse: "*stays kneeling on the bed*",
    });
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const runtime = startImageRuntime({
      store: {
        resetStaleRunning: async () => 0,
        nextRendered: async () => null,
        claimNextDue: async () => {
          const job = pending;
          pending = null;
          return job;
        },
        markSkipped: async (jobId, reason) => {
          events.push({ kind: "skipped", jobId, reason });
          resolveDone();
        },
        saveRendered: async (jobId, rendered) => {
          events.push({ kind: "saved", jobId, promptId: rendered.promptId });
          resolveDone();
        },
        failJob: async ({ category }) => {
          events.push({ kind: "failed", category });
          resolveDone();
        },
        releaseRendered: async () => {},
        loadPriorPose: async () => ({ poseCategory: "kneeling" }),
      },
      clients: {
        reconcile: async (req) => {
          events.push({ kind: "reconcile", turnId: req.turnId });
          return sampleSnapshot({
            inScene: true,
            chapter: "escalation",
            activity: "straddling",
            posture: "kneeling",
          });
        },
        render: async (req) => {
          events.push({ kind: "render", posture: req.snapshot.roleplay?.posture ?? null });
          return {
            promptId: "prompt-rp-1",
            plan: {
              location: "bedroom",
              timePeriod: "evening",
              poseCategory: "kneeling",
              poseVariantId: "bed_kneeling_1",
              expression: "sultry",
              handGesture: "none",
              cameraAngle: "front",
              intimacy: "explicit",
              clothingSummary: "grey hoodie (off)",
            },
            sceneDescription: "You were kneeling on the bed.",
            images: [{ filename: "rp.webp", mimeType: "image/webp", width: 768, height: 1344, data: webpVp8x(768, 1344) }],
          };
        },
        renderOfflineShot: async () => {
          throw new Error("unused");
        },
      },
      patternIds: ["cozy_roleplay"],
      maxAttempts: 3,
      pollMs: 60_000,
      publishImageMessage: async () => true,
    });
    await done;
    await runtime.close();
    assert.deepEqual(events, [
      { kind: "reconcile", turnId: "turn-1" },
      { kind: "render", posture: "kneeling" },
      { kind: "saved", jobId: "job-1", promptId: "prompt-rp-1" },
    ]);
  });
});
