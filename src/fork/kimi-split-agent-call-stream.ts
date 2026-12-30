import { formatErrorResponse } from "../bridge";
import { markProxyError } from "../lib/client-error-body";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { applyTerminalRefusalClientHeaders, markResponseNonReplayable } from "../lib/upstream-retry";
import type { FunctionCallRepairSchema, FunctionCallRepairSchemas } from "../responses/function-call-compat";
import { replaceSseDataPayload, sseDataPayload, type SseBlockRewrite } from "../server/sse-payload-rewrite";
import type { OcxProviderConfig } from "../types";
import { KIMI_PLAINTEXT_AGENT_ERROR_CODE } from "./spawn-agent-compat";
import {
  KIMI_SPLIT_MAX_ITEMS,
  anonymousSplitCall,
  anonymousSplitIdentity,
  bareEmptyAssistant,
  bareEmptyAssistantPreview,
  bareEmptyTextPart,
  completedSplitRecord,
  declaredKimiSplitSchema,
  isKimiSplitAgentRoute,
  isKimiSplitRecord,
  isKimiSplitTarget,
  splitOutput,
  validWaitValue,
  type KimiSplitRecord,
  type SplitResult,
} from "./kimi-split-agent-call";

const FAILURE_MESSAGE = "The upstream split a collaboration tool call into incomplete items. Retry the request to generate the complete tool call.";
type PendingCall = { id: string; callId: string; index: number; state: "pending" | "complete" | "incomplete" };
type PreviewEntry = { added?: string; delta?: string; deltaBytes?: number; argumentsDone?: string };
type PendingPreview = { direct: number; added: number; total: number; seen: boolean; done: boolean; addedSeen: boolean };

type StreamRepairState = {
  resolve: (name: string) => FunctionCallRepairSchema | undefined;
  budget?: TranslatorBudget;
  onRefusal?: () => void;
  buffered: string[];
  bytes: number;
  candidates: PendingCall[];
  failed: boolean;
};

function releaseStreamBlocks(state: StreamRepairState): string[] {
  state.budget?.releaseRetained(state.bytes, { kind: "retained_collectors" });
  state.bytes = 0;
  const blocks = state.buffered;
  state.buffered = [];
  return blocks;
}

function chargeRetainedBytes(state: StreamRepairState, size: number): void {
  if (state.bytes + size > TRANSLATOR_MAX_TURN_BYTES) {
    throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
  }
  state.budget?.chargeRetained(size, { kind: "retained_collectors" });
  state.bytes += size;
}

function retainStreamBlock(state: StreamRepairState, block: string): void {
  chargeRetainedBytes(state, 64 + Buffer.byteLength(block, "utf8"));
  state.buffered.push(block);
}

function refuseStream(state: StreamRepairState, newline: string): readonly string[] {
  releaseStreamBlocks(state);
  state.candidates = [];
  state.failed = true;
  state.onRefusal?.();
  const error = { type: "upstream_error", code: KIMI_PLAINTEXT_AGENT_ERROR_CODE, message: FAILURE_MESSAGE, retryable: false };
  return [`event: response.failed${newline}data: ${JSON.stringify({ type: "response.failed", replayUnsafe: true, response: { status: "failed", error, last_error: error } })}`, "data: [DONE]"];
}

function validateArtifactEvent(
  payload: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  index: number,
  id: string | undefined,
  result: SplitResult,
  seenArtifacts: Set<number>,
): boolean {
  if (id !== result.artifacts.get(index)) return false;
  if ((payload.type === "response.output_text.delta" || payload.type === "response.output_text.done")
    && payload.logprobs !== undefined && (!Array.isArray(payload.logprobs) || payload.logprobs.length > 0)) return false;
  if (payload.type === "response.output_item.added") return bareEmptyAssistantPreview(item);
  if (payload.type === "response.output_item.done") {
    if (!bareEmptyAssistant(item, new Set()) || seenArtifacts.has(index)) return false;
    seenArtifacts.add(index);
    return true;
  }
  if (payload.type === "response.content_part.added" || payload.type === "response.content_part.done") {
    return payload.part === undefined || bareEmptyTextPart(payload.part);
  }
  if (payload.type === "response.output_text.delta") return payload.delta === "";
  if (payload.type === "response.output_text.done") return payload.text === undefined || payload.text === "";
  return false;
}

