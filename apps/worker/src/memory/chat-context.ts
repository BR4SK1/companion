/**
 * Memory context rendering for the chat request.
 *
 * Builds the individual memory sections the turn processor sends as
 * separate synthetic system messages (one chunk each): the generated subject
 * profiles (stable, fingerprint-tagged), the recent temporal memories, and
 * the per-turn canonical recall results. Each section is synthetic — in the
 * chat trace it is recorded with a null message source and its chunk
 * classification, like the identity and guidance system messages. A section
 * that renders nothing contributes no chunk at all.
 */

import type { CanonicalRecallItem, CoreMemoryRecallItem, ObservationProfile } from "./types.ts";

const MEMORY_MAX_CONTENT_LENGTH = 1000;

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const budget = Math.max(1, maxLength - 3);
  const slice = text.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  const snapped =
    lastSpace >= Math.floor(budget * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${snapped.trimEnd()}...`;
}

function sanitizeForXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatAgeShort(createdAt: Date, now: Date): string {
  const diffMs = Math.max(0, now.getTime() - createdAt.getTime());
  const minutes = Math.floor(diffMs / 60000);

  if (minutes < 60) {
    return `${String(Math.max(1, minutes))}m ago`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)}h ago`;
  }

  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${String(days)}d ago`;
  }

  const months = Math.floor(days / 30);
  if (months < 12) {
    return `${String(months)}mo ago`;
  }

  const years = Math.floor(days / 365);
  return `${String(years)}y ago`;
}

function formatMemoryContent(content: string): string {
  const singleLine = content.replace(/\s+/g, " ").trim();
  return sanitizeForXmlText(truncate(singleLine, MEMORY_MAX_CONTENT_LENGTH));
}

export interface BuildCanonicalMemoryContextInput {
  readonly items: readonly CanonicalRecallItem[];
  readonly coreMemories?: readonly CoreMemoryRecallItem[];
  readonly now?: Date;
  /**
   * Optional configured display labels for user and assistant subjects (from
   * `memory_subject.source_label`). When supplied, recall renders explicit
   * per-owner sections so user facts, assistant facts, and article reactions
   * cannot be conflated. When omitted, the legacy flat shape is preserved.
   */
  readonly subjectLabels?: {
    readonly user?: string;
    readonly assistant?: string;
  };
}

/**
 * Per-item attribution tag: whose the memory is and where it came from.
 * User-role conversation memories render untagged (the default case); every
 * other combination is marked explicitly so an assistant-attributed memory
 * — a recorded article reaction, or an interest consolidated from them — can
 * never be presented as user-specific context.
 */
function attributionTag(item: CanonicalRecallItem): string {
  const parts: string[] = [];
  if (item.subjectRole === "assistant") {
    parts.push("the assistant's own");
  } else if (item.subjectRole === "relationship") {
    parts.push("about the user-assistant relationship");
  }
  if (item.sourceType === "article") {
    parts.push("from an article");
  }
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
}

/** Header for the all-user conversation-memory case (the legacy shape). */
const USER_CONTEXT_HEADER =
  "Use these memories as user-specific context. Reference them naturally when relevant — do not force them into conversation.";

/**
 * Header whenever any item carries non-default attribution: it names the
 * attribution tags and states what assistant-attributed and article-sourced
 * items are — and are not — so an assistant reaction or interest is never
 * presented as a user memory, user preference, verified claim, full-article
 * reading, or biography.
 */
const ATTRIBUTED_CONTEXT_HEADER =
  "Use these memories as background context. Each item is tagged with whose it is and where it came from: an item marked as the assistant's own is the assistant's recorded reaction or interest — never present it as the user's memory, preference, or biography, and an item marked as from an article reflects a noted reaction to that article, not a verified claim or the full article. Reference them naturally when relevant — do not force them into conversation.";

function renderCoreMemoryLines(coreMemories: readonly CoreMemoryRecallItem[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of coreMemories) {
    if (seen.has(item.id)) continue;
    const text = typeof item.claim === "string" ? item.claim.trim() : "";
    if (!text) continue;
    seen.add(item.id);
    lines.push(`- ${formatMemoryContent(text)}`);
  }
  return lines;
}

function renderLabeledMemoryContext(
  items: readonly CanonicalRecallItem[],
  coreMemories: readonly CoreMemoryRecallItem[],
  now: Date,
  labels: { readonly user?: string; readonly assistant?: string },
): string {
  const userLabel = labels.user?.trim() || "the user";
  const assistantLabel = labels.assistant?.trim() || "you";

  const userLines: string[] = [];
  const assistantLines: string[] = [];
  const relationshipLines: string[] = [];
  const renderedIds = new Set<string>();
  let hasArticle = false;

  for (const item of items) {
    if (renderedIds.has(item.id)) continue;
    renderedIds.add(item.id);
    const articleTag = item.sourceType === "article" ? " [from an article]" : "";
    if (item.sourceType === "article") hasArticle = true;
    const observedAt = new Date(item.observedAt);
    const agePart = item.undated === true
      ? ""
      : ` [${Number.isNaN(observedAt.getTime()) ? "unknown" : formatAgeShort(observedAt, now)}]`;
    const formatted = formatMemoryContent(item.claim);
    const line = `- (${item.type})${articleTag}${agePart} ${formatted}`;

    if (item.subjectRole === "assistant") {
      assistantLines.push(line);
    } else if (item.subjectRole === "relationship") {
      relationshipLines.push(line);
    } else {
      userLines.push(line);
    }
  }

  const coreLines = renderCoreMemoryLines(coreMemories);

  const headerParts = [
    `Use these memories as background context, respecting who each memory belongs to. Items under "About ${userLabel}" are about the user — never claim them as your own. Items under "About you (${assistantLabel})" or "Your background memories" are your own memories, preferences, or experiences — never attribute them to ${userLabel}.`,
  ];
  if (hasArticle) {
    headerParts.push(
      "Items marked [from an article] reflect a noted reaction to an article, not a verified claim or the full article.",
    );
  }
  headerParts.push("Reference memories naturally only when relevant — do not force them into conversation.");

  const sections: string[] = [headerParts.join(" ")];
  if (userLines.length > 0) {
    sections.push(`About ${userLabel} (the user):`, ...userLines);
  }
  if (assistantLines.length > 0) {
    sections.push(`About you (${assistantLabel}):`, ...assistantLines);
  }
  if (relationshipLines.length > 0) {
    sections.push("About your relationship:", ...relationshipLines);
  }
  if (coreLines.length > 0) {
    sections.push(
      "Your background memories (timeless personal history — only share if it naturally fits, never treat as recent events):",
      ...coreLines,
    );
  }
  return sections.join("\n");
}

/**
 * Render canonical recall results (production facts + active observations)
 * and optional timeless authored core memories as context for the prompt.
 */
export function buildCanonicalMemoryContextForPrompt(
  input: BuildCanonicalMemoryContextInput,
): string | undefined {
  const now = input.now ?? new Date();
  const items = (input.items ?? []).filter(
    (item) => typeof item.claim === "string" && item.claim.trim().length > 0,
  );
  const coreMemories = (input.coreMemories ?? []).filter(
    (item) => typeof item.claim === "string" && item.claim.trim().length > 0,
  );
  if (items.length === 0 && coreMemories.length === 0) {
    return undefined;
  }

  if (input.subjectLabels !== undefined) {
    return renderLabeledMemoryContext(items, coreMemories, now, input.subjectLabels);
  }

  const renderedIds = new Set<string>();
  const factLines: string[] = [];
  let needsAttribution = false;
  for (const item of items) {
    if (renderedIds.has(item.id)) continue;
    renderedIds.add(item.id);
    const tag = attributionTag(item);
    if (tag.length > 0) needsAttribution = true;
    const observedAt = new Date(item.observedAt);
    const age = Number.isNaN(observedAt.getTime())
      ? "unknown"
      : formatAgeShort(observedAt, now);
    const formatted = formatMemoryContent(item.claim);
    factLines.push(`- (${item.type})${tag} [${age}] ${formatted}`);
  }

  const coreLines = renderCoreMemoryLines(coreMemories);
  if (coreLines.length > 0) needsAttribution = true;

  const sections: string[] = [
    needsAttribution ? ATTRIBUTED_CONTEXT_HEADER : USER_CONTEXT_HEADER,
  ];
  if (factLines.length > 0) {
    sections.push("Relevant facts:", ...factLines);
  }
  if (coreLines.length > 0) {
    sections.push(
      "Your background memories (timeless personal history — only share if it naturally fits, never treat as recent events):",
      ...coreLines,
    );
  }
  return sections.join("\n");
}

export interface ProfileSectionInput {
  readonly profile: ObservationProfile;
}

/**
 * One subject's observation profile as a fingerprint-tagged XML block. The
 * tag name is the configured subject id; no subject name is code content.
 */
export function renderProfileSection(
  input: ProfileSectionInput | undefined | null,
): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (input.profile.sourceCount === 0) return undefined;
  const content = sanitizeForXmlText(input.profile.content);
  return [
    `<${input.profile.subject} profile_fingerprint="${escapeXmlAttribute(input.profile.fingerprint)}">`,
    content,
    `</${input.profile.subject}>`,
  ].join("\n");
}

function escapeXmlAttribute(text: string): string {
  return text.replace(/"/g, "&quot;");
}

export const __internal = {
  formatAgeShort,
  formatMemoryContent,
  sanitizeForXmlText,
};
