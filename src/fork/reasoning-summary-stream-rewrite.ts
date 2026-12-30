import { createTranslatorBudget, type TranslatorBudget } from "../lib/translator-budget";
import { sseDataPayload, type SseBlockRewrite } from "../server/sse-payload-rewrite";
import {
  SUMMARY_PART_CODEPOINT_LIMIT,
  SUMMARY_PART_SENTENCE_LIMIT,
  countSentences,
  cutAtSentenceBoundary,
  hasNonEmptySummary,
  isPlainObject,
  projectRawReasoningSummary,
  reasoningItemToSummaryShape,
  reasoningTextOf,
  replaceSummarySsePayload,
  rewritePayload,
  rewriteTerminalItems,
  sliceCodePoints,
  titleReady,
  withPartsSummary,
} from "../server/responses-reasoning-summary-rewrite";

const SEEN_SEQUENCE_NUMBER_RETAINED_BYTES = 32;

type PendingReasoning = {
  parts: string[];
  buffer: string;
  partZeroAdded: boolean;
  partZeroTextDone: boolean;
  partZeroDone: boolean;
  seenSequenceNumbers: Set<number>;
  sequenceIdentityBytes: number;
  lastBlock?: string;
  lastEvent?: Record<string, unknown>;
};

type ClosedReasoning = { parts: string[] };

type StreamContext = {
  translatorBudget?: TranslatorBudget;
  ownedTranslatorBudget?: TranslatorBudget;
  pending: Map<string, PendingReasoning>;
  closed: Map<string, ClosedReasoning>;
  nativeSummaryItems: Set<string>;
  suppressedContentItems: Set<string>;
};

function streamedRaw(state: PendingReasoning): string {
  if (!state.parts.length) return state.buffer;
  const first = state.parts[0]!;
  const marker = "\n\n";
  const split = first.indexOf(marker);
  const rawFirst = split >= 0 ? first.slice(split + marker.length) : first;
  return rawFirst + state.parts.slice(1).join("") + state.buffer;
}

function appendTerminalSuffix(state: PendingReasoning, fullRaw: string): void {
  const seen = streamedRaw(state);
  if (fullRaw.length > seen.length && fullRaw.startsWith(seen)) state.buffer += fullRaw.slice(seen.length);
}

function stateOf(ctx: StreamContext, itemId: string): PendingReasoning {
  let state = ctx.pending.get(itemId);
  if (!state) {
    state = {
      parts: [], buffer: "", partZeroAdded: false, partZeroTextDone: false, partZeroDone: false,
      seenSequenceNumbers: new Set(), sequenceIdentityBytes: 0,
    };
    ctx.pending.set(itemId, state);
  }
  return state;
}

function releaseSequenceIdentities(ctx: StreamContext, state: PendingReasoning): void {
  if (state.sequenceIdentityBytes > 0) {
    (ctx.translatorBudget ?? ctx.ownedTranslatorBudget)?.releaseRetained(state.sequenceIdentityBytes, { kind: "item_ids" });
    state.sequenceIdentityBytes = 0;
  }
  state.seenSequenceNumbers.clear();
}

function releasePendingState(ctx: StreamContext, itemId: string, state: PendingReasoning): void {
  ctx.pending.delete(itemId);
  releaseSequenceIdentities(ctx, state);
}

function releaseAllPendingStates(ctx: StreamContext): void {
  for (const state of ctx.pending.values()) releaseSequenceIdentities(ctx, state);
  ctx.pending.clear();
}

function disposeOwnedTranslatorBudget(ctx: StreamContext): void {
  ctx.ownedTranslatorBudget?.dispose();
  ctx.ownedTranslatorBudget = undefined;
}

function hasCommittedSyntheticSummary(ctx: StreamContext, itemId: string): boolean {
  return Boolean(ctx.pending.get(itemId)?.partZeroAdded || ctx.closed.has(itemId));
}

function markNativeSummaryItem(ctx: StreamContext, itemId: string): void {
  ctx.nativeSummaryItems.add(itemId);
  const state = ctx.pending.get(itemId);
  if (!state) return;
  ctx.suppressedContentItems.add(itemId);
  releasePendingState(ctx, itemId, state);
  if (ctx.pending.size === 0) disposeOwnedTranslatorBudget(ctx);
}

