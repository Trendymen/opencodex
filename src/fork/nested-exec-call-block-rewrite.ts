import type { TranslatorBudget } from "../lib/translator-budget";
import { debugProviderDiagnostic } from "../lib/debug";
import {
  repairNestedExecCallsInPayload,
  type NestedExecRepairPlan,
} from "../responses/nested-exec-call-repair";
import {
  replaceSseDataPayload,
  sseDataPayload,
  type SseBlockRewrite,
} from "../server/sse-payload-rewrite";
import {
  candidateName,
  eventIdentity,
  identityKey,
  isPlainObject,
  parseBlock,
  terminalType,
  type NestedExecRepairCoordinator,
} from "../server/responses-nested-exec-call-repair";

const NESTED_EXEC_MAX_BARRIER_BYTES = 256 * 1024;

type RetainedBlock = { block: string; bytes: number };

type Candidate = {
  key: string;
  name: string;
  itemId?: string;
  outerItemId?: string;
  innerItemId?: string;
  outputIndex?: number;
  callId?: string;
  itemType?: string;
  argumentDoneIndex?: number;
  argumentDoneText?: string;
  normalizedArguments?: string;
  normalizedDoneItem?: Record<string, unknown>;
  complete: boolean;
};

type RewriteState = {
  plan: NestedExecRepairPlan;
  coordinator: NestedExecRepairCoordinator;
  budget?: TranslatorBudget;
  retained: RetainedBlock[];
  retainedBytes: number;
  candidates: Map<string, Candidate>;
  disposed: boolean;
};

function replaceEventName(block: string, type: string): string {
  const newline = block.includes("\r\n") ? "\r\n" : "\n";
  let replaced = false;
  return block.split(/\r?\n/).map(line => {
    if (!replaced && line.startsWith("event:")) {
      replaced = true;
      return `event: ${type}`;
    }
    return line;
  }).join(newline);
}