function recordTrackedPreview(
  state: StreamRepairState,
  payload: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  index: number,
  id: string | undefined,
  expectedId: string,
  previews: Map<number, PreviewEntry>,
): boolean {
  if (id !== expectedId) return false;
  const preview = previews.get(index) ?? {};
  if (payload.type === "response.output_item.added") {
    if (!item || preview.added !== undefined || (item.arguments !== undefined && typeof item.arguments !== "string")) return false;
    preview.added = typeof item.arguments === "string" ? item.arguments : "";
  }
  if (payload.type === "response.function_call_arguments.delta") {
    if (typeof payload.delta !== "string") return false;
    const size = Buffer.byteLength(payload.delta, "utf8");
    preview.deltaBytes = (preview.deltaBytes ?? 0) + size;
    if (preview.deltaBytes > TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) return false;
    chargeRetainedBytes(state, size);
    preview.delta = (preview.delta ?? "") + payload.delta;
  }
  if (payload.type === "response.function_call_arguments.done") {
    if (preview.argumentsDone !== undefined || typeof payload.arguments !== "string") return false;
    preview.argumentsDone = payload.arguments;
  }
  previews.set(index, preview);
  return true;
}

function validateFragmentEvent(
  payload: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  index: number,
  id: string | undefined,
  result: SplitResult,
  seen: Map<number, string>,
): boolean {
  const fragment = result.fragments.get(index)!;
  if (id !== fragment.id) return false;
  if (payload.type === "response.output_item.added" && !anonymousSplitIdentity(item)) return false;
  if (payload.type === "response.output_item.done" && !anonymousSplitCall(item)) return false;
  if (payload.type === "response.function_call_arguments.done" && payload.arguments !== fragment.argumentsText) return false;
  if (payload.type === "response.output_item.done") {
    if (!item || !completedSplitRecord(item) || item.arguments !== fragment.argumentsText || seen.has(index)) return false;
    seen.set(index, fragment.id);
  }
  return true;
}

function rewriteRootEventPayload(
  payload: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  result: SplitResult,
  root: PendingCall,
  rootDeltaState: { seen: boolean },
): { action: "skip" } | { action: "invalid" } | { action: "emit"; next: KimiSplitRecord } {
  if ((payload.type === "response.output_item.added" || payload.type === "response.output_item.done")
    && (!isKimiSplitTarget(item) || item.call_id !== root.callId || item.name !== result.root.name)) {
    return { action: "invalid" };
  }
  let next = payload;
  if (payload.type === "response.output_item.added" && item) next = { ...next, item: { ...item, arguments: "" } };
  if (payload.type === "response.output_item.done" && item) {
    if (!completedSplitRecord(item) || item.arguments !== result.root.arguments) return { action: "invalid" };
    next = { ...next, item: { ...item, arguments: result.argumentsText } };
  }
  if (payload.type === "response.function_call_arguments.done") {
    if (payload.arguments !== result.root.arguments) return { action: "invalid" };
    next = { ...next, arguments: result.argumentsText };
  }
  if (payload.type === "response.function_call_arguments.delta") {
    if (rootDeltaState.seen) return { action: "skip" };
    rootDeltaState.seen = true;
    next = { ...next, delta: result.argumentsText };
  }
  return { action: "emit", next };
}

function validateDoneSnapshotMatches(payload: KimiSplitRecord, item: KimiSplitRecord, index: number | undefined, original: readonly unknown[]): boolean {
  if (index === undefined || !Number.isSafeInteger(index) || index < 0) return false;
  const snapshot = original[index];
  return isKimiSplitRecord(snapshot) && snapshot.type === "function_call" && completedSplitRecord(item) && completedSplitRecord(snapshot)
    && item.id === snapshot.id && (item.name ?? "") === (snapshot.name ?? "")
    && (item.namespace ?? "") === (snapshot.namespace ?? "") && (item.call_id ?? "") === (snapshot.call_id ?? "")
    && item.arguments === snapshot.arguments;
}