function rememberSequenceNumber(ctx: StreamContext, state: PendingReasoning, sequenceNumber: number): boolean {
  if (state.seenSequenceNumbers.has(sequenceNumber)) return false;
  const budget = ctx.translatorBudget ?? (ctx.ownedTranslatorBudget ??= createTranslatorBudget());
  budget.chargeRetained(SEEN_SEQUENCE_NUMBER_RETAINED_BYTES, { kind: "item_ids" });
  state.seenSequenceNumbers.add(sequenceNumber);
  state.sequenceIdentityBytes += SEEN_SEQUENCE_NUMBER_RETAINED_BYTES;
  return true;
}

function ensurePartZeroAdded(block: string, payload: Record<string, unknown>, state: PendingReasoning): string[] {
  if (state.partZeroAdded) return [];
  state.partZeroAdded = true;
  return [replaceSummarySsePayload(block, {
    type: "response.reasoning_summary_part.added", item_id: payload.item_id,
    output_index: payload.output_index, summary_index: 0, part: { type: "summary_text", text: "" },
  })];
}

function closePartZero(block: string, payload: Record<string, unknown>, state: PendingReasoning): string[] {
  if (!state.parts.length) return [];
  const text = state.parts[0]!;
  const output: string[] = [];
  if (!state.partZeroTextDone) {
    state.partZeroTextDone = true;
    output.push(replaceSummarySsePayload(block, {
      type: "response.reasoning_summary_text.done", item_id: payload.item_id,
      output_index: payload.output_index, summary_index: 0, text,
    }));
  }
  if (!state.partZeroDone) {
    state.partZeroDone = true;
    output.push(replaceSummarySsePayload(block, {
      type: "response.reasoning_summary_part.done", item_id: payload.item_id,
      output_index: payload.output_index, summary_index: 0, part: { type: "summary_text", text },
    }));
  }
  return output;
}

function closeEmptyPartZero(block: string, payload: Record<string, unknown>, state: PendingReasoning): string[] {
  if (!state.partZeroAdded || state.partZeroDone) return [];
  state.partZeroDone = true;
  return [replaceSummarySsePayload(block, {
    type: "response.reasoning_summary_part.done", item_id: payload.item_id,
    output_index: payload.output_index, summary_index: 0, part: { type: "summary_text", text: "" },
  })];
}

function emitPartZero(block: string, payload: Record<string, unknown>, state: PendingReasoning, raw: string): string[] {
  if (state.parts.length) return [];
  const projected = projectRawReasoningSummary(raw);
  state.parts.push(projected);
  state.buffer = "";
  return [
    ...ensurePartZeroAdded(block, payload, state),
    replaceSummarySsePayload(block, {
      type: "response.reasoning_summary_text.delta", item_id: payload.item_id,
      output_index: payload.output_index, summary_index: 0, delta: projected,
    }),
  ];
}

function emitPart(block: string, payload: Record<string, unknown>, state: PendingReasoning, text: string): string[] {
  state.parts.push(text);
  const summaryIndex = state.parts.length - 1;
  return [
    { type: "response.reasoning_summary_part.added", item_id: payload.item_id, output_index: payload.output_index, summary_index: summaryIndex, part: { type: "summary_text", text: "" } },
    { type: "response.reasoning_summary_text.delta", item_id: payload.item_id, output_index: payload.output_index, summary_index: summaryIndex, delta: text },
    { type: "response.reasoning_summary_text.done", item_id: payload.item_id, output_index: payload.output_index, summary_index: summaryIndex, text },
    { type: "response.reasoning_summary_part.done", item_id: payload.item_id, output_index: payload.output_index, summary_index: summaryIndex, part: { type: "summary_text", text } },
  ].map(event => replaceSummarySsePayload(block, event));
}

function flushItem(block: string, payload: Record<string, unknown>, state: PendingReasoning, fullRaw: string): string[] {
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
}

function closeForTerminal(block: string, payload: Record<string, unknown>, state: PendingReasoning, fullRaw: string): string[] {
  return fullRaw.length > 0 || state.buffer.length > 0 || state.parts.length > 0
    ? flushItem(block, payload, state, fullRaw || state.buffer)
    : closeEmptyPartZero(block, payload, state);
}

