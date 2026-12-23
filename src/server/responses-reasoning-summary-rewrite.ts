import {
  createTranslatorBudget,
  type TranslatorBudget,
} from "../lib/translator-budget";
import {
  replaceSseDataPayload,
  sseDataPayload,
  splitSseBlock,
  type SseBlockRewrite,
} from "./sse-payload-rewrite";

/**
 * Project translated content-channel reasoning into an expandable summary.
 * Native Responses passthrough keeps the upstream content channel unchanged
 * unless explicitly opted in.
 *
 * Streaming display projection: the first part keeps the established shape
 * (bold title + first sentence emitted as one summary delta, closed by the
 * mapped part lifecycle), then the raw text is buffered and re-emitted as
 * additional summary parts (3 sentences or 500 code points, whichever comes
 * first) with a complete added/delta/done lifecycle each, so the Desktop
 * preview refreshes in GPT-like bursts instead of growing one monolithic
 * item. Terminal snapshots reuse the emitted parts for `summary[]`.
 *
 * Terminal snapshots retain raw reasoning `content` and opaque replay data.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function replaceSummarySsePayload(block: string, payload: Record<string, unknown>): string {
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

function reasoningTextOf(item: Record<string, unknown>): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .filter((part): part is Record<string, unknown> => isPlainObject(part) && part.type === "reasoning_text")
    .map(part => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

function hasNonEmptySummary(item: Record<string, unknown>): boolean {
  if (!Array.isArray(item.summary) || item.summary.length === 0) return false;
  return item.summary.some(part => (
    isPlainObject(part) && typeof part.text === "string"
      ? part.text.trim().length > 0
      : part !== null && part !== undefined
  ));
}

/** Add a summary channel to a content-channel reasoning item without dropping its raw data. */
function reasoningItemToSummaryShape(
  item: Record<string, unknown>,
  projectSummary: (text: string) => string = text => text,
): Record<string, unknown> {
  if (item.type !== "reasoning" || hasNonEmptySummary(item)) return item;
  const text = reasoningTextOf(item);
  // Items that already use the summary channel (or carry no content text at
  // all) are left untouched: rewriting them could clear a valid summary.
  if (text.length === 0) return item;
  return { ...item, summary: [{ type: "summary_text", text: projectSummary(text) }] };
}

/**
 * Rewrite one parsed SSE payload in place of the content channel, or return
 * `null` when nothing changed (caller keeps the original payload).
 */
function rewritePayload(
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
      // SSE event shape: {type: "response.completed", response: {output}}.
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
      // Bare response document shape (non-streaming passthrough):
      // {object: "response", output: [...]}.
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

/** Format raw third-party reasoning as the title shape the live TUI recognizes. */
function projectRawReasoningSummary(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  const end = normalized.search(SENTENCE_END);
  const title = end >= 0
    ? normalized.slice(0, end + 1)
    : truncateCodePoints(normalized, MAX_REASONING_TITLE_CODEPOINTS);
  return `**${title || "Thinking"}**\n\n${raw}`;
}

function titleReady(raw: string): boolean {
  const normalized = raw.replace(/\s+/g, " ").trim();
  return SENTENCE_END.test(normalized) || Array.from(normalized).length >= MAX_REASONING_TITLE_CODEPOINTS;
}

/** Each streamed summary part aggregates up to this many upstream sentences. */
const SUMMARY_PART_SENTENCE_LIMIT = 3;
/** Split long unpunctuated reasoning once it exceeds this many code points. */
const SUMMARY_PART_CODEPOINT_LIMIT = 500;
/** One retained sequence identity uses a conservative fixed metadata slot. */
const SEEN_SEQUENCE_NUMBER_RETAINED_BYTES = 32;

type PendingReasoning = {
  /** Completed summary parts, in order (part 0 is the bold first sentence). */
  parts: string[];
  /** Raw reasoning accumulated after the last completed part. */
  buffer: string;
  partZeroAdded: boolean;
  partZeroTextDone: boolean;
  partZeroDone: boolean;
  seenSequenceNumbers: Set<number>;
  sequenceIdentityBytes: number;
  lastBlock?: string;
  lastEvent?: Record<string, unknown>;
};

type ClosedReasoning = {
  parts: string[];
};

function countSentences(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (SENTENCE_END.test(ch)) count++;
  }
  return count;
}

