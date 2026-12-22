import type {
  AuditReport,
  NumericDistribution,
} from "./types.ts";

function formatDist(dist: NumericDistribution, unit = ""): string {
  if (dist.count === 0) return "n/a (0 samples)";
  const suffix = unit ? ` ${unit}` : "";
  return `n=${dist.count} min=${dist.min}${suffix} p50=${dist.p50}${suffix} p90=${dist.p90}${suffix} max=${dist.max}${suffix} mean=${dist.mean}${suffix}`;
}

function formatCountMap(map: Readonly<Record<string, number>>): string {
  const entries = Object.entries(map).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  if (entries.length === 0) return "none";
  return entries.map(([key, count]) => `${key}=${count}`).join(", ");
}

function clip(text: string, max = 90): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return `${single.slice(0, max - 3).trimEnd()}...`;
}

/** Render a concise, scannable Markdown/text audit report from a completed `AuditReport`. */
export function renderAuditReport(report: AuditReport): string {
  const lines: string[] = [];
  lines.push(`# Companion Quality & Health Audit — ${report.overallStatus.toUpperCase()}`);
  lines.push(
    `Target: database=${report.target.database} role=${report.target.role} | ` +
      `Window: ${report.window.since} .. ${report.generatedAt} | ` +
      `Turns: ${report.window.turnsAnalyzed}/${report.window.turnsRequested}`,
  );
  lines.push("");

  lines.push("## Findings");
  if (report.findings.length === 0) {
    lines.push("- none");
  } else {
    for (const finding of report.findings) {
      lines.push(
        `- [${finding.severity.toUpperCase()}] (${finding.section}/${finding.code}) ${finding.summary}`,
      );
    }
  }
  lines.push("");

  const { chat } = report;
  lines.push("## Chat");
  lines.push(
    `- Turns: total=${chat.turnCount}, completed=${chat.completedCount}, failed=${chat.failedCount}, ` +
      `in_flight=${chat.inFlightCount}, reclaimed=${chat.reclaimedCount}, ` +
      `truncated=${chat.truncatedCount}, chat_errors=${chat.chatErrorCount}, app_rejections=${chat.applicationRejectionCount}`,
  );
  lines.push(`- Reply length (chars): ${formatDist(chat.replyChars)}`);
  lines.push(`- Reply paragraphs: ${formatDist(chat.replyParagraphs)}`);
  lines.push(`- Prompt tokens: ${formatDist(chat.promptTokens)}`);
  lines.push(`- Completion tokens: ${formatDist(chat.completionTokens)}`);
  lines.push(
    `- Marker checks: reply_leaks=${chat.imageMarkerLeaksInReplies}, ` +
      `prompt_leaks=${chat.imageMarkerLeaksInPrompts}, stage_directions=${chat.photoStageDirectionsInReplies}`,
  );
  if (chat.turnsWithPromptTrace > 0) {
    const chunkSummary = Object.entries(chat.chunkPresence)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([chunk, count]) => `${chunk}=${count}/${chat.turnsWithPromptTrace}`)
      .join(", ");
    lines.push(
      `- Prompt chunks (${chat.turnsWithPromptTrace} traced): ${chunkSummary || "none"}; ` +
        `conversation_msgs mean=${chat.meanConversationMessagesInPrompt ?? "n/a"} min=${chat.minConversationMessagesInPrompt ?? "n/a"}`,
    );
  } else {
    lines.push("- Prompt chunks: no traced chat requests in window");
  }
  lines.push(
    `- Patterns: ${formatCountMap(chat.patternCounts)} | ` +
      `entropy=${chat.patternEntropy ?? "n/a"} | ` +
      `decision_errors=${chat.decisionErrors}, rejections=${chat.decisionRejections}, low_conf=${chat.lowConfidenceDecisions}`,
  );
  if (chat.promptModuleExecutions > 0 || chat.promptModuleFailures > 0) {
    lines.push(
      `- Prompt modules: executions=${chat.promptModuleExecutions}, failures=${chat.promptModuleFailures}, fallbacks=${chat.promptModuleFallbacks}`,
    );
  }
  if (chat.repeatedOpeners.length > 0) {
    lines.push(
      `- Repeated openers: ${chat.repeatedOpeners
        .slice(0, 3)
        .map((o) => `"${clip(o.text, 45)}" (${o.count})`)
        .join("; ")}`,
    );
  }
  if (chat.repeatedPhrases.length > 0) {
    lines.push(
      `- Repeated 4-grams: ${chat.repeatedPhrases
        .slice(0, 3)
        .map((p) => `"${p.text}" (${p.count})`)
        .join("; ")}`,
    );
  }
  lines.push(
    `- Recall overlap: turns_with_recall=${chat.recallOverlap.turnsWithRecall}, ` +
      `consecutive_pairs=${chat.recallOverlap.consecutivePairs}, ` +
      `mean_jaccard=${chat.recallOverlap.meanConsecutiveJaccard ?? "n/a"}, ` +
      `max_jaccard=${chat.recallOverlap.maxConsecutiveJaccard ?? "n/a"}, ` +
      `high_overlap(>=0.70)=${chat.recallOverlap.highOverlapPairCount}`,
  );
  if (chat.recallOverlap.topRepeatedItems.length > 0) {
    lines.push(
      `- Top repeated recall items: ${chat.recallOverlap.topRepeatedItems
        .slice(0, 3)
        .map((r) => `(${r.count}x) "${clip(r.item, 60)}"`)
        .join("; ")}`,
    );
  }
  lines.push("");

  const { memory } = report;
  lines.push("## Memory & Profiles");
  if (memory.ingestState === null) {
    lines.push("- Ingest state: not initialized");
  } else {
    lines.push(
      `- Ingest: turns_behind_watermark=${memory.turnsBehindWatermark}, ` +
        `last_ingest=${memory.ingestState.lastIngestAt ?? "never"}, ` +
        `last_consolidation=${memory.ingestState.lastConsolidatedAt ?? "never"}, ` +
        `new_facts_since_consolidation=${memory.ingestState.newFactsSinceConsolidation}`,
    );
  }
  lines.push(
    `- Facts in window: ${memory.factsInWindow} (missing_source_links=${memory.factsMissingSourceMessages})`,
  );
  const opsSummary = memory.operationsByKindOutcome
    .map((o) => `${o.kind}:${o.outcome}=${o.count}`)
    .join(", ");
  lines.push(`- Operations in window: ${opsSummary || "none"} (failures=${memory.recentFailureCount})`);
  lines.push(
    `- Canonical observations: ${formatCountMap(memory.canonicalStatusCounts)} | ` +
      `duplicates=${memory.duplicatePairs.length} (borderline=${memory.borderlinePairsCount}), ` +
      `policy_violations=${memory.policyViolations.length}, incomplete_provenance=${memory.incompleteProvenanceIds.length}`,
  );
  for (const pair of memory.duplicatePairs.slice(0, 5)) {
    const signals = [
      pair.vectorSimilarity !== null ? `cos=${pair.vectorSimilarity}` : null,
      pair.lexicalDuplicate ? "lexical" : null,
      pair.factOverlap > 0 ? `facts=${Math.round(pair.factOverlap * 100)}%` : null,
    ]
      .filter(Boolean)
      .join(",");
    lines.push(
      `  - dup [${pair.subjectId}] (${signals}): "${clip(pair.claimA, 55)}" <-> "${clip(pair.claimB, 55)}"`,
    );
  }
  if (memory.profiles.length === 0) {
    lines.push("- V2 profiles: no profile-enabled subjects");
  } else {
    for (const profile of memory.profiles) {
      const status = !profile.present
        ? "missing"
        : profile.suppressedAtServeTime
          ? `SUPPRESSED(${profile.suppressionReasons.join(",")})`
          : "active";
      lines.push(
        `- Profile [${profile.subjectId}]: ${status}, chars=${profile.contentChars}/4000, ` +
          `sources=${profile.sourceCount}/${profile.activeObservationCount}, ` +
          `stale_sources=${profile.staleSourceCount}, inactive_claims=${profile.inactiveClaimCount}, ` +
          `model=${profile.model ?? "n/a"}`,
      );
    }
  }
  lines.push(
    `- Temporal summaries: window_count=${memory.temporal.totalInWindow}, failed=${memory.temporal.failedInWindow}, ` +
      `missing_or_stale_prompt=${memory.temporal.missingOrStalePromptPeriods.join(", ") || "none"}, ` +
      `marker_leaks=${memory.temporal.markerLeaks.join(", ") || "none"}`,
  );
  if (memory.embeddings === null) {
    lines.push(`- Embeddings: table unavailable=${String(!memory.vectorTableAvailable)}`);
  } else {
    const corePart =
      memory.embeddings.coreMemoriesTotal !== undefined &&
      memory.embeddings.coreMemoriesEmbedded !== undefined
        ? `, core_memories=${memory.embeddings.coreMemoriesEmbedded}/${memory.embeddings.coreMemoriesTotal}`
        : "";
    lines.push(
      `- Embeddings: active_obs=${memory.embeddings.activeObservationsEmbedded}/${memory.embeddings.activeObservationsTotal}, ` +
        `facts_in_window=${memory.embeddings.factsInWindowEmbedded}/${memory.embeddings.factsInWindowTotal}${corePart}, ` +
        `error_rows=${memory.embeddings.errorRows} (${formatCountMap(memory.embeddings.errorCategories)})`,
    );
  }
  if (memory.shadowAttempts !== null) {
    lines.push(
      `- Semantic shadow attempts: ok=${memory.shadowAttempts.ok}, failed=${memory.shadowAttempts.failed}, skipped=${memory.shadowAttempts.skipped}`,
    );
  }
  lines.push("");

  const { images } = report;
  lines.push("## Images");
  lines.push(
    `- Jobs: total=${images.totalJobs} (chat=${images.chatJobs}, offline=${images.offlineJobs}), ` +
      `statuses=[${formatCountMap(images.statusCounts)}], ` +
      `chat_render_rate=${images.chatRenderRate !== null ? `${Math.round(images.chatRenderRate * 100)}%` : "n/a"}, ` +
      `stuck=${images.stuckJobsCount}, overdue_offline=${images.overdueOfflineEventsCount}`,
  );
  lines.push(
    `- Skips: ${formatCountMap(images.skipReasons)} | ` +
      `max_skip_streak=${images.maxConsecutiveSkipStreak !== null ? `${images.maxConsecutiveSkipStreak.count} (${images.maxConsecutiveSkipStreak.reason})` : "none"} | ` +
      `errors: ${formatCountMap(images.errorCategories)}`,
  );
  lines.push("");

  lines.push("## Relationship");
  if (!report.relationship.provisioned) {
    lines.push("- not provisioned");
  } else {
    const rel = report.relationship;
    lines.push(
      `- Familiarity: ${rel.familiarityPercent}% (${rel.answeredSlots}/${rel.eligibleSlots} slots; user=${rel.userAnsweredSlots}, assistant=${rel.assistantAnsweredSlots})`,
    );
    lines.push(
      `- Tiers: base=${rel.baseTier.label} (${rel.baseTier.key}), effective=${rel.effectiveTier.label} (${rel.effectiveTier.key}), movement=${rel.tierMovement}`,
    );
    lines.push(
      `- Activity: time_known_days=${rel.timeKnownDays}, active_streak=${rel.activeDayStreak}, missed_streak=${rel.missedDayStreak}, clarification_needed=${rel.clarificationNeededCount}`,
    );
    if (rel.nextTier !== null) {
      lines.push(
        `- Next tier: ${rel.nextTier.label} (${Math.round(rel.nextTier.minimumFamiliarity * 100)}%) — ${rel.slotsToNextTier ?? 0} slot(s) remaining`,
      );
    } else {
      lines.push("- Next tier: at highest configured tier");
    }
    lines.push(
      `- Unanswered user questions (${rel.unansweredUserQuestionCount} total, showing ${rel.unansweredUserQuestions.length}):`,
    );
    for (const q of rel.unansweredUserQuestions) {
      lines.push(`  - [tier ${q.tierPosition}] (${q.key}) ${q.text}`);
    }
  }

  if (report.flaggedBundle !== undefined) {
    lines.push("");
    lines.push("## Flagged Export Summary");
    lines.push(
      `- Exported bundle: turns=${report.flaggedBundle.flaggedTurns.length}, ` +
        `facts_with_sources=${report.flaggedBundle.recentFactsWithSources.length}, ` +
        `duplicate_or_conflict_pairs=${report.flaggedBundle.duplicateOrConflictPairs.length}, ` +
        `policy_drift=${report.flaggedBundle.policyDriftObservations.length} (pass --json to emit the full payload).`,
    );
  }

  return lines.join("\n");
}