function handleReasoningTextDelta(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] | undefined {
  if (typeof payload.item_id !== "string") return undefined;
  if (ctx.suppressedContentItems.has(payload.item_id)) return [];
  if (ctx.nativeSummaryItems.has(payload.item_id)) return [block];
  if (typeof payload.delta !== "string") return undefined;
  if (ctx.closed.has(payload.item_id)) return [];
  const state = stateOf(ctx, payload.item_id);
  const sequenceNumber = payload.sequence_number;
  if (typeof sequenceNumber === "number" && Number.isInteger(sequenceNumber) && !rememberSequenceNumber(ctx, state, sequenceNumber)) {
    return [];
  }
  state.lastBlock = block;
  state.lastEvent = payload;
  state.buffer += payload.delta;
  if (!state.parts.length) return titleReady(state.buffer) ? emitPartZero(block, payload, state, state.buffer) : [];
  const sentenceCount = countSentences(state.buffer);
  const codePoints = Array.from(state.buffer).length;
  if (sentenceCount < SUMMARY_PART_SENTENCE_LIMIT && codePoints < SUMMARY_PART_CODEPOINT_LIMIT) return [];
  const cut = sentenceCount >= SUMMARY_PART_SENTENCE_LIMIT ? cutAtSentenceBoundary(state.buffer) : null;
  const splitAt = Math.min(cut === null ? Number.POSITIVE_INFINITY : Array.from(cut).length, SUMMARY_PART_CODEPOINT_LIMIT);
  const emittedText = Array.from(state.buffer).slice(0, splitAt).join("");
  state.buffer = sliceCodePoints(state.buffer, splitAt);
  return [...closePartZero(block, payload, state), ...emitPart(block, payload, state, emittedText)];
}

function handleContentPartDone(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] {
  if (typeof payload.item_id === "string") {
    if (ctx.suppressedContentItems.has(payload.item_id) && isPlainObject(payload.part) && payload.part.type === "reasoning_text") return [];
    if (ctx.nativeSummaryItems.has(payload.item_id)) return [block];
  }
  const state = typeof payload.item_id === "string" ? ctx.pending.get(payload.item_id) : undefined;
  const prior = typeof payload.item_id === "string" ? ctx.closed.get(payload.item_id) : undefined;
  if (!state && prior) return [];
  if (state) {
    state.lastBlock = block;
    state.lastEvent = payload;
    appendTerminalSuffix(state, isPlainObject(payload.part) && typeof payload.part.text === "string" ? payload.part.text : "");
    if (!state.parts.length && state.buffer.length > 0) return flushItem(block, payload, state, state.buffer);
    return state.parts.length ? closePartZero(block, payload, state) : closeEmptyPartZero(block, payload, state);
  }
  const rewritten = rewritePayload(payload, projectRawReasoningSummary);
  return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
}

function handleFailedOrIncompleteEvent(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] {
  const output: string[] = [];
  const response = isPlainObject(payload.response) ? payload.response : null;
  const terminalItems = response && Array.isArray(response.output)
    ? new Map(response.output.flatMap(item =>
      isPlainObject(item) && item.type === "reasoning" && typeof item.id === "string" ? [[item.id, item] as const] : []))
    : new Map<string, Record<string, unknown>>();
  for (const [itemId, state] of [...ctx.pending.entries()]) {
    if (ctx.nativeSummaryItems.has(itemId)) { releasePendingState(ctx, itemId, state); continue; }
    const terminalItem = terminalItems.get(itemId);
    if (terminalItem && hasNonEmptySummary(terminalItem) && !state.partZeroAdded) { markNativeSummaryItem(ctx, itemId); continue; }
    const anchor = state.lastEvent ?? { item_id: itemId, output_index: 0 };
    output.push(...closeForTerminal(block, anchor, state, (terminalItem ? reasoningTextOf(terminalItem) : "") || state.buffer));
    ctx.closed.set(itemId, { parts: [...state.parts] });
  }
  releaseAllPendingStates(ctx);
  disposeOwnedTranslatorBudget(ctx);
  let terminalPayload: Record<string, unknown> = payload;
  if (response && Array.isArray(response.output)) {
    let changed = false;
    const rewrittenItems = response.output.map(item => {
      if (!isPlainObject(item) || item.type !== "reasoning") return item;
      if (typeof item.id !== "string") {
        const nextItem = reasoningItemToSummaryShape(item, projectRawReasoningSummary);
        if (nextItem !== item) changed = true;
        return nextItem;
      }
      if (ctx.nativeSummaryItems.has(item.id) || hasNonEmptySummary(item)) return item;
      const prior = ctx.closed.get(item.id);
      const nextItem = prior ? withPartsSummary(item, prior.parts) : reasoningItemToSummaryShape(item, projectRawReasoningSummary);
      if (nextItem !== item) changed = true;
      return nextItem;
    });
    if (changed) terminalPayload = { ...payload, response: { ...response, output: rewrittenItems } };
  }
  output.push(terminalPayload === payload ? block : replaceSummarySsePayload(block, terminalPayload));
  return output;
}