type SplitProjectionTracking = {
  seen: Map<number, string>;
  seenArtifacts: Set<number>;
  previews: Map<number, PreviewEntry>;
  rootDeltaState: { seen: boolean };
};

function hasConflictingSplitIdentifier(
  payload: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  index: number | undefined,
  id: string | undefined,
  result: SplitResult,
  root: PendingCall,
): boolean {
  if (typeof payload.item_id === "string" && typeof item?.id === "string" && payload.item_id !== item.id) return true;
  if (item?.type === "function_call" && index !== result.rootIndex && item.call_id === root.callId) return true;
  return payload.type === "response.output_item.done"
    && item?.type === "function_call"
    && !validateDoneSnapshotMatches(payload, item, index, result.original);
}

function projectSingleSplitBlock(
  state: StreamRepairState,
  block: string,
  result: SplitResult,
  root: PendingCall,
  tracking: SplitProjectionTracking,
): { action: "invalid" } | { action: "skip" } | { action: "emit"; block: string } {
  const data = sseDataPayload(block);
  if (data === null || data === "[DONE]") return { action: "emit", block };
  let payload: unknown;
  try { payload = JSON.parse(data); } catch { return { action: "invalid" }; }
  if (!isKimiSplitRecord(payload)) return { action: "invalid" };
  const index = typeof payload.output_index === "number" ? payload.output_index : undefined;
  const item = isKimiSplitRecord(payload.item) ? payload.item : undefined;
  const id = typeof payload.item_id === "string" ? payload.item_id : typeof item?.id === "string" ? item.id : undefined;
  if (hasConflictingSplitIdentifier(payload, item, index, id, result, root)) return { action: "invalid" };
  if (index !== undefined && result.artifacts.has(index)) {
    return validateArtifactEvent(payload, item, index, id, result, tracking.seenArtifacts) ? { action: "skip" } : { action: "invalid" };
  }
  if (index !== undefined && (index === result.rootIndex || result.fragments.has(index))) {
    const expectedId = index === result.rootIndex ? root.id : result.fragments.get(index)!.id;
    if (!recordTrackedPreview(state, payload, item, index, id, expectedId, tracking.previews)) return { action: "invalid" };
  }
  if (index !== undefined && result.fragments.has(index)) {
    return validateFragmentEvent(payload, item, index, id, result, tracking.seen) ? { action: "skip" } : { action: "invalid" };
  }
  if (id && ([...result.fragments.values()].some(fragment => fragment.id === id) || [...result.artifacts.values()].includes(id))) {
    return { action: "invalid" };
  }
  if (id === root.id && index !== result.rootIndex) return { action: "invalid" };
  let next: KimiSplitRecord = index !== undefined
    ? { ...payload, output_index: index - [...result.fragments.keys(), ...result.artifacts.keys()].filter(slot => slot < index).length }
    : payload;
  if (index === result.rootIndex && id === root.id) {
    const rootUpdate = rewriteRootEventPayload(next, item, result, root, tracking.rootDeltaState);
    if (rootUpdate.action !== "emit") return rootUpdate;
    next = rootUpdate.next;
  }
  if ((payload.type === "response.completed" || payload.type === "response.done") && isKimiSplitRecord(payload.response)) {
    next = { ...next, response: result.value };
  }
  if (next === payload) return { action: "emit", block };
  const rewritten = replaceSseDataPayload(block, JSON.stringify(next));
  chargeRetainedBytes(state, Buffer.byteLength(rewritten, "utf8"));
  return { action: "emit", block: rewritten };
}