function replaceBlock(block: string, type: string, payload: Record<string, unknown>): string {
  return replaceSseDataPayload(replaceEventName(block, type), JSON.stringify({ ...payload, type }));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (!isPlainObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
}

function equivalentArguments(left: string, right: string): boolean {
  try { return stableJson(JSON.parse(left)) === stableJson(JSON.parse(right)); }
  catch { return false; }
}

function releaseState(state: RewriteState): void {
  if (state.retainedBytes > 0) state.budget?.releaseRetained(state.retainedBytes, { kind: "retained_collectors" });
  state.retained = [];
  state.retainedBytes = 0;
  state.candidates = new Map();
}

function fallbackState(state: RewriteState): readonly string[] {
  const original = state.retained.map(entry => entry.block);
  state.coordinator.reject();
  releaseState(state);
  return original;
}

function retainBlock(state: RewriteState, block: string): boolean {
  const bytes = Buffer.byteLength(block, "utf8");
  if (state.retainedBytes + bytes > NESTED_EXEC_MAX_BARRIER_BYTES) return false;
  try {
    if (bytes > 0) state.budget?.chargeRetained(bytes, { kind: "retained_collectors" });
  } catch {
    return false;
  }
  state.retained.push({ block, bytes });
  state.retainedBytes += bytes;
  return true;
}

function candidateForPayload(state: RewriteState, payload: Record<string, unknown>): Candidate | "conflict" | undefined {
  const identity = eventIdentity(payload);
  if (identity.itemIdConflict) return "conflict";
  if (identity.itemId !== undefined) {
    const direct = state.candidates.get(`id:${identity.itemId}`);
    if (direct) {
      if (identity.outerItemId !== undefined && identity.outerItemId !== direct.itemId) return "conflict";
      if (identity.innerItemId !== undefined && identity.innerItemId !== direct.itemId) return "conflict";
      if (identity.outputIndex !== undefined && direct.outputIndex !== undefined
        && identity.outputIndex !== direct.outputIndex) return "conflict";
      return direct;
    }
    if (identity.outputIndex !== undefined
      && [...state.candidates.values()].some(candidate => candidate.outputIndex === identity.outputIndex)) {
      return "conflict";
    }
    return undefined;
  }
  if (identity.outputIndex !== undefined) {
    const matches = [...state.candidates.values()].filter(candidate => candidate.outputIndex === identity.outputIndex);
    return matches.length > 1 ? "conflict" : matches[0];
  }
  return undefined;
}

function registerCandidatePayload(state: RewriteState, payload: Record<string, unknown>): Candidate | "conflict" | undefined {
  if (payload.type !== "response.output_item.added" || !isPlainObject(payload.item)) return undefined;
  const name = candidateName(payload.item.name, state.plan);
  if (!name) return undefined;
  const identity = eventIdentity(payload);
  if (identity.itemIdConflict) return "conflict";
  const key = identityKey(identity);
  if (!key || state.candidates.has(key)) return "conflict";
  if (identity.outputIndex !== undefined
    && [...state.candidates.values()].some(candidate => candidate.outputIndex === identity.outputIndex)) {
    return "conflict";
  }
  const candidate: Candidate = {
    key,
    name,
    ...(identity.itemId !== undefined ? { itemId: identity.itemId } : {}),
    ...(identity.outerItemId !== undefined ? { outerItemId: identity.outerItemId } : {}),
    ...(identity.innerItemId !== undefined ? { innerItemId: identity.innerItemId } : {}),
    ...(identity.outputIndex !== undefined ? { outputIndex: identity.outputIndex } : {}),
    ...(typeof payload.item.call_id === "string" ? { callId: payload.item.call_id } : {}),
    ...(typeof payload.item.type === "string" ? { itemType: payload.item.type } : {}),
    complete: false,
  };
  state.candidates.set(key, candidate);
  return candidate;
}

function analyzeCandidatePayload(state: RewriteState, payload: Record<string, unknown>, blockIndex: number): "ok" | "fallback" {
  if (registerCandidatePayload(state, payload) === "conflict") {
    debugProviderDiagnostic("nested-exec", "fallback", { reason: "duplicate-candidate", type: payload.type, identity: eventIdentity(payload) });
    return "fallback";
  }
  const match = candidateForPayload(state, payload);
  if (match === "conflict") {
    debugProviderDiagnostic("nested-exec", "fallback", { reason: "identity-match-conflict", type: payload.type, identity: eventIdentity(payload) });
    return "fallback";
  }
  const candidate = match;
  if (payload.type === "response.function_call_arguments.done" && candidate) {
    if (candidate.argumentDoneIndex !== undefined || typeof payload.arguments !== "string") return "fallback";
    candidate.argumentDoneIndex = blockIndex;
    candidate.argumentDoneText = payload.arguments;
  }
  if (payload.type === "response.output_item.done" && candidate && isPlainObject(payload.item)) {
    if (candidate.complete) return "fallback";
    const doneShape = { id: payload.item.id, callId: payload.item.call_id, name: payload.item.name, itemType: payload.item.type };
    const addedShape = { id: candidate.itemId, callId: candidate.callId, name: candidate.name, itemType: candidate.itemType };
    if (candidate.itemId !== undefined && payload.item.id !== candidate.itemId) {
      debugProviderDiagnostic("nested-exec", "fallback", { reason: "done-item-id", addedShape, doneShape });
      return "fallback";
    }
    if (candidate.callId !== undefined && payload.item.call_id !== candidate.callId) {
      debugProviderDiagnostic("nested-exec", "fallback", { reason: "done-call-id", addedShape, doneShape });
      return "fallback";
    }
    if (candidate.itemType !== undefined && payload.item.type !== candidate.itemType) {
      debugProviderDiagnostic("nested-exec", "fallback", { reason: "done-item-type", addedShape, doneShape });
      return "fallback";
    }
    if (candidateName(payload.item.name, state.plan) !== candidate.name) {
      debugProviderDiagnostic("nested-exec", "fallback", { reason: "done-alias", addedShape, doneShape });
      return "fallback";
    }
    const itemArguments = typeof payload.item.arguments === "string" ? payload.item.arguments : undefined;
    if (candidate.argumentDoneText !== undefined && itemArguments !== undefined
      && !equivalentArguments(candidate.argumentDoneText, itemArguments)) return "fallback";
    const source = itemArguments ?? candidate.argumentDoneText;
    if (source === undefined) return "fallback";
    const repaired = repairNestedExecCallsInPayload({ ...payload.item, arguments: source }, state.plan);
    if (repaired.outcome !== "repaired" || !isPlainObject(repaired.value) || typeof repaired.value.arguments !== "string") return "fallback";
    candidate.normalizedArguments = repaired.value.arguments;
    candidate.normalizedDoneItem = repaired.value;
    candidate.complete = true;
  }
  return "ok";
}

function normalizedArgumentBlocks(sourceBlock: string, candidate: Candidate): string[] {
  const base = {
    ...(candidate.itemId !== undefined ? { item_id: candidate.itemId } : {}),
    ...(candidate.outputIndex !== undefined ? { output_index: candidate.outputIndex } : {}),
  };
  return [
    replaceBlock(sourceBlock, "response.function_call_arguments.delta", { ...base, delta: candidate.normalizedArguments! }),
    replaceBlock(sourceBlock, "response.function_call_arguments.done", { ...base, arguments: candidate.normalizedArguments! }),
  ];
}

function flushRepairedBlocks(state: RewriteState): readonly string[] {
  const output: string[] = [];
  for (const entry of state.retained) {
    const source = entry.block;
    const payload = parseBlock(source);
    if (!payload) { output.push(source); continue; }
    const match = candidateForPayload(state, payload);
    const candidate = match === "conflict" ? undefined : match;
    if (!candidate) {
      const repaired = terminalType(payload.type) ? repairNestedExecCallsInPayload(payload, state.plan) : undefined;
      output.push(repaired?.outcome === "repaired" ? replaceSseDataPayload(source, JSON.stringify(repaired.value)) : source);
      continue;
    }
    if (payload.type === "response.output_item.added" && isPlainObject(payload.item)) {
      output.push(replaceSseDataPayload(source, JSON.stringify({ ...payload, item: { ...payload.item, name: state.plan.execWireName } })));
      continue;
    }
    if (payload.type === "response.function_call_arguments.delta") continue;
    if (payload.type === "response.function_call_arguments.done") {
      output.push(...normalizedArgumentBlocks(source, candidate));
      continue;
    }
    if (payload.type === "response.output_item.done") {
      if (candidate.argumentDoneIndex === undefined) output.push(...normalizedArgumentBlocks(source, candidate));
      output.push(replaceSseDataPayload(source, JSON.stringify({ ...payload, item: candidate.normalizedDoneItem })));
      continue;
    }
    output.push(source);
  }
  releaseState(state);
  return output;
}

function rewriteNestedExecBlock(state: RewriteState, block: string): readonly string[] {
  if (state.disposed) return [block];
  const payloadText = sseDataPayload(block);
  const payload = parseBlock(block);
  if (state.retained.length === 0) {
    if (payload && payload.type === "response.output_item.added" && isPlainObject(payload.item) && candidateName(payload.item.name, state.plan)) {
      if (!retainBlock(state, block)) return [block];
      return registerCandidatePayload(state, payload) === "conflict" ? fallbackState(state) : [];
    }
    if (payload && payload.type === "response.output_item.done" && isPlainObject(payload.item) && candidateName(payload.item.name, state.plan)) {
      const syntheticAdded = replaceBlock(block, "response.output_item.added", {
        ...payload, item: { ...payload.item, status: "in_progress", arguments: undefined },
      });
      if (!retainBlock(state, syntheticAdded) || !retainBlock(state, block)) return fallbackState(state);
      const addedPayload = parseBlock(syntheticAdded)!;
      if (registerCandidatePayload(state, addedPayload) === "conflict") return fallbackState(state);
      return analyzeCandidatePayload(state, payload, 1) === "fallback" ? fallbackState(state) : flushRepairedBlocks(state);
    }
    if (payload && terminalType(payload.type)) {
      const repaired = repairNestedExecCallsInPayload(payload, state.plan);
      if (repaired.outcome === "repaired") return [replaceSseDataPayload(block, JSON.stringify(repaired.value))];
      if (repaired.outcome === "rejected") state.coordinator.reject();
    }
    return [block];
  }
  if (!retainBlock(state, block)) {
    state.retained.push({ block, bytes: 0 });
    return fallbackState(state);
  }
  const blockIndex = state.retained.length - 1;
  if (payload && analyzeCandidatePayload(state, payload, blockIndex) === "fallback") return fallbackState(state);
  if (payloadText === "[DONE]" || (payload && terminalType(payload.type))) return fallbackState(state);
  if (state.candidates.size > 0 && [...state.candidates.values()].every(candidate => candidate.complete)) {
    return flushRepairedBlocks(state);
  }
  return [];
}

export function createNestedExecCallRepairBlockRewrite(
  plan: NestedExecRepairPlan,
  coordinator: NestedExecRepairCoordinator,
  budget?: TranslatorBudget,
): SseBlockRewrite {
  const state: RewriteState = { plan, coordinator, budget, retained: [], retainedBytes: 0, candidates: new Map(), disposed: false };
  const rewrite: SseBlockRewrite = block => rewriteNestedExecBlock(state, block);
  rewrite.dispose = () => {
    if (state.disposed) return;
    state.disposed = true;
    if (state.retained.length > 0) coordinator.reject();
    releaseState(state);
  };
  return rewrite;
}