function flushRemainingPendingForTerminal(ctx: StreamContext, block: string, output: string[]): void {
  for (const [itemId, state] of [...ctx.pending.entries()]) {
    if (ctx.nativeSummaryItems.has(itemId)) { releasePendingState(ctx, itemId, state); continue; }
    const anchor = state.lastEvent ?? { item_id: itemId, output_index: 0 };
    output.push(...closeForTerminal(block, anchor, state, state.buffer));
    ctx.closed.set(itemId, { parts: [...state.parts] });
  }
  releaseAllPendingStates(ctx);
  disposeOwnedTranslatorBudget(ctx);
}

function handleCompletedEvent(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] {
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
      if (ctx.nativeSummaryItems.has(item.id)) {
        const pendingState = ctx.pending.get(item.id);
        if (pendingState) releasePendingState(ctx, item.id, pendingState);
        return item;
      }
      const state = ctx.pending.get(item.id);
      const prior = ctx.closed.get(item.id);
      if (hasNonEmptySummary(item)) {
        if (!state || !state.partZeroAdded) { markNativeSummaryItem(ctx, item.id); return item; }
        output.push(...closeForTerminal(block, state.lastEvent ?? { item_id: item.id, output_index: 0 }, state, reasoningTextOf(item) || state.buffer));
        releasePendingState(ctx, item.id, state);
        ctx.closed.set(item.id, { parts: [...state.parts] });
        return item;
      }
      if (!state) {
        const nextItem = prior ? withPartsSummary(item, prior.parts) : reasoningItemToSummaryShape(item, projectRawReasoningSummary);
        if (nextItem !== item) changed = true;
        return nextItem;
      }
      output.push(...closeForTerminal(block, state.lastEvent ?? { item_id: item.id, output_index: 0 }, state, reasoningTextOf(item) || state.buffer));
      releasePendingState(ctx, item.id, state);
      ctx.closed.set(item.id, { parts: [...state.parts] });
      const nextItem = withPartsSummary(item, state.parts);
      if (nextItem !== item) changed = true;
      return nextItem;
    });
    flushRemainingPendingForTerminal(ctx, block, output);
    if (changed) {
      output.push(replaceSummarySsePayload(block, { ...payload, response: { ...response, output: rewrittenItems } }));
      return output;
    }
    if (output.length > 0) { output.push(block); return output; }
    return [block];
  }
  if (ctx.pending.size > 0) {
    const output: string[] = [];
    flushRemainingPendingForTerminal(ctx, block, output);
    output.push(block);
    return output;
  }
  disposeOwnedTranslatorBudget(ctx);
  return [block];
}

function handleOutputItemDone(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] | undefined {
  if (!isPlainObject(payload.item) || payload.item.type !== "reasoning" || typeof payload.item.id !== "string") return undefined;
  const stateId = payload.item.id;
  if (ctx.nativeSummaryItems.has(stateId)) return [block];
  const state = ctx.pending.get(stateId);
  if (hasNonEmptySummary(payload.item)) {
    if (!state || !state.partZeroAdded) { markNativeSummaryItem(ctx, stateId); return [block]; }
    const output = closeForTerminal(block, state.lastEvent ?? { item_id: stateId, output_index: 0 }, state, reasoningTextOf(payload.item) || state.buffer);
    releasePendingState(ctx, stateId, state);
    if (ctx.pending.size === 0) disposeOwnedTranslatorBudget(ctx);
    ctx.closed.set(stateId, { parts: [...state.parts] });
    return [...output, block];
  }
  if (!state) return undefined;
  const output = closeForTerminal(block, state.lastEvent ?? { item_id: stateId, output_index: 0 }, state, reasoningTextOf(payload.item) || state.buffer);
  const rewritten = rewriteTerminalItems(payload, state.parts);
  releasePendingState(ctx, stateId, state);
  if (ctx.pending.size === 0) disposeOwnedTranslatorBudget(ctx);
  ctx.closed.set(stateId, { parts: [...state.parts] });
  return [...output, rewritten === null ? block : replaceSummarySsePayload(block, rewritten)];
}

function handleReasoningTextDone(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] | undefined {
  if (typeof payload.item_id !== "string") return undefined;
  if (ctx.suppressedContentItems.has(payload.item_id)) return [];
  if (ctx.nativeSummaryItems.has(payload.item_id)) return [block];
  const state = ctx.pending.get(payload.item_id);
  if (!state && ctx.closed.has(payload.item_id)) return [];
  if (state) return closeForTerminal(block, payload, state, typeof payload.text === "string" ? payload.text : state.buffer);
  return undefined;
}

