import { formatErrorResponse } from "../bridge";
import { Buffer } from "node:buffer";
import { markProxyError } from "../lib/client-error-body";
import { TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { applyTerminalRefusalClientHeaders, markResponseNonReplayable } from "../lib/upstream-retry";
import type { FunctionCallRepairSchemas } from "../responses/function-call-compat";
import type { RoutedNamespaceToolAliases } from "../responses/namespace-tool-compat";
import { isBackendTaskCiphertext } from "../lib/agent-task-ciphertext";
import { replaceSseDataPayload, sseDataPayload, type SseBlockRewrite } from "../server/sse-payload-rewrite";
import type { OcxProviderConfig } from "../types";
import { COLLABORATION_MESSAGE_NAMES, isKimiPlaintextAgentMessageRoute, KIMI_PLAINTEXT_AGENT_ERROR_CODE } from "./spawn-agent-compat";

export { KIMI_PLAINTEXT_AGENT_ERROR_CODE } from "./spawn-agent-compat";
export const KIMI_PLAINTEXT_AGENT_ERROR_MESSAGE = "The collaboration message could not be validated as readable plain text. Retry the tool call with the complete task or message as plain text in the message field.";
const MAX_TRACKED_ITEMS = 1024;
const MAX_TRACKED_ID_LENGTH = 512;

type Identity = { id?: string; index?: number; target: boolean; verified?: boolean; opaque?: boolean; unknown?: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function opaqueArguments(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let args: unknown;
  try { args = JSON.parse(value); } catch { return false; }
  return isRecord(args) && typeof args.message === "string" && isBackendTaskCiphertext(args.message.trim());
}

function readableArguments(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let args: unknown;
  try { args = JSON.parse(value); } catch { return false; }
  return isRecord(args) && typeof args.message === "string" && args.message.trim().length > 0
    && !isBackendTaskCiphertext(args.message.trim());
}

function identityMatches(left: Identity, right: Identity): boolean {
  if (left.id !== undefined && right.id !== undefined && left.id !== right.id) return false;
  if (left.index !== undefined && right.index !== undefined && left.index !== right.index) return false;
  return (left.id !== undefined && right.id !== undefined) || (left.index !== undefined && right.index !== undefined);
}

function coordinates(id: unknown, index: unknown): Identity {
  return {
    ...(typeof id === "string" && id.length > 0 && id.length <= MAX_TRACKED_ID_LENGTH ? { id } : {}),
    ...(typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? { index } : {}),
    target: false,
  };
}

type BufferedBlock = { block: string; deltaKey?: Identity; addedKey?: Identity };

type GuardOptions = {
  provider: OcxProviderConfig;
  modelId: string;
  plaintextDecision: boolean | undefined;
  schemas: FunctionCallRepairSchemas;
  aliases: () => readonly RoutedNamespaceToolAliases[];
  budget?: TranslatorBudget;
  onRefusal?: () => void;
};

type GuardState = {
  options: GuardOptions;
  identities: Identity[];
  pending: Identity[];
  waiting: Identity[];
  buffered: BufferedBlock[];
  retainedBytes: number;
  cacheUncertain: boolean;
  tripped: boolean;
};

function isCollaborationTarget(options: GuardOptions, item: unknown): boolean {
  if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string") return false;
  let namespace = item.namespace;
  let name = item.name;
  for (const aliases of options.aliases()) {
    const identity = aliases.get(name);
    if (identity?.kind === "function"
      && (!Object.hasOwn(item, "namespace") || namespace === null || namespace === undefined || namespace === identity.namespace)) {
      namespace = identity.namespace;
      name = identity.name;
      break;
    }
  }
  if (namespace !== "collaboration" || !COLLABORATION_MESSAGE_NAMES.has(name)) return false;
  const schema = options.schemas.get(`collaboration__${name}`);
  return schema?.namespace === "collaboration" && schema.name === name;
}

function isAmbiguousBareName(options: GuardOptions, item: Record<string, unknown>): boolean {
  return typeof item.name === "string" && COLLABORATION_MESSAGE_NAMES.has(item.name)
    && (typeof item.namespace !== "string" || item.namespace.length === 0)
    && options.schemas.get(`collaboration__${item.name}`)?.namespace === "collaboration";
}

function inspectOutputItems(state: GuardState, output: readonly unknown[]): boolean {
  for (const [index, item] of output.entries()) {
    if (!isRecord(item)) continue;
    const key = coordinates(item.id, index);
    const isTarget = isCollaborationTarget(state.options, item);
    if (!isTarget && (item.type !== "function_call" || typeof item.name === "string")
      && state.identities.some(entry => entry.target && identityMatches(entry, key))) return state.tripped = true;
    if (item.type !== "function_call") continue;
    if (isTarget && state.pending.some(entry => entry.opaque && identityMatches(entry, key))) return state.tripped = true;
    if (!isTarget || readableArguments(item.arguments)) state.pending = state.pending.filter(entry => !identityMatches(entry, key));
    for (const entry of state.identities) if (entry.target && identityMatches(entry, key)) entry.verified = readableArguments(item.arguments);
  }
  return false;
}

function inspectOutputItemEvent(state: GuardState, payload: Record<string, unknown>): boolean {
  const item = payload.item as Record<string, unknown>;
  const key = coordinates(item.id, payload.output_index);
  key.target = isCollaborationTarget(state.options, item);
  const previous = state.identities.find(entry => identityMatches(entry, key));
  if (previous?.target && !key.target && (item.type !== "function_call" || typeof item.name === "string")) return state.tripped = true;
  if (!key.target && item.type === "function_call" && typeof item.name !== "string") {
    key.target = state.identities.some(entry => entry.target && identityMatches(entry, key));
  }
  if (key.target && opaqueArguments(item.arguments)) return state.tripped = true;
  if (key.target && state.pending.some(entry => entry.opaque && identityMatches(entry, key))) return state.tripped = true;
  if (key.target && key.id === undefined && key.index === undefined) state.cacheUncertain = true;
  if (!key.target || (payload.type === "response.output_item.done" && readableArguments(item.arguments))) {
    state.pending = state.pending.filter(entry => !identityMatches(entry, key));
  }
  state.identities = state.identities.filter(entry => !identityMatches(entry, key));
  if ((payload.type === "response.output_item.added" || (key.target && !readableArguments(item.arguments)))
    && item.type === "function_call" && (key.id !== undefined || key.index !== undefined)) {
    if (state.identities.length >= MAX_TRACKED_ITEMS) {
      const unrelated = state.identities.findIndex(entry => !entry.target);
      if (unrelated >= 0) state.identities.splice(unrelated, 1);
      else if (key.target) { state.cacheUncertain = true; return false; }
      else return false;
    }
    state.identities.push(key);
  }
  return false;
}

function inspectFunctionArgsDone(state: GuardState, payload: Record<string, unknown>): boolean {
  const argumentsText = payload.arguments as string;
  const opaque = opaqueArguments(argumentsText);
  const key = coordinates(payload.item_id, payload.output_index);
  const known = state.identities.find(entry => identityMatches(entry, key));
  const namedTarget = isCollaborationTarget(state.options, { ...payload, type: "function_call" });
  if ((known?.target || namedTarget) && opaque) return state.tripped = true;
  if (known?.target) known.verified = readableArguments(argumentsText);
  if (known || (typeof payload.name === "string" && !isAmbiguousBareName(state.options, payload))) {
    if ((!known?.target && !namedTarget) || readableArguments(argumentsText)) {
      state.pending = state.pending.filter(entry => !identityMatches(entry, key));
    }
  } else if (opaque && (key.id !== undefined || key.index !== undefined)) {
    const existing = state.pending.find(entry => identityMatches(entry, key));
    if (existing) existing.opaque = true;
    else if (state.pending.length < MAX_TRACKED_ITEMS) state.pending.push({ ...key, opaque: true });
    else state.cacheUncertain = true;
  }
  return false;
}

function inspectPayload(state: GuardState, payload: unknown): boolean {
  if (state.tripped || !isRecord(payload)) return state.tripped;
  const opaqueItem = (item: unknown): boolean => isRecord(item) && isCollaborationTarget(state.options, item) && opaqueArguments(item.arguments);
  const inspectResp = (resp: unknown): boolean => isRecord(resp) && Array.isArray(resp.output) && resp.output.some(opaqueItem);
  if (inspectResp(payload) || inspectResp(payload.response)) return state.tripped = true;
  const response = isRecord(payload.response) ? payload.response : payload;
  if (Array.isArray(response.output) && inspectOutputItems(state, response.output)) return true;
  if ((payload.type === "response.output_item.added" || payload.type === "response.output_item.done") && isRecord(payload.item)) {
    return inspectOutputItemEvent(state, payload);
  }
  if (payload.type === "response.function_call_arguments.done" && typeof payload.arguments === "string") {
    return inspectFunctionArgsDone(state, payload);
  }
  if (payload.type === "response.function_call_arguments.delta") {
    const key = coordinates(payload.item_id, payload.output_index);
    if (key.id === undefined && key.index === undefined) { state.cacheUncertain = true; return false; }
    if (!state.identities.some(entry => identityMatches(entry, key)) && !state.pending.some(entry => identityMatches(entry, key))) {
      if (state.pending.length < MAX_TRACKED_ITEMS) state.pending.push(key);
      else state.cacheUncertain = true;
    }
  }
  return false;
}

function buildGuardErrorResponse(): Response {
  const response = markProxyError(formatErrorResponse(502, "upstream_error", KIMI_PLAINTEXT_AGENT_ERROR_MESSAGE, {
    code: KIMI_PLAINTEXT_AGENT_ERROR_CODE, classified: true,
  }));
  markResponseNonReplayable(response);
  applyTerminalRefusalClientHeaders(response.headers);
  return response;
}

function releaseBufferedBlocks(state: GuardState): string[] {
  state.options.budget?.releaseRetained(state.retainedBytes, { kind: "retained_collectors" });
  state.retainedBytes = 0;
  const output = state.buffered.map(entry => entry.block);
  state.buffered = [];
  return output;
}

function retainGuardBlock(state: GuardState, block: string, payload?: Record<string, unknown>): void {
  const bytes = 64 + Buffer.byteLength(block, "utf8");
  if (state.retainedBytes + bytes > TRANSLATOR_MAX_TURN_BYTES) {
    throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
  }
  state.options.budget?.chargeRetained(bytes, { kind: "retained_collectors" });
  state.retainedBytes += bytes;
  state.buffered.push({
    block,
    ...(payload?.type === "response.function_call_arguments.delta"
      ? { deltaKey: coordinates(payload.item_id, payload.output_index) } : {}),
    ...(payload?.type === "response.output_item.added" && isRecord(payload.item)
      ? { addedKey: coordinates(payload.item.id, payload.output_index) } : {}),
  });
}

function replaceGuardPreviews(state: GuardState, key: Identity, argumentsText: string): void {
  const matching = state.buffered.filter(entry => entry.deltaKey && identityMatches(entry.deltaKey, key));
  const added = state.buffered.filter(entry => entry.addedKey && identityMatches(entry.addedKey, key));
  for (const [index, entry] of [...added, ...matching].entries()) {
    const data = sseDataPayload(entry.block);
    if (data === null) continue;
    let payload: unknown;
    try { payload = JSON.parse(data); } catch { continue; }
    if (!isRecord(payload)) continue;
    let projected: Record<string, unknown>;
    if (entry.addedKey) {
      if (!isRecord(payload.item) || typeof payload.item.arguments !== "string") continue;
      projected = { ...payload, item: { ...payload.item, arguments: matching.length === 0 && payload.item.arguments ? argumentsText : "" } };
    } else {
      projected = { ...payload, delta: index === added.length + matching.length - 1 ? argumentsText : "" };
    }
    const rewritten = replaceSseDataPayload(entry.block, JSON.stringify(projected));
    const extra = Math.max(0, Buffer.byteLength(rewritten, "utf8") - Buffer.byteLength(entry.block, "utf8"));
    if (state.retainedBytes + extra > TRANSLATOR_MAX_TURN_BYTES) {
      throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
    }
    state.options.budget?.chargeRetained(extra, { kind: "retained_collectors" });
    state.retainedBytes += extra;
    entry.block = rewritten;
  }
}

function buildFailedBlocks(state: GuardState, newline: string): readonly string[] {
  releaseBufferedBlocks(state);
  state.waiting = [];
  state.tripped = true;
  state.options.onRefusal?.();
  const failure = { type: "upstream_error", code: KIMI_PLAINTEXT_AGENT_ERROR_CODE, message: KIMI_PLAINTEXT_AGENT_ERROR_MESSAGE, retryable: false };
  return [`event: response.failed${newline}data: ${JSON.stringify({ type: "response.failed", replayUnsafe: true, response: { status: "failed", error: failure, last_error: failure } })}`, "data: [DONE]"];
}

function updateWaitingForFunctionEvent(state: GuardState, payload: Record<string, unknown>, priorIdentities: readonly Identity[]): void {
  if (payload.type === "response.output_item.added" && isRecord(payload.item) && payload.item.type === "function_call") {
    const key = coordinates(payload.item.id, payload.output_index);
    const existing = state.waiting.find(entry => identityMatches(entry, key));
    if (isCollaborationTarget(state.options, payload.item)) {
      if (existing) { existing.target = true; existing.unknown = false; }
      else state.waiting.push({ ...key, target: true });
    } else if (typeof payload.item.name === "string" && existing?.unknown) {
      state.waiting = state.waiting.filter(entry => entry !== existing);
    }
  } else if (payload.type === "response.function_call_arguments.delta") {
    const key = coordinates(payload.item_id, payload.output_index);
    const known = priorIdentities.find(entry => identityMatches(entry, key));
    const named = typeof payload.name === "string" && !isAmbiguousBareName(state.options, payload);
    const namedTarget = isCollaborationTarget(state.options, { ...payload, type: "function_call" });
    if ((known?.target || namedTarget || (!known && !named)) && !state.waiting.some(entry => identityMatches(entry, key))) {
      state.waiting.push({ ...key, target: known?.target === true || namedTarget, unknown: !known && !named });
    }
  } else if (payload.type === "response.function_call_arguments.done") {
    const key = coordinates(payload.item_id, payload.output_index);
    const previous = state.waiting.find(entry => identityMatches(entry, key));
    const known = priorIdentities.find(entry => identityMatches(entry, key));
    const named = typeof payload.name === "string" && !isAmbiguousBareName(state.options, payload);
    const isTarget = previous?.target === true || known?.target === true || isCollaborationTarget(state.options, { ...payload, type: "function_call" });
    if (!isTarget && !known && !named && opaqueArguments(payload.arguments) && !previous) state.waiting.push({ ...key, unknown: true });
    if (isTarget && readableArguments(payload.arguments)) {
      replaceGuardPreviews(state, key, payload.arguments);
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    } else if (!isTarget && (known || named)) {
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    }
  }
}

function updateWaitingForItemOrResponseDone(state: GuardState, payload: Record<string, unknown>, priorIdentities: readonly Identity[]): void {
  if (payload.type === "response.output_item.done") {
    if (!isRecord(payload.item)) return;
    const key = coordinates(payload.item.id, payload.output_index);
    const previous = state.waiting.find(entry => identityMatches(entry, key));
    const known = priorIdentities.find(entry => identityMatches(entry, key));
    const isTarget = previous?.target === true || known?.target === true || isCollaborationTarget(state.options, payload.item);
    if (isTarget && readableArguments(payload.item.arguments)) {
      replaceGuardPreviews(state, key, payload.item.arguments);
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    } else if (!isTarget && typeof payload.item.name === "string") {
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    }
    return;
  }
  const response = isRecord(payload.response) ? payload.response : undefined;
  if (!Array.isArray(response?.output)) return;
  for (const [index, item] of response.output.entries()) {
    if (!isRecord(item) || item.type !== "function_call") continue;
    const key = coordinates(item.id, index);
    const previous = state.waiting.find(entry => identityMatches(entry, key));
    const isTarget = previous?.target === true || isCollaborationTarget(state.options, item);
    if (isTarget && readableArguments(item.arguments)) {
      replaceGuardPreviews(state, key, item.arguments);
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    } else if (!isTarget && typeof item.name === "string") {
      state.waiting = state.waiting.filter(entry => !identityMatches(entry, key));
    }
  }
}

function rewriteGuardBlock(state: GuardState, block: string): readonly string[] {
  if (state.tripped) return [];
  const data = sseDataPayload(block);
  if (data === "[DONE]" && state.waiting.length > 0) return buildFailedBlocks(state, block.includes("\r\n") ? "\r\n" : "\n");
  if (data === null || data === "[DONE]") {
    if (state.waiting.length > 0) { retainGuardBlock(state, block); return []; }
    return [block];
  }
  let payload: unknown;
  try { payload = JSON.parse(data); } catch {
    if (state.waiting.length > 0) { retainGuardBlock(state, block); return []; }
    return [block];
  }
  const newline = block.includes("\r\n") ? "\r\n" : "\n";
  const priorIdentities = state.identities.slice();
  if (inspectPayload(state, payload)) return buildFailedBlocks(state, newline);
  if (!isRecord(payload)) {
    if (state.waiting.length > 0) { retainGuardBlock(state, block); return []; }
    return [block];
  }
  const wasWaiting = state.waiting.length > 0;
  if (payload.type === "response.failed" || payload.type === "response.incomplete" || payload.type === "response.cancelled") {
    releaseBufferedBlocks(state);
    state.waiting = [];
    return [block];
  }
  if (payload.type === "response.output_item.added"
    || payload.type === "response.function_call_arguments.delta"
    || payload.type === "response.function_call_arguments.done") {
    updateWaitingForFunctionEvent(state, payload, priorIdentities);
  } else if (payload.type === "response.output_item.done"
    || payload.type === "response.completed"
    || payload.type === "response.done") {
    updateWaitingForItemOrResponseDone(state, payload, priorIdentities);
    if ((payload.type === "response.completed" || payload.type === "response.done") && state.waiting.length > 0) {
      return buildFailedBlocks(state, newline);
    }
  }
  if (wasWaiting || state.waiting.length > 0) {
    retainGuardBlock(state, block, payload);
    return state.waiting.length === 0 ? releaseBufferedBlocks(state) : [];
  }
  return [block];
}

export function createKimiPlaintextAgentGuard(options: GuardOptions): {
  inspect: (payload: unknown) => boolean;
  cacheSafe: () => boolean;
  rejectJson: (text: string) => boolean;
  errorResponse: () => Response;
  blockRewrite: SseBlockRewrite;
} | undefined {
  if (!isKimiPlaintextAgentMessageRoute(options.provider, options.modelId, options.plaintextDecision)
    || ![...COLLABORATION_MESSAGE_NAMES].some(name => {
      const schema = options.schemas.get(`collaboration__${name}`);
      return schema?.namespace === "collaboration" && schema.name === name;
    })) return undefined;
  const state: GuardState = {
    options, identities: [], pending: [], waiting: [], buffered: [], retainedBytes: 0, cacheUncertain: false, tripped: false,
  };
  const blockRewrite: SseBlockRewrite = block => rewriteGuardBlock(state, block);
  blockRewrite.flush = () => state.waiting.length > 0 ? buildFailedBlocks(state, "\n") : releaseBufferedBlocks(state);
  blockRewrite.dispose = () => { state.identities = []; state.pending = []; state.waiting = []; releaseBufferedBlocks(state); };
  return {
    inspect: payload => inspectPayload(state, payload),
    cacheSafe: () => !state.tripped && !state.cacheUncertain && state.pending.length === 0
      && !state.identities.some(entry => entry.target && !entry.verified),
    rejectJson: text => {
      let value: unknown;
      try { value = JSON.parse(text); } catch { return false; }
      if (!inspectPayload(state, value)) return false;
      options.onRefusal?.();
      return true;
    },
    errorResponse: buildGuardErrorResponse,
    blockRewrite,
  };
}