/** Cut after the last complete sentence, or return null when none ended. */
function cutAtSentenceBoundary(text: string): string | null {
  const chars = Array.from(text);
  let sentences = 0;
  for (let i = 0; i < chars.length; i++) {
    if (SENTENCE_END.test(chars[i])) {
      sentences += 1;
      if (sentences === SUMMARY_PART_SENTENCE_LIMIT) return chars.slice(0, i + 1).join("");
    }
  }
  return null;
}

/** Slice by Unicode code points so a surrogate pair never splits. */
function sliceCodePoints(text: string, count: number): string {
  return Array.from(text).slice(count).join("");
}

/** Terminal reasoning item: keep raw content, project the emitted parts into summary[]. */
function withPartsSummary(item: Record<string, unknown>, parts: string[]): Record<string, unknown> {
  if (!parts.length || hasNonEmptySummary(item)) return item;
  return { ...item, summary: parts.map(text => ({ type: "summary_text", text })) };
}

function streamedRaw(state: PendingReasoning): string {
  if (!state.parts.length) return state.buffer;
  const first = state.parts[0];
  const marker = "\n\n";
  const split = first.indexOf(marker);
  const rawFirst = split >= 0 ? first.slice(split + marker.length) : first;
  return rawFirst + state.parts.slice(1).join("") + state.buffer;
}

function appendTerminalSuffix(state: PendingReasoning, fullRaw: string): void {
  const seen = streamedRaw(state);
  if (fullRaw.length > seen.length && fullRaw.startsWith(seen)) {
    state.buffer += fullRaw.slice(seen.length);
  }
}