function handleContentPartAdded(ctx: StreamContext, block: string, payload: Record<string, unknown>): readonly string[] | undefined {
  if (typeof payload.item_id !== "string" || !isPlainObject(payload.part) || payload.part.type !== "reasoning_text") return undefined;
  if (ctx.suppressedContentItems.has(payload.item_id) || ctx.closed.has(payload.item_id)) return [];
  if (ctx.nativeSummaryItems.has(payload.item_id)) return [block];
  if (ctx.pending.get(payload.item_id)?.partZeroAdded) return [];
  const state = stateOf(ctx, payload.item_id);
  state.lastBlock = block;
  state.lastEvent = payload;
  state.partZeroAdded = true;
  return undefined;
}

function rewriteSummaryBlock(ctx: StreamContext, block: string): readonly string[] {
  const source = sseDataPayload(block);
  if (source === null || source === "[DONE]") return [block];
  let payload: unknown;
  try { payload = JSON.parse(source); } catch { return [block]; }
  if (!isPlainObject(payload)) return [block];
  if (payload.type === "response.reasoning_summary_part.added" || payload.type === "response.reasoning_summary_text.delta"
    || payload.type === "response.reasoning_summary_text.done" || payload.type === "response.reasoning_summary_part.done") {
    if (typeof payload.item_id === "string" && !ctx.nativeSummaryItems.has(payload.item_id)) {
      if (hasCommittedSyntheticSummary(ctx, payload.item_id)) return [];
      markNativeSummaryItem(ctx, payload.item_id);
    }
    return [block];
  }
  if (payload.type === "response.output_item.added" && isPlainObject(payload.item) && payload.item.type === "reasoning"
    && typeof payload.item.id === "string" && hasNonEmptySummary(payload.item)) {
    if (!hasCommittedSyntheticSummary(ctx, payload.item.id)) markNativeSummaryItem(ctx, payload.item.id);
    return [block];
  }
  if (payload.type === "response.reasoning_text.delta") {
    const handled = handleReasoningTextDelta(ctx, block, payload);
    if (handled !== undefined) return handled;
  }
  if (payload.type === "response.reasoning_text.done") {
    const handled = handleReasoningTextDone(ctx, block, payload);
    if (handled !== undefined) return handled;
  }
  if (payload.type === "response.content_part.added") {
    const handled = handleContentPartAdded(ctx, block, payload);
    if (handled !== undefined) return handled;
  }
  if (payload.type === "response.content_part.done") return handleContentPartDone(ctx, block, payload);
  if (payload.type === "response.failed" || payload.type === "response.incomplete") return handleFailedOrIncompleteEvent(ctx, block, payload);
  if (payload.type === "response.completed") return handleCompletedEvent(ctx, block, payload);
  if (payload.type === "response.output_item.done") {
    const handled = handleOutputItemDone(ctx, block, payload);
    if (handled !== undefined) return handled;
  }
  const rewritten = rewritePayload(payload, projectRawReasoningSummary);
  return rewritten === null ? [block] : [replaceSummarySsePayload(block, rewritten)];
}

export function createReasoningSummaryChannelBlockRewrite(options?: { translatorBudget?: TranslatorBudget }): SseBlockRewrite {
  const ctx: StreamContext = {
    translatorBudget: options?.translatorBudget,
    pending: new Map(), closed: new Map(), nativeSummaryItems: new Set(), suppressedContentItems: new Set(),
  };
  const clearAll = () => {
    releaseAllPendingStates(ctx);
    disposeOwnedTranslatorBudget(ctx);
    ctx.closed.clear();
    ctx.nativeSummaryItems.clear();
    ctx.suppressedContentItems.clear();
  };
  const rewrite: SseBlockRewrite = block => rewriteSummaryBlock(ctx, block);
  rewrite.flush = () => {
    const output: string[] = [];
    for (const [itemId, state] of ctx.pending) {
      if (ctx.nativeSummaryItems.has(itemId) || !state.lastBlock || !state.lastEvent) continue;
      output.push(...(state.parts.length > 0 || state.buffer.length > 0
        ? flushItem(state.lastBlock, state.lastEvent, state, state.buffer)
        : closeEmptyPartZero(state.lastBlock, state.lastEvent, state)));
    }
    clearAll();
    return output;
  };
  rewrite.dispose = clearAll;
  return rewrite;
}
