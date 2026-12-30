import {
  replaceSseDataPayload,
  sseDataPayload,
  splitSseBlock,
} from "./sse-payload-rewrite";

/** Project content-channel reasoning into summary parts while preserving raw content and replay data. */

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function replaceSummarySsePayload(block: string, payload: Record<string, unknown>): string {
  const rewritten = replaceSseDataPayload(block, JSON.stringify(payload));
  if (rewritten === block || typeof payload.type !== "string" || !payload.type.startsWith("response.reasoning_summary_")) {
    return rewritten;
  }
  let original: unknown;
  try {
    original = JSON.parse(sseDataPayload(block) ?? "");
  } catch {
    return rewritten;
  }
  if (!isPlainObject(original) || typeof original.type !== "string" || original.type === payload.type) return rewritten;
  const { newline, lines } = splitSseBlock(rewritten);
  return lines.map(line => line.startsWith("event:") ? `event: ${payload.type}` : line).join(newline);
}

export function reasoningTextOf(item: Record<string, unknown>): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .filter((part): part is Record<string, unknown> => isPlainObject(part) && part.type === "reasoning_text")
    .map(part => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

export function hasNonEmptySummary(item: Record<string, unknown>): boolean {
  if (!Array.isArray(item.summary) || item.summary.length === 0) return false;
  return item.summary.some(part => (
    isPlainObject(part) && typeof part.text === "string"
      ? part.text.trim().length > 0
      : part !== null && part !== undefined
  ));
}

export function reasoningItemToSummaryShape(
  item: Record<string, unknown>,
  projectSummary: (text: string) => string = text => text,
): Record<string, unknown> {
  if (item.type !== "reasoning" || hasNonEmptySummary(item)) return item;
  const text = reasoningTextOf(item);
  if (text.length === 0) return item;
  return { ...item, summary: [{ type: "summary_text", text: projectSummary(text) }] };
}

export function rewritePayload(
  payload: Record<string, unknown>,
  projectSummary: (text: string) => string = text => text,
): Record<string, unknown> | null {
  switch (payload.type) {
    case "response.content_part.added":
    case "response.content_part.done": {
      if (!isPlainObject(payload.part) || payload.part.type !== "reasoning_text") return null;
      const next: Record<string, unknown> = {
        type: payload.type === "response.content_part.added"
          ? "response.reasoning_summary_part.added"
          : "response.reasoning_summary_part.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        part: { ...payload.part, type: "summary_text" },
      };
      if (payload.sequence_number !== undefined) next.sequence_number = payload.sequence_number;
      return next;
    }
    case "response.reasoning_text.delta": {
      const next: Record<string, unknown> = {
        type: "response.reasoning_summary_text.delta",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        delta: payload.delta,
      };
      if (payload.sequence_number !== undefined) next.sequence_number = payload.sequence_number;
      return next;
    }
    case "response.reasoning_text.done": {
      const next: Record<string, unknown> = {
        type: "response.reasoning_summary_text.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        text: payload.text,
      };
      if (payload.sequence_number !== undefined) next.sequence_number = payload.sequence_number;
      return next;
    }
    default: {
      let changed = false;
      const next: Record<string, unknown> = { ...payload };
      if (isPlainObject(next.item) && next.item.type === "reasoning") {
        const rewritten = reasoningItemToSummaryShape(next.item, projectSummary);
        if (rewritten !== next.item) {
          next.item = rewritten;
          changed = true;
        }
      }
      const response = isPlainObject(next.response) ? { ...next.response } : null;
      if (response && Array.isArray(response.output)) {
        const output = response.output.map(item => {
          if (!isPlainObject(item) || item.type !== "reasoning") return item;
          const rewritten = reasoningItemToSummaryShape(item, projectSummary);
          if (rewritten !== item) changed = true;
          return rewritten;
        });
        if (changed) {
          response.output = output;
          next.response = response;
        }
      }
      if (!changed && Array.isArray(next.output)) {
        const output = next.output.map(item => {
          if (!isPlainObject(item) || item.type !== "reasoning") return item;
          const rewritten = reasoningItemToSummaryShape(item, projectSummary);
          if (rewritten !== item) changed = true;
          return rewritten;
        });
        if (changed) next.output = output;
      }
      return changed ? next : null;
    }
  }
}

const MAX_REASONING_TITLE_CODEPOINTS = 100;
const SENTENCE_END = /[.!?。！？]/;

function truncateCodePoints(text: string, limit: number): string {
  const points = Array.from(text);
  return points.length <= limit ? text : `${points.slice(0, limit).join("")}…`;
}

export function projectRawReasoningSummary(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  const end = normalized.search(SENTENCE_END);
  const title = end >= 0
    ? normalized.slice(0, end + 1)
    : truncateCodePoints(normalized, MAX_REASONING_TITLE_CODEPOINTS);
  return `**${title || "Thinking"}**\n\n${raw}`;
}

export function titleReady(raw: string): boolean {
  const normalized = raw.replace(/\s+/g, " ").trim();
  return SENTENCE_END.test(normalized) || Array.from(normalized).length >= MAX_REASONING_TITLE_CODEPOINTS;
}

export const SUMMARY_PART_SENTENCE_LIMIT = 3;
export const SUMMARY_PART_CODEPOINT_LIMIT = 500;

export function countSentences(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (SENTENCE_END.test(ch)) count++;
  }
  return count;
}