function validateSplitPreviews(
  result: SplitResult,
  root: PendingCall,
  seen: ReadonlyMap<number, string>,
  previews: ReadonlyMap<number, PreviewEntry>,
): boolean {
  const output = (result.value as KimiSplitRecord).output as unknown[];
  if (seen.size !== result.fragments.size || output[result.rootIndex] === undefined
    || result.root.id !== root.id || result.root.call_id !== root.callId) return false;
  const expectedEntries: Array<readonly [number, string]> = [
    [result.rootIndex, result.root.arguments as string],
    ...[...result.fragments].map(([slot, fragment]) => [slot, fragment.argumentsText] as const),
  ];
  return expectedEntries.every(([index, expected]) => {
    const preview = previews.get(index);
    return preview !== undefined && preview.added !== undefined
      && (!preview.added || expected.startsWith(preview.added))
      && (preview.argumentsDone === undefined || preview.argumentsDone === expected)
      && (preview.delta === undefined || preview.delta === expected || (preview.added ?? "") + preview.delta === expected);
  });
}

function projectBufferedSplitBlocks(state: StreamRepairState, result: SplitResult, root: PendingCall): string[] | undefined {
  const tracking: SplitProjectionTracking = { seen: new Map(), seenArtifacts: new Set(), previews: new Map(), rootDeltaState: { seen: false } };
  const out: string[] = [];
  for (const block of state.buffered) {
    const projected = projectSingleSplitBlock(state, block, result, root, tracking);
    if (projected.action === "invalid") return undefined;
    if (projected.action === "emit") out.push(projected.block);
  }
  return validateSplitPreviews(result, root, tracking.seen, tracking.previews) ? out : undefined;
}