/** Rewrite reasoning items inside terminal snapshots using the already-emitted parts. */
function rewriteTerminalItems(payload: Record<string, unknown>, parts: string[]): Record<string, unknown> | null {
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

/**
 * Stateful stream projection for raw third-party reasoning. It waits until the
 * first sentence (or a bounded fallback) before emitting the first summary
 * delta in the established bold-title shape, then aggregates the remaining
 * raw text into additional parts (3 sentences or 500 code points, whichever
 * comes first) with a complete added/delta/done lifecycle per part.
 */
export function createReasoningSummaryChannelBlockRewrite(options?: {
  translatorBudget?: TranslatorBudget;
}): SseBlockRewrite {
  const pending = new Map<string, PendingReasoning>();
  const closed = new Map<string, ClosedReasoning>();
  const nativeSummaryItems = new Set<string>();
  const suppressedContentItems = new Set<string>();
  let ownedTranslatorBudget: TranslatorBudget | undefined;

  const stateOf = (itemId: string): PendingReasoning => {
    let state = pending.get(itemId);
    if (!state) {
      state = {
        parts: [],
        buffer: "",
        partZeroAdded: false,
        partZeroTextDone: false,
        partZeroDone: false,
        seenSequenceNumbers: new Set(),
        sequenceIdentityBytes: 0,
      };
      pending.set(itemId, state);
    }
    return state;
  };

  const releaseSequenceIdentities = (state: PendingReasoning): void => {
    if (state.sequenceIdentityBytes > 0) {
      (options?.translatorBudget ?? ownedTranslatorBudget)?.releaseRetained(
        state.sequenceIdentityBytes,
        { kind: "item_ids" },
      );
      state.sequenceIdentityBytes = 0;
    }
    state.seenSequenceNumbers.clear();
  };

  const releasePendingState = (itemId: string, state: PendingReasoning): void => {
    pending.delete(itemId);
    releaseSequenceIdentities(state);
  };

  const releaseAllPendingStates = (): void => {
    for (const state of pending.values()) releaseSequenceIdentities(state);
    pending.clear();
  };

  const disposeOwnedTranslatorBudget = (): void => {
    ownedTranslatorBudget?.dispose();
    ownedTranslatorBudget = undefined;
  };

  const hasCommittedSyntheticSummary = (itemId: string): boolean => (
    Boolean(pending.get(itemId)?.partZeroAdded || closed.has(itemId))
  );

  const markNativeSummaryItem = (itemId: string): void => {
    nativeSummaryItems.add(itemId);
    const state = pending.get(itemId);
    if (state) {
      // Earlier content-channel deltas for this item were already buffered/absorbed;
      // keep suppressing later partial content events so clients never see headless deltas.
      suppressedContentItems.add(itemId);
      releasePendingState(itemId, state);
      if (pending.size === 0) disposeOwnedTranslatorBudget();
    }
  };

  const rememberSequenceNumber = (state: PendingReasoning, sequenceNumber: number): boolean => {
    if (state.seenSequenceNumbers.has(sequenceNumber)) return false;
    const translatorBudget = options?.translatorBudget ?? (ownedTranslatorBudget ??= createTranslatorBudget());
    translatorBudget.chargeRetained(SEEN_SEQUENCE_NUMBER_RETAINED_BYTES, { kind: "item_ids" });
    state.seenSequenceNumbers.add(sequenceNumber);
    state.sequenceIdentityBytes += SEEN_SEQUENCE_NUMBER_RETAINED_BYTES;
    return true;
  };

  const ensurePartZeroAdded = (
    block: string,
    payload: Record<string, unknown>,
    state: PendingReasoning,
  ): string[] => {
    if (state.partZeroAdded) return [];
    state.partZeroAdded = true;
    return [replaceSummarySsePayload(block, {
      type: "response.reasoning_summary_part.added",
      item_id: payload.item_id,
      output_index: payload.output_index,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    })];
  };

  const closePartZero = (
    block: string,
    payload: Record<string, unknown>,
    state: PendingReasoning,
  ): string[] => {
    if (!state.parts.length) return [];
    const text = state.parts[0];
    const output: string[] = [];
    if (!state.partZeroTextDone) {
      state.partZeroTextDone = true;
      output.push(replaceSummarySsePayload(block, {
        type: "response.reasoning_summary_text.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        text,
      }));
    }
    if (!state.partZeroDone) {
      state.partZeroDone = true;
      output.push(replaceSummarySsePayload(block, {
        type: "response.reasoning_summary_part.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        part: { type: "summary_text", text },
      }));
    }
    return output;
  };

  const closeEmptyPartZero = (
    block: string,
    payload: Record<string, unknown>,
    state: PendingReasoning,
  ): string[] => {
    if (!state.partZeroAdded || state.partZeroDone) return [];
    state.partZeroDone = true;
    return [replaceSummarySsePayload(block, {
      type: "response.reasoning_summary_part.done",
      item_id: payload.item_id,
      output_index: payload.output_index,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    })];
  };

  const emitPartZero = (
    block: string,
    payload: Record<string, unknown>,
    state: PendingReasoning,
    raw: string,
  ): string[] => {
    if (state.parts.length) return [];
    const projected = projectRawReasoningSummary(raw);
    state.parts.push(projected);
    state.buffer = "";
    return [
      ...ensurePartZeroAdded(block, payload, state),
      replaceSummarySsePayload(block, {
        type: "response.reasoning_summary_text.delta",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: 0,
        delta: projected,
      }),
    ];
  };

  // Emit one additional summary part with a complete lifecycle:
  // part added, text delta, text done, part done.
  const emitPart = (block: string, payload: Record<string, unknown>, state: PendingReasoning, text: string): string[] => {
    state.parts.push(text);
    const summaryIndex = state.parts.length - 1;
    const events = [
      {
        type: "response.reasoning_summary_part.added",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: summaryIndex,
        part: { type: "summary_text", text: "" },
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: summaryIndex,
        delta: text,
      },
      {
        type: "response.reasoning_summary_text.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: summaryIndex,
        text,
      },
      {
        type: "response.reasoning_summary_part.done",
        item_id: payload.item_id,
        output_index: payload.output_index,
        summary_index: summaryIndex,
        part: { type: "summary_text", text },
      },
    ];
    return events.map(event => replaceSummarySsePayload(block, event));
  };

  // Emit the residual buffer as a final part and close the still-open first
  // part. State survives until the terminal snapshot can reuse every part.
  const flushItem = (block: string, payload: Record<string, unknown>, state: PendingReasoning, fullRaw: string): string[] => {
    const output: string[] = [];
    if (!state.parts.length) {
      output.push(...emitPartZero(block, payload, state, fullRaw));
      output.push(...closePartZero(block, payload, state));
      return output;
    }
    appendTerminalSuffix(state, fullRaw);
    output.push(...closePartZero(block, payload, state));
    if (state.buffer.length > 0) {
      output.push(...emitPart(block, payload, state, state.buffer));
      state.buffer = "";
    }
    return output;
  };

  const closeForTerminal = (
    block: string,
    payload: Record<string, unknown>,
    state: PendingReasoning,
    fullRaw: string,
  ): string[] => fullRaw.length > 0 || state.buffer.length > 0 || state.parts.length > 0
    ? flushItem(block, payload, state, fullRaw || state.buffer)
    : closeEmptyPartZero(block, payload, state);

  const rewrite: SseBlockRewrite = (block) => {
    const source = sseDataPayload(block);
    if (source === null || source === "[DONE]") return [block];
    let payload: unknown;
    try {
      payload = JSON.parse(source);
    } catch {
      return [block];
    }
    if (!isPlainObject(payload)) return [block];

    if (
      payload.type === "response.reasoning_summary_part.added"
      || payload.type === "response.reasoning_summary_text.delta"
      || payload.type === "response.reasoning_summary_text.done"
      || payload.type === "response.reasoning_summary_part.done"
    ) {
      if (typeof payload.item_id === "string" && !nativeSummaryItems.has(payload.item_id)) {
        if (hasCommittedSyntheticSummary(payload.item_id)) return [];
        markNativeSummaryItem(payload.item_id);
      }
      return [block];
    }

    if (payload.type === "response.output_item.added") {
      if (
        isPlainObject(payload.item)
        && payload.item.type === "reasoning"
        && typeof payload.item.id === "string"
        && hasNonEmptySummary(payload.item)
      ) {
        if (!hasCommittedSyntheticSummary(payload.item.id)) {
          markNativeSummaryItem(payload.item.id);
        }
        return [block];
      }
    }

    if (payload.type === "response.reasoning_text.delta" && typeof payload.item_id === "string") {
      if (suppressedContentItems.has(payload.item_id)) return [];
      if (nativeSummaryItems.has(payload.item_id)) return [block];
      if (typeof payload.delta === "string") {
        if (closed.has(payload.item_id)) return [];
        const state = stateOf(payload.item_id);
        const sequenceNumber = payload.sequence_number;
        if (typeof sequenceNumber === "number" && Number.isInteger(sequenceNumber)) {
          if (!rememberSequenceNumber(state, sequenceNumber)) return [];
        }
        state.lastBlock = block;
        state.lastEvent = payload;
        state.buffer += payload.delta;
        if (!state.parts.length) {
          if (!titleReady(state.buffer)) return [];
          return emitPartZero(block, payload, state, state.buffer);
        }
        const sentenceCount = countSentences(state.buffer);
        const codePoints = Array.from(state.buffer).length;
        if (sentenceCount < SUMMARY_PART_SENTENCE_LIMIT && codePoints < SUMMARY_PART_CODEPOINT_LIMIT) return [];
        const cut = sentenceCount >= SUMMARY_PART_SENTENCE_LIMIT ? cutAtSentenceBoundary(state.buffer) : null;
        const sentenceBoundary = cut === null ? Number.POSITIVE_INFINITY : Array.from(cut).length;
        const splitAt = Math.min(sentenceBoundary, SUMMARY_PART_CODEPOINT_LIMIT);
        const emittedText = Array.from(state.buffer).slice(0, splitAt).join("");
        state.buffer = sliceCodePoints(state.buffer, splitAt);
        return [
          ...closePartZero(block, payload, state),
          ...emitPart(block, payload, state, emittedText),
        ];
      }
    }

    if (payload.type === "response.reasoning_text.done" && typeof payload.item_id === "string") {
      if (suppressedContentItems.has(payload.item_id)) return [];
      if (nativeSummaryItems.has(payload.item_id)) return [block];
      const state = pending.get(payload.item_id);
      const prior = closed.get(payload.item_id);
      if (!state && prior) return [];
      if (!state) {
        const rewritten = rewritePayload(payload, projectRawReasoningSummary);
        return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
      }
      const fullRaw = typeof payload.text === "string" ? payload.text : state.buffer;
      return closeForTerminal(block, payload, state, fullRaw);
    }

    if (payload.type === "response.content_part.added") {
      if (typeof payload.item_id === "string"
        && isPlainObject(payload.part)
        && payload.part.type === "reasoning_text") {
        if (suppressedContentItems.has(payload.item_id)) return [];
        if (nativeSummaryItems.has(payload.item_id)) return [block];
        if (closed.has(payload.item_id)) return [];
        const existing = pending.get(payload.item_id);
        if (existing?.partZeroAdded) return [];
        const state = stateOf(payload.item_id);
        state.lastBlock = block;
        state.lastEvent = payload;
        state.partZeroAdded = true;
      }
      const rewritten = rewritePayload(payload, projectRawReasoningSummary);
      return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
    }

    if (payload.type === "response.content_part.done") {
      if (typeof payload.item_id === "string") {
        if (
          suppressedContentItems.has(payload.item_id)
          && isPlainObject(payload.part)
          && payload.part.type === "reasoning_text"
        ) {
          return [];
        }
        if (nativeSummaryItems.has(payload.item_id)) return [block];
      }
      const state = typeof payload.item_id === "string" ? pending.get(payload.item_id) : undefined;
      const prior = typeof payload.item_id === "string" ? closed.get(payload.item_id) : undefined;
      if (!state && prior) return [];
      if (state) {
        state.lastBlock = block;
        state.lastEvent = payload;
        const partText = isPlainObject(payload.part) && typeof payload.part.text === "string"
          ? payload.part.text
          : "";
        appendTerminalSuffix(state, partText);
        if (!state.parts.length && state.buffer.length > 0) {
          return flushItem(block, payload, state, state.buffer);
        }
        if (state.parts.length) return closePartZero(block, payload, state);
        return closeEmptyPartZero(block, payload, state);
      }
      const rewritten = rewritePayload(payload, projectRawReasoningSummary);
      return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
    }

    if (payload.type === "response.failed" || payload.type === "response.incomplete") {
      const output: string[] = [];
      const response = isPlainObject(payload.response) ? payload.response : null;
      const terminalItems = response && Array.isArray(response.output)
        ? new Map(response.output.flatMap(item =>
            isPlainObject(item) && item.type === "reasoning" && typeof item.id === "string"
              ? [[item.id, item] as const]
              : []))
        : new Map<string, Record<string, unknown>>();
      for (const [itemId, state] of [...pending.entries()]) {
        if (nativeSummaryItems.has(itemId)) {
          releasePendingState(itemId, state);
          continue;
        }
        const terminalItem = terminalItems.get(itemId);
        if (terminalItem && hasNonEmptySummary(terminalItem) && !state.partZeroAdded) {
          markNativeSummaryItem(itemId);
          continue;
        }
        const anchor = state.lastEvent ?? { item_id: itemId, output_index: 0 };
        const terminalRaw = terminalItem ? reasoningTextOf(terminalItem) : "";
        output.push(...closeForTerminal(block, anchor, state, terminalRaw || state.buffer));
        closed.set(itemId, {
          parts: [...state.parts],
        });
      }
      releaseAllPendingStates();
      disposeOwnedTranslatorBudget();
      let terminalPayload: Record<string, unknown> = payload;
      const terminalResponse = isPlainObject(payload.response) ? payload.response : null;
      if (terminalResponse && Array.isArray(terminalResponse.output)) {
        let changed = false;
        const rewrittenItems = terminalResponse.output.map(item => {
          if (!isPlainObject(item) || item.type !== "reasoning") return item;
          if (typeof item.id !== "string") {
            const nextItem = reasoningItemToSummaryShape(item, projectRawReasoningSummary);
            if (nextItem !== item) changed = true;
            return nextItem;
          }
          if (nativeSummaryItems.has(item.id) || hasNonEmptySummary(item)) return item;
          const prior = closed.get(item.id);
          const nextItem = prior
            ? withPartsSummary(item, prior.parts)
            : reasoningItemToSummaryShape(item, projectRawReasoningSummary);
          if (nextItem !== item) changed = true;
          return nextItem;
        });
        if (changed) {
          terminalPayload = {
            ...payload,
            response: { ...terminalResponse, output: rewrittenItems },
          };
        }
      }
      output.push(terminalPayload === payload ? block : replaceSummarySsePayload(block, terminalPayload));
      return output;
    }

    if (payload.type === "response.completed") {
      const response = isPlainObject(payload.response) ? payload.response : null;
      if (response && Array.isArray(response.output)) {
        const output: string[] = [];
        let changed = false;
        const rewrittenItems = response.output.map(item => {
          if (!isPlainObject(item) || item.type !== "reasoning") return item;
          if (typeof item.id !== "string") {
            const nextItem = reasoningItemToSummaryShape(item, projectRawReasoningSummary);
            if (nextItem !== item) changed = true;
            return nextItem;
          }
          if (nativeSummaryItems.has(item.id)) {
            const pendingState = pending.get(item.id);
            if (pendingState) releasePendingState(item.id, pendingState);
            return item;
          }
          const state = pending.get(item.id);
          const prior = closed.get(item.id);
          if (hasNonEmptySummary(item)) {
            if (!state || !state.partZeroAdded) {
              markNativeSummaryItem(item.id);
              return item;
            }
            const anchor = state.lastEvent ?? { item_id: item.id, output_index: 0 };
            output.push(...closeForTerminal(block, anchor, state, reasoningTextOf(item) || state.buffer));
            releasePendingState(item.id, state);
            closed.set(item.id, { parts: [...state.parts] });
            return item;
          }
          if (!state) {
            const nextItem = prior
              ? withPartsSummary(item, prior.parts)
              : reasoningItemToSummaryShape(item, projectRawReasoningSummary);
            if (nextItem !== item) changed = true;
            return nextItem;
          }
          const anchor = state.lastEvent ?? { item_id: item.id, output_index: 0 };
          output.push(...closeForTerminal(block, anchor, state, reasoningTextOf(item) || state.buffer));
          releasePendingState(item.id, state);
          closed.set(item.id, {
            parts: [...state.parts],
          });
          const nextItem = withPartsSummary(item, state.parts);
          if (nextItem !== item) changed = true;
          return nextItem;
        });
        for (const [itemId, state] of [...pending.entries()]) {
          if (nativeSummaryItems.has(itemId)) {
            releasePendingState(itemId, state);
            continue;
          }
          const anchor = state.lastEvent ?? { item_id: itemId, output_index: 0 };
          output.push(...closeForTerminal(block, anchor, state, state.buffer));
          closed.set(itemId, {
            parts: [...state.parts],
          });
        }
        releaseAllPendingStates();
        disposeOwnedTranslatorBudget();
        if (changed) {
          const completedPayload = {
            ...payload,
            response: { ...response, output: rewrittenItems },
          };
          output.push(replaceSummarySsePayload(block, completedPayload));
          return output;
        }
        if (output.length > 0) {
          output.push(block);
          return output;
        }
        return [block];
      }
      if (pending.size > 0) {
        const output: string[] = [];
        for (const [itemId, state] of [...pending.entries()]) {
          if (nativeSummaryItems.has(itemId)) {
            releasePendingState(itemId, state);
            continue;
          }
          const anchor = state.lastEvent ?? { item_id: itemId, output_index: 0 };
          output.push(...closeForTerminal(block, anchor, state, state.buffer));
          closed.set(itemId, {
            parts: [...state.parts],
          });
        }
        releaseAllPendingStates();
        disposeOwnedTranslatorBudget();
        output.push(block);
        return output;
      }
      disposeOwnedTranslatorBudget();
      return [block];
    }

    if (payload.type === "response.output_item.done") {
      if (isPlainObject(payload.item) && payload.item.type === "reasoning" && typeof payload.item.id === "string") {
        const stateId = payload.item.id;
        if (nativeSummaryItems.has(stateId)) return [block];
        const state = pending.get(stateId);
        if (hasNonEmptySummary(payload.item)) {
          if (!state || !state.partZeroAdded) {
            markNativeSummaryItem(stateId);
            return [block];
          }
          const output: string[] = [];
          const anchor = state.lastEvent ?? { item_id: stateId, output_index: 0 };
          const terminalRaw = reasoningTextOf(payload.item);
          output.push(...closeForTerminal(block, anchor, state, terminalRaw || state.buffer));
          releasePendingState(stateId, state);
          if (pending.size === 0) disposeOwnedTranslatorBudget();
          closed.set(stateId, { parts: [...state.parts] });
          output.push(block);
          return output;
        }
        if (state) {
          const output: string[] = [];
          const anchor = state.lastEvent ?? { item_id: stateId, output_index: 0 };
          const terminalRaw = reasoningTextOf(payload.item);
          output.push(...closeForTerminal(block, anchor, state, terminalRaw || state.buffer));
          const rewritten = rewriteTerminalItems(payload, state.parts);
          releasePendingState(stateId, state);
          if (pending.size === 0) disposeOwnedTranslatorBudget();
          closed.set(stateId, {
            parts: [...state.parts],
          });
          output.push(rewritten === null ? block : replaceSummarySsePayload(block, rewritten));
          return output;
        }
      }
    }

    const rewritten = rewritePayload(payload, projectRawReasoningSummary);
    return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
  };

  rewrite.flush = () => {
    const output: string[] = [];
    for (const [itemId, state] of pending) {
      if (nativeSummaryItems.has(itemId)) continue;
      if (state.lastBlock && state.lastEvent && (state.parts.length > 0 || state.buffer.length > 0)) {
        output.push(...flushItem(state.lastBlock, state.lastEvent, state, state.buffer));
      } else if (state.lastBlock && state.lastEvent) {
        output.push(...closeEmptyPartZero(state.lastBlock, state.lastEvent, state));
      }
    }
    releaseAllPendingStates();
    disposeOwnedTranslatorBudget();
    closed.clear();
    nativeSummaryItems.clear();
    suppressedContentItems.clear();
    return output;
  };
  rewrite.dispose = () => {
    releaseAllPendingStates();
    disposeOwnedTranslatorBudget();
    closed.clear();
    nativeSummaryItems.clear();
    suppressedContentItems.clear();
  };
  return rewrite;
}

/**
 * Project a translated non-streaming response. Returns the same reference
 * when nothing changed.
 */
export function rewriteReasoningSummaryInJson(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const rewritten = rewritePayload(value);
  return rewritten !== null ? rewritten : value;
}

/** True when a request asks to project a content-channel reasoning trace. */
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

/**
 * Match routes whose translated output may use content-channel reasoning.
 */
export function routeUsesContentChannelReasoning(
  provider: { statelessResponses?: boolean; preserveReasoningContentModels?: string[] },
  modelId: string,
): boolean {
  if (provider.statelessResponses === true) return true;
  const preserved = provider.preserveReasoningContentModels;
  const normalizedModelId = modelId.toLowerCase();
  return Array.isArray(preserved)
    && preserved.some(id => id.toLowerCase() === normalizedModelId);
}