export function cutAtSentenceBoundary(text: string): string | null {
  const chars = Array.from(text);
  let sentences = 0;
  for (let i = 0; i < chars.length; i++) {
    if (SENTENCE_END.test(chars[i]!)) {
      sentences += 1;
      if (sentences === SUMMARY_PART_SENTENCE_LIMIT) return chars.slice(0, i + 1).join("");
    }
  }
  return null;
}

export function sliceCodePoints(text: string, count: number): string {
  return Array.from(text).slice(count).join("");
}

export function withPartsSummary(item: Record<string, unknown>, parts: string[]): Record<string, unknown> {
  if (!parts.length || hasNonEmptySummary(item)) return item;
  return { ...item, summary: parts.map(text => ({ type: "summary_text", text })) };
}

export function rewriteTerminalItems(payload: Record<string, unknown>, parts: string[]): Record<string, unknown> | null {
  if (!parts.length) return null;
  let changed = false;
  const next: Record<string, unknown> = { ...payload };
  if (isPlainObject(next.item) && next.item.type === "reasoning") {
    const nextItem = withPartsSummary(next.item, parts);
    if (nextItem !== next.item) {
      next.item = nextItem;
      changed = true;
    }
  }
  const response = isPlainObject(next.response) ? { ...next.response } : null;
  if (response && Array.isArray(response.output)) {
    let outputChanged = false;
    response.output = response.output.map((item: unknown) => {
      if (!isPlainObject(item) || item.type !== "reasoning") return item;
      const nextItem = withPartsSummary(item, parts);
      if (nextItem !== item) outputChanged = true;
      return nextItem;
    });
    if (outputChanged) {
      next.response = response;
      changed = true;
    }
  }
  return changed ? next : null;
}

export function rewriteReasoningSummaryInJson(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const rewritten = rewritePayload(value);
  return rewritten !== null ? rewritten : value;
}

export function shouldProjectContentChannelReasoning(
  rawBody: unknown,
  provider: { statelessResponses?: boolean; preserveReasoningContentModels?: string[] },
  modelId: string,
): boolean {
  const summary = isPlainObject(rawBody) && isPlainObject(rawBody.reasoning)
    ? rawBody.reasoning.summary
    : undefined;
  return typeof summary === "string"
    && summary.length > 0
    && summary !== "none"
    && routeUsesContentChannelReasoning(provider, modelId);
}

function routeUsesContentChannelReasoning(
  provider: { statelessResponses?: boolean; preserveReasoningContentModels?: string[] },
  modelId: string,
): boolean {
  if (provider.statelessResponses === true) return true;
  const preserved = provider.preserveReasoningContentModels;
  const normalizedModelId = modelId.toLowerCase();
  return Array.isArray(preserved)
    && preserved.some(id => id.toLowerCase() === normalizedModelId);
}