function checkPendingFunctionPreviewBlock(
  frame: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  output: readonly unknown[],
  incompleteCount: number,
  pending: readonly PendingCall[],
  previews: Map<number, PendingPreview>,
): boolean {
  const index = frame.output_index;
  if (incompleteCount > 0 && !pending.some(call => call.index === index)) {
    if (pending.some(call => call.id === frame.item_id || call.id === item?.id)
      || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
    const other = output[index];
    if (!isKimiSplitRecord(other) || other.type !== "function_call" || typeof other.id !== "string"
      || (item && item.id !== other.id) || (typeof frame.item_id === "string" && frame.item_id !== other.id)) return false;
    return (frame.type !== "response.function_call_arguments.delta" && frame.type !== "response.function_call_arguments.done")
      || frame.item_id === other.id;
  }
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
  const snapshot = output[index];
  if (!isKimiSplitRecord(snapshot) || snapshot.type !== "function_call" || typeof snapshot.id !== "string"
    || typeof snapshot.name !== "string" || !snapshot.name || typeof snapshot.call_id !== "string" || !snapshot.call_id
    || typeof snapshot.arguments !== "string") return false;
  if (typeof frame.item_id === "string" && frame.item_id !== snapshot.id) return false;
  if (item && (item.id !== snapshot.id || item.name !== snapshot.name
    || (item.namespace ?? "") !== (snapshot.namespace ?? "") || item.call_id !== snapshot.call_id)) return false;
  return updatePendingPreviewState(frame, item, index, snapshot.id, snapshot.arguments, previews);
}

function updatePendingPreviewState(
  frame: KimiSplitRecord,
  item: KimiSplitRecord | undefined,
  index: number,
  snapshotId: string,
  snapshotArguments: string,
  previews: Map<number, PendingPreview>,
): boolean {
  const preview = previews.get(index) ?? { direct: 0, added: 0, total: snapshotArguments.length, seen: false, done: false, addedSeen: false };
  if (frame.type === "response.output_item.added" && item) {
    if (preview.addedSeen || preview.seen || (item.arguments !== undefined && typeof item.arguments !== "string")) return false;
    const added = typeof item.arguments === "string" ? item.arguments : "";
    if (!snapshotArguments.startsWith(added)) return false;
    preview.added = added.length;
    preview.addedSeen = true;
  }
  if (frame.type === "response.output_item.done" && item && (!completedSplitRecord(item) || item.arguments !== snapshotArguments)) return false;
  if (frame.type === "response.function_call_arguments.done") {
    if (frame.item_id !== snapshotId || preview.done || frame.arguments !== snapshotArguments) return false;
    preview.done = true;
  }
  if (frame.type === "response.function_call_arguments.delta") {
    if (frame.item_id !== snapshotId || typeof frame.delta !== "string") return false;
    preview.direct = preview.direct >= 0 && snapshotArguments.startsWith(frame.delta, preview.direct) ? preview.direct + frame.delta.length : -1;
    preview.added = preview.added >= 0 && snapshotArguments.startsWith(frame.delta, preview.added) ? preview.added + frame.delta.length : -1;
    preview.seen = true;
    if (preview.direct < 0 && preview.added < 0) return false;
  }
  previews.set(index, preview);
  return true;
}

function verifyPendingCallsCoherent(
  state: StreamRepairState,
  response: KimiSplitRecord,
  incomplete: readonly PendingCall[],
  pending: readonly PendingCall[],
): boolean {
  if (!completedSplitRecord(response) || !Array.isArray(response.output)) return false;
  const output = response.output;
  const hasAnonymous = output.some(item => isKimiSplitRecord(item) && item.type === "function_call"
    && (item.name === "" || item.name === undefined) && (item.call_id === "" || item.call_id === undefined || item.call_id === null));
  const previews = new Map<number, PendingPreview>();
  const coherent = state.buffered.every(block => {
    const data = sseDataPayload(block);
    if (data === null || data === "[DONE]") return true;
    let frame: unknown;
    try { frame = JSON.parse(data); } catch { return false; }
    if (!isKimiSplitRecord(frame)) return false;
    const item = isKimiSplitRecord(frame.item) ? frame.item : undefined;
    if (item?.type !== "function_call" && frame.type !== "response.function_call_arguments.delta"
      && frame.type !== "response.function_call_arguments.done") return true;
    return checkPendingFunctionPreviewBlock(frame, item, output, incomplete.length, pending, previews);
  });
  const completePreviews = [...previews.values()].every(preview => !preview.seen || preview.direct === preview.total || preview.added === preview.total);
  return (incomplete.length > 0 || !hasAnonymous) && coherent && completePreviews && pending.every(call => {
    if (!Number.isSafeInteger(call.index) || call.index < 0) return false;
    const item = output[call.index];
    const schema = state.resolve("wait_agent");
    if (!schema || !isKimiSplitTarget(item) || item.name !== "wait_agent" || item.id !== call.id || item.call_id !== call.callId
      || !completedSplitRecord(item) || typeof item.arguments !== "string"
      || output.filter(other => isKimiSplitRecord(other) && other.id === call.id).length !== 1
      || output.filter(other => isKimiSplitRecord(other) && other.call_id === call.callId).length !== 1) return false;
    try { return validWaitValue(JSON.parse(item.arguments), schema); } catch { return false; }
  });
}

function handleTerminalSplitEvent(state: StreamRepairState, event: KimiSplitRecord, newline: string): readonly string[] {
  const incomplete = state.candidates.filter(candidate => candidate.state === "incomplete");
  const pending = state.candidates.filter(candidate => candidate.state === "pending");
  const pendingVerified = pending.length === 0
    || (isKimiSplitRecord(event.response) && verifyPendingCallsCoherent(state, event.response, incomplete, pending));
  if (incomplete.length === 0 && pending.length > 0 && pendingVerified) {
    state.candidates = [];
    return releaseStreamBlocks(state);
  }
  if (incomplete.length !== 1 || !pendingVerified || !isKimiSplitRecord(event.response)) return refuseStream(state, newline);
  const root = incomplete[0]!;
  const result = splitOutput(event.response, state.resolve);
  if (!result || result === "invalid" || result.rootIndex !== root.index) return refuseStream(state, newline);
  const projected = projectBufferedSplitBlocks(state, result, root);
  if (!projected) return refuseStream(state, newline);
  releaseStreamBlocks(state);
  state.candidates = [];
  return projected;
}

function rewriteSplitAgentBlock(state: StreamRepairState, block: string): readonly string[] {
  if (state.failed) return [];
  const data = sseDataPayload(block);
  const newline = block.includes("\r\n") ? "\r\n" : "\n";
  if (data === "[DONE]") return state.candidates.length ? refuseStream(state, newline) : [block];
  if (data === null) { if (state.candidates.length) { retainStreamBlock(state, block); return []; } return [block]; }
  let event: unknown;
  try { event = JSON.parse(data); } catch { if (state.candidates.length) return refuseStream(state, newline); return [block]; }
  if (!isKimiSplitRecord(event)) return state.candidates.length ? refuseStream(state, newline) : [block];
  const authorizedTarget = (item: unknown): item is KimiSplitRecord => isKimiSplitTarget(item) && !!state.resolve(item.name as string);
  if (event.type === "response.output_item.added" && authorizedTarget(event.item)
    && typeof event.item.id === "string" && typeof event.output_index === "number") {
    const item = event.item;
    if (state.candidates.length >= KIMI_SPLIT_MAX_ITEMS || state.candidates.some(call => call.id === item.id || call.index === event.output_index)) {
      return refuseStream(state, newline);
    }
    state.candidates.push({ id: item.id as string, callId: item.call_id as string, index: event.output_index, state: "pending" });
  }
  if (state.candidates.length === 0 && event.type === "response.output_item.done" && authorizedTarget(event.item) && typeof event.item.arguments === "string") {
    try { JSON.parse(event.item.arguments); } catch { return refuseStream(state, newline); }
  }
  if (state.candidates.length === 0 && (event.type === "response.completed" || event.type === "response.done") && isKimiSplitRecord(event.response)
    && splitOutput(event.response, state.resolve) !== undefined) return refuseStream(state, newline);
  if (state.candidates.length === 0) return [block];
  retainStreamBlock(state, block);
  if (event.type === "response.output_item.done" && isKimiSplitRecord(event.item)) {
    const item = event.item;
    const call = state.candidates.find(candidate => candidate.id === item.id && candidate.index === event.output_index);
    if (call) {
      if (call.state !== "pending" || typeof item.arguments !== "string") return refuseStream(state, newline);
      try { JSON.parse(item.arguments); call.state = "complete"; } catch { call.state = "incomplete"; }
      if (state.candidates.filter(candidate => candidate.state === "incomplete").length > 1) return refuseStream(state, newline);
      if (state.candidates.every(candidate => candidate.state === "complete")) { state.candidates = []; return releaseStreamBlocks(state); }
    }
  }
  if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "response.cancelled") {
    releaseStreamBlocks(state); state.candidates = []; return [block];
  }
  if (event.type === "response.completed" || event.type === "response.done") {
    return handleTerminalSplitEvent(state, event, newline);
  }
  return [];
}

