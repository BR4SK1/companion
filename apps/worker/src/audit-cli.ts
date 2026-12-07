/**
 * Read-only Companion quality & health audit CLI.
 *
 * Inspects conversation turns, traces, prompt chunks, memory pipeline state,
 * pgvector near-duplicate canonical observations, V2 profiles, temporal
 * summaries, image jobs, and relationship progress in one repeatable-read
 * `READ ONLY` PostgreSQL transaction — zero LLM calls, zero writes, and no
 * provider credentials required.
 */

import { pathToFileURL } from "node:url";

import { closePostgresPool, createPostgresPool } from "@companion/postgres";

import { renderAuditReport } from "./audit/render.ts";
import { runAudit } from "./audit/store.ts";
import type { AuditSeverity } from "./audit/types.ts";

export type FailOnThreshold = "none" | "warn" | "fail";

export interface ParsedAuditArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly since: Date;
  readonly turns: number;
  readonly duplicateSimilarityMin: number;
  readonly questionsLimit: number;
  readonly exportFlagged: boolean;
  readonly sampleTurns: number;
  readonly factsLimit: number;
  readonly failOn: FailOnThreshold;
}

export function printUsage(): void {
  console.log("Usage: node src/audit-cli.ts [options]");
  console.log("");
  console.log("Runs a read-only quality and health audit across chat, memory, images,");
  console.log("and relationship tables (repeatable-read READ ONLY snapshot; no LLM calls).");
  console.log("");
  console.log("Options:");
  console.log("  --since <duration|date>        Window start (e.g. 24h, 7d, 30m, YYYY-MM-DD, ISO; default: 7d)");
  console.log("  --turns <n>                    Recent turns to analyze (1..500; default: 30)");
  console.log("  --duplicate-similarity <0..1>  Cosine similarity floor for duplicates (default: 0.90)");
  console.log("  --questions <n>                Unanswered user questions to list (0..100; default: 10)");
  console.log("  --export-flagged               Include compact flagged bundle in JSON output");
  console.log("  --sample-turns <n>             Also include N recent turns in bundle (0..50; implies --export-flagged)");
  console.log("  --facts-limit <n>              Max recent facts with sources in bundle (0..100; default: 25)");
  console.log("  --json                         Print full JSON report");
  console.log("  --fail-on <none|warn|fail>     Exit with code 1 when status meets threshold (default: none)");
  console.log("  -h, --help                     Show this help");
  console.log("");
  console.log("Requires WORKER_DATABASE_URL in the environment (read-only; no provider keys needed).");
}

const RELATIVE_SINCE_REGEX = /^(\d+)([mhd])$/i;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Parse `--since` accepting relative durations (`30m`, `24h`, `7d`), `YYYY-MM-DD`, or ISO-8601. */
export function parseSince(value: string, now: Date = new Date()): Date {
  const trimmed = value.trim();
  const rel = RELATIVE_SINCE_REGEX.exec(trimmed);
  if (rel !== null) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error(`--since duration must be positive: ${value}`);
    }
    const multiplier =
      unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return new Date(now.getTime() - amount * multiplier);
  }
  const normalized = DATE_ONLY_REGEX.test(trimmed)
    ? `${trimmed}T00:00:00Z`
    : trimmed;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `--since must be a duration (e.g. 24h, 7d) or parseable date: ${value}`,
    );
  }
  return parsed;
}

function parseIntegerOption(
  name: string,
  raw: string,
  min: number,
  max: number,
): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function parseSimilarityOption(name: string, raw: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`${name} must be a number between 0 and 1`);
  }
  return num;
}

export function parseAuditArgs(
  argv: readonly string[],
  now: Date = new Date(),
): ParsedAuditArgs {
  let help = false;
  let json = false;
  let sinceRaw = "7d";
  let turns = 30;
  let duplicateSimilarityMin = 0.9;
  let questionsLimit = 10;
  let exportFlagged = false;
  let sampleTurns = 0;
  let factsLimit = 25;
  let failOn: FailOnThreshold = "none";

  let index = 0;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (index === 0 && arg === "--") {
      index += 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      index += 1;
      continue;
    }
    if (arg === "--json") {
      json = true;
      index += 1;
      continue;
    }
    if (arg === "--export-flagged") {
      exportFlagged = true;
      index += 1;
      continue;
    }

    const readValue = (flag: string): { value: string; step: number } => {
      if (arg.startsWith(`${flag}=`)) {
        return { value: arg.slice(flag.length + 1), step: 1 };
      }
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`${flag} requires a value`);
      }
      return { value: next, step: 2 };
    };

    if (arg === "--since" || arg.startsWith("--since=")) {
      const { value, step } = readValue("--since");
      sinceRaw = value;
      index += step;
      continue;
    }
    if (arg === "--turns" || arg.startsWith("--turns=")) {
      const { value, step } = readValue("--turns");
      turns = parseIntegerOption("--turns", value, 1, 500);
      index += step;
      continue;
    }
    if (
      arg === "--duplicate-similarity" ||
      arg.startsWith("--duplicate-similarity=")
    ) {
      const { value, step } = readValue("--duplicate-similarity");
      duplicateSimilarityMin = parseSimilarityOption(
        "--duplicate-similarity",
        value,
      );
      index += step;
      continue;
    }
    if (arg === "--questions" || arg.startsWith("--questions=")) {
      const { value, step } = readValue("--questions");
      questionsLimit = parseIntegerOption("--questions", value, 0, 100);
      index += step;
      continue;
    }
    if (arg === "--sample-turns" || arg.startsWith("--sample-turns=")) {
      const { value, step } = readValue("--sample-turns");
      sampleTurns = parseIntegerOption("--sample-turns", value, 0, 50);
      if (sampleTurns > 0) exportFlagged = true;
      index += step;
      continue;
    }
    if (arg === "--facts-limit" || arg.startsWith("--facts-limit=")) {
      const { value, step } = readValue("--facts-limit");
      factsLimit = parseIntegerOption("--facts-limit", value, 0, 100);
      index += step;
      continue;
    }
    if (arg === "--fail-on" || arg.startsWith("--fail-on=")) {
      const { value, step } = readValue("--fail-on");
      if (value !== "none" && value !== "warn" && value !== "fail") {
        throw new Error(`--fail-on must be one of none, warn, fail: ${value}`);
      }
      failOn = value;
      index += step;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    help,
    json,
    since: parseSince(sinceRaw, now),
    turns,
    duplicateSimilarityMin,
    questionsLimit,
    exportFlagged,
    sampleTurns,
    factsLimit,
    failOn,
  };
}

export function shouldExitNonZero(
  status: AuditSeverity,
  failOn: FailOnThreshold,
): boolean {
  if (failOn === "none") return false;
  if (failOn === "fail") return status === "fail";
  return status === "warn" || status === "fail";
}

async function main(): Promise<void> {
  const now = new Date();
  const parsed = parseAuditArgs(process.argv.slice(2), now);
  if (parsed.help) {
    printUsage();
    process.exit(0);
  }

  const databaseUrl = process.env.WORKER_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    console.error("WORKER_DATABASE_URL is required (read-only; no secrets needed)");
    process.exit(2);
  }

  const pool = createPostgresPool({ connectionString: databaseUrl });
  try {
    const report = await runAudit(pool, {
      since: parsed.since,
      turns: parsed.turns,
      duplicateSimilarityMin: parsed.duplicateSimilarityMin,
      questionsLimit: parsed.questionsLimit,
      exportFlagged: parsed.exportFlagged,
      sampleTurns: parsed.sampleTurns,
      factsLimit: parsed.factsLimit,
      now,
    });
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderAuditReport(report));
    }
    if (shouldExitNonZero(report.overallStatus, parsed.failOn)) {
      process.exitCode = 1;
    }
  } finally {
    await closePostgresPool(pool);
  }
}

// Run only when this module is the executed entry point: importing it (for
// example from unit tests) must never start the CLI.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