export function createKimiSplitAgentCallRepair(options: {
  provider: OcxProviderConfig;
  modelId: string;
  schemas: FunctionCallRepairSchemas;
  budget?: TranslatorBudget;
  onRefusal?: () => void;
}): { blockRewrite: SseBlockRewrite; rewriteJson: (text: string) => string | undefined; errorResponse: () => Response } | undefined {
  const resolve = (name: string) => declaredKimiSplitSchema(options.schemas, name);
  if (!isKimiSplitAgentRoute(options.provider, options.modelId) || (!resolve("spawn_agent") && !resolve("wait_agent"))) return undefined;
  const state: StreamRepairState = { resolve, budget: options.budget, onRefusal: options.onRefusal, buffered: [], bytes: 0, candidates: [], failed: false };
  const blockRewrite: SseBlockRewrite = block => rewriteSplitAgentBlock(state, block);
  blockRewrite.flush = () => state.candidates.length ? refuseStream(state, "\n") : releaseStreamBlocks(state);
  blockRewrite.dispose = () => { releaseStreamBlocks(state); state.candidates = []; };
  return {
    blockRewrite,
    rewriteJson: text => {
      let response: unknown;
      try { response = JSON.parse(text); } catch { return text; }
      const result = splitOutput(response, resolve);
      if (result === "invalid") { options.onRefusal?.(); return undefined; }
      return result ? JSON.stringify(result.value) : text;
    },
    errorResponse: () => {
      const response = markProxyError(formatErrorResponse(502, "upstream_error", FAILURE_MESSAGE, { code: KIMI_PLAINTEXT_AGENT_ERROR_CODE, classified: true }));
      markResponseNonReplayable(response);
      applyTerminalRefusalClientHeaders(response.headers);
      return response;
    },
  };
}
