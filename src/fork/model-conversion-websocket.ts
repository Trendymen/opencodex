import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerWebSocket } from "bun";
import { resolveConcurrentInboundBodyLimitBytes } from "../lib/inbound-body-policy";
import { isAdmissionCurrent } from "../server/auth-cors";
import { MAX_WS_FRAME_BYTES } from "../server/index/live-sideband";
import { resolveInboundBodyLimitBytes } from "../server/request-decompress";
import type { WsData } from "../server/ws-bridge";
import type { ModelConversionDeps } from "./model-conversion-http";
import { overlayConvertedJson } from "./model-conversion-json";
import { applyConversionSpans, applyConversionSpansText, conversionStreamByteLength, scanConversionJson, type ScannedConversionJson } from "./model-conversion-json-scan";
import { convertModelRequest, type ConversionTurn } from "./model-conversion-request";
import { parseModelConversionJson, restoreModelPayload, type ModelConversionResponseContext } from "./model-conversion-response";

type Turn = {
  turn?: ConversionTurn;
  context?: ModelConversionResponseContext;
  clientModel?: string;
  effectiveEffort?: string;
  releaseMetadata?: () => void;
};

type MessageScope = { turn: Turn; control: boolean };

type SocketState<T> = {
  socket: ServerWebSocket<T>;
  facade: ServerWebSocket<T>;
  keyId: string;
  current?: Turn;
  failed?: MessageScope;
};

const frameLimit = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function conflictFrame(code: "invalid_request_error" | "inbound_body_too_large" | "server_busy" | "model_conversion_response_error"): string {
  const status = code === "invalid_request_error" ? 400 : code === "inbound_body_too_large" ? 413 : code === "server_busy" ? 503 : 502;
  const message = code === "invalid_request_error" ? "Invalid model conversion request."
    : code === "inbound_body_too_large" ? "Model conversion request exceeds the available body limit."
    : code === "server_busy" ? "Model conversion capacity is currently unavailable."
      : "Model conversion response could not be safely processed.";
  return JSON.stringify({ type: "error", status, error: { type: status < 500 ? "invalid_request_error" : "server_error", code, message }, headers: {} });
}

function rawBytes(raw: string | Buffer): number {
  return typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
}

function applyFrameProjection(frame: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>): () => void {
  const undo: Array<() => void> = [];
  const patch = (object: Record<string, unknown>, key: string, value: unknown, present: boolean) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    undo.push(() => { if (descriptor) Object.defineProperty(object, key, descriptor); else delete object[key]; });
    if (present) Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true });
    else delete object[key];
  };
  const restore = () => { for (const action of undo.reverse()) action(); };
  try {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (Object.hasOwn(before, key) === Object.hasOwn(after, key) && Object.is(before[key], after[key])) continue;
      if (key === "input" && Array.isArray(before.input) && Array.isArray(after.input) && Array.isArray(frame.input)) {
        if (before.input.length !== after.input.length || frame.input.length !== before.input.length) throw new Error("Invalid control projection");
        for (let index = 0; index < before.input.length; index++) {
          if (Object.is(before.input[index], after.input[index])) continue;
          const actual = frame.input[index], next = after.input[index];
          if (!record(actual) || !record(next) || !Object.hasOwn(next, "reasoning")) throw new Error("Invalid control projection");
          patch(actual, "reasoning", next.reasoning, true);
        }
      } else patch(frame, key, after[key], Object.hasOwn(after, key));
    }
    return restore;
  } catch (error) { restore(); throw error; }
}

type WsConversionRuntime<T> = {
  handler: Bun.WebSocketHandler<T>;
  deps: ModelConversionDeps;
  states: WeakMap<ServerWebSocket<T>, SocketState<T>>;
  scope: AsyncLocalStorage<MessageScope>;
  reserve: (bytes: number) => (() => void) | undefined;
};

type WsRulesList = ReturnType<ModelConversionDeps["rules"]["get"]> & {};
type WsConfigSnapshot = ReturnType<ModelConversionDeps["config"]>;
type PreparedWsTurn = { value: Record<string, unknown>; turn: Turn; transformed: string | Buffer<ArrayBuffer> };

function releaseTurn(turn: Turn | undefined): void {
  if (!turn?.releaseMetadata) return;
  if (turn.turn) {
    const { clientMetadata: _clientMetadata, ...identity } = turn.turn;
    turn.turn = identity;
  }
  turn.context = undefined;
  turn.releaseMetadata();
  turn.releaseMetadata = undefined;
}

function sendRestoredWsMessage<T>(
  runtime: WsConversionRuntime<T>,
  state: SocketState<T>,
  target: ServerWebSocket<T>,
  message: string | Uint8Array,
  compress?: boolean,
): number {
  const currentScope = runtime.scope.getStore();
  const turn = currentScope?.turn ?? state.current;
  if (!turn?.turn) return target.send(message, compress);
  const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
  const release = bytes <= frameLimit ? runtime.reserve(bytes * 8 + 1024) : undefined;
  if (!release || typeof message !== "string") {
    release?.();
    const result = target.send(conflictFrame("model_conversion_response_error"));
    target.close(1011, "model conversion response error");
    return result;
  }
  try {
    if (message === "[DONE]") return target.send(message, compress);
    const restored = restoreModelPayload(parseModelConversionJson(message), turn.turn, "responses", turn.context);
    const result = target.send(JSON.stringify(restored), compress);
    const data = target.data as unknown as WsData;
    if (result !== 0 && record(restored)) {
      const terminal = restored.type === "response.completed" || restored.type === "response.failed"
        || restored.type === "response.incomplete" || restored.type === "response.done";
      if ((!data.nativeControl && terminal) || (restored.type === "error" && currentScope?.control === false)) releaseTurn(turn);
    }
    return result;
  } catch {
    const result = target.send(conflictFrame("model_conversion_response_error"));
    target.close(1011, "model conversion response error");
    return result;
  } finally { release(); }
}

function stateForSocket<T>(runtime: WsConversionRuntime<T>, socket: ServerWebSocket<T>): SocketState<T> | undefined {
  const cached = runtime.states.get(socket);
  if (cached) return cached;
  const data = socket.data as unknown as WsData;
  if (!data || data.kind === "live-sideband" || data.kind === "remote-workspace-agent" || data.admission?.kind !== "configured") return undefined;
  if (!runtime.deps.getRules && !runtime.deps.rules.get(data.admission.keyId)?.length) return undefined;
  const state: SocketState<T> = { socket, facade: socket, keyId: data.admission.keyId };
  const methods = new Map<PropertyKey, unknown>();
  state.facade = new Proxy(socket, {
    get(target, key) {
      if (key === "send") {
        if (!methods.has(key)) methods.set(key, (msg: string | Uint8Array, compress?: boolean) => sendRestoredWsMessage(runtime, state, target, msg, compress));
        return methods.get(key);
      }
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (!methods.has(key)) methods.set(key, value.bind(target));
      return methods.get(key);
    },
    set(target, key, value) { return Reflect.set(target, key, value, target); },
  });
  runtime.states.set(socket, state);
  return state;
}

function invokeWsHandler<T>(
  runtime: WsConversionRuntime<T>,
  state: SocketState<T>,
  raw: string | Buffer<ArrayBuffer>,
  context: MessageScope,
): void | Promise<void> {
  return runtime.scope.run(context, () => runtime.handler.message?.call(runtime.handler, state.facade, raw));
}

function decodeWsMessagePayload<T>(
  runtime: WsConversionRuntime<T>,
  raw: string | Buffer<ArrayBuffer>,
  bytes: number,
): { kind: "ok"; scan?: ScannedConversionJson; value: Record<string, unknown>; originalText?: string; releaseFull?: () => void }
| { kind: "busy" }
| { kind: "passthrough"; releaseFull?: () => void } {
  const encoded = typeof raw === "string" ? encoder.encode(raw) : raw;
  try {
    const scan = scanConversionJson(encoded, "responses");
    return { kind: "ok", scan, value: scan.value };
  } catch {
    const releaseFull = runtime.reserve(bytes * 24);
    if (!releaseFull) return { kind: "busy" };
    try {
      const originalText = typeof raw === "string" ? raw : decoder.decode(raw);
      const parsed = JSON.parse(originalText);
      if (!record(parsed)) return { kind: "passthrough", releaseFull };
      return { kind: "ok", value: parsed, originalText, releaseFull };
    } catch {
      return { kind: "passthrough", releaseFull };
    }
  }
}

function buildPreparedWsTurn<T>(
  runtime: WsConversionRuntime<T>, state: SocketState<T>, raw: string | Buffer<ArrayBuffer>,
  scan: ScannedConversionJson | undefined, originalText: string | undefined, value: Record<string, unknown>,
  create: boolean, previous: Turn | undefined, rules: WsRulesList, config: WsConfigSnapshot,
  maxBytes: number, setCandidate: (turn: Turn) => void,
): PreparedWsTurn | undefined {
  try {
    const independentInput = runtime.deps.getRules && create && previous?.turn && !Object.hasOwn(value, "model")
      ? { ...value, model: previous.turn.clientModel } : value;
    const result = convertModelRequest(independentInput, rules, config, runtime.deps.getRules && create ? undefined : previous?.turn, "responses");
    const converted = independentInput !== value && !result.turn ? { value, changed: false } : result;
    if (!record(converted.value)) { state.socket.send(conflictFrame("invalid_request_error")); return undefined; }
    const overlay = !scan && converted.turn ? overlayConvertedJson(originalText!, value, converted.value) : undefined;
    const turn = !create && previous !== undefined
      ? previous
      : allocateNewWsTurn(runtime, state, value, converted.value, converted.turn, scan?.metadata ?? overlay?.metadata, previous);
    if (!turn) return undefined;
    if (create || previous === undefined) setCandidate(turn);
    const transformed = converted.changed ? scan ? applyConversionSpansText(scan, converted.value) : overlay!.text : raw;
    if (rawBytes(transformed) > maxBytes) { state.socket.send(conflictFrame("inbound_body_too_large")); return undefined; }
    return { value: converted.value, turn, transformed };
  } catch {
    state.socket.send(conflictFrame("invalid_request_error"));
    return undefined;
  }
}

function allocateNewWsTurn<T>(
  runtime: WsConversionRuntime<T>, state: SocketState<T>, value: Record<string, unknown>,
  convertedValue: Record<string, unknown>, convertedTurn: ConversionTurn | undefined,
  metadata: Record<string, unknown> | undefined, previous: Turn | undefined,
): Turn | undefined {
  const coreClientMetadata = convertedTurn && record(value.metadata)
    ? JSON.parse(JSON.stringify(value.metadata)) as Record<string, unknown> : undefined;
  const retainedBytes = metadata === undefined || !convertedTurn ? 0
    : 32 * (Buffer.byteLength(JSON.stringify(metadata)) + Buffer.byteLength(JSON.stringify(coreClientMetadata ?? {}))) + 1024;
  const releaseMetadata = retainedBytes ? runtime.reserve(retainedBytes) : undefined;
  if (retainedBytes && !releaseMetadata) { state.socket.send(conflictFrame("server_busy")); return undefined; }
  const nextTurn = convertedTurn ? { ...convertedTurn, clientMetadata: metadata } : undefined;
  const clientModel = typeof value.model === "string" ? value.model : previous?.clientModel;
  const effectiveEffort = record(convertedValue.reasoning) && typeof convertedValue.reasoning.effort === "string"
    ? convertedValue.reasoning.effort : undefined;
  return {
    ...(nextTurn ? { turn: nextTurn } : {}),
    ...(coreClientMetadata ? { context: { coreClientMetadata } } : {}),
    ...(clientModel !== undefined ? { clientModel } : {}),
    ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
    ...(releaseMetadata ? { releaseMetadata } : {}),
  };
}

function dispatchWsNativeContinuation<T>(
  state: SocketState<T>, data: WsData, raw: string | Buffer<ArrayBuffer>, value: Record<string, unknown>,
  previous: Turn | undefined, before: number | undefined, rules: WsRulesList, config: WsConfigSnapshot,
  maxBytes: number, projectedBytes: (projection: Record<string, unknown>) => number,
  prepareTurn: () => PreparedWsTurn | undefined,
  dispatch: (frame: string | Buffer<ArrayBuffer>, context: MessageScope) => void | Promise<void>,
): void | Promise<void> {
  const controlInput: Record<string, unknown> = { ...value, type: "response.steer" };
  if (previous?.turn && Object.hasOwn(value, "reasoning")
    && (value.reasoning === null || (record(value.reasoning) && value.reasoning.effort == null))) {
    controlInput.reasoning = { ...(record(value.reasoning) ? value.reasoning : {}), effort: previous.effectiveEffort ?? previous.turn.maxEffort };
  }
  let controlValue = value;
  let invalidControl = false;
  if (previous?.turn) {
    try {
      const converted = convertModelRequest(controlInput, rules, config, previous.turn, "responses");
      if (record(converted.value)) controlValue = { ...converted.value, type: "response.create" };
    } catch { invalidControl = true; }
  }
  const context: MessageScope = { turn: previous ?? {}, control: true };
  const original = data.nativeControl!;
  const descriptor = Object.getOwnPropertyDescriptor(data, "nativeControl");
  if (!descriptor || !("value" in descriptor) || !descriptor.writable) {
    state.socket.send(conflictFrame("invalid_request_error")); return;
  }
  let restoreRefusedInput: (() => void) | undefined;
  const suppressRefusedResults = (frame: Record<string, unknown>) => {
    const input = Object.getOwnPropertyDescriptor(frame, "input");
    if (!input) return;
    Object.defineProperty(frame, "input", { value: undefined, configurable: true, enumerable: input.enumerable, writable: true });
    restoreRefusedInput = () => Object.defineProperty(frame, "input", input);
  };
  const controlProxy = new Proxy({} as typeof original, {
    get(_target, key) {
      if (key === "continue") return (frame: Record<string, unknown>) => {
        const undo = applyFrameProjection(frame, value, controlValue);
        const inputDescriptor = Object.getOwnPropertyDescriptor(frame, "input");
        if (inputDescriptor && (!("value" in inputDescriptor) || !inputDescriptor.configurable)) {
          undo(); throw new Error("Invalid native continuation input");
        }
        const rejected = Symbol();
        let rejection: "invalid_request_error" | "inbound_body_too_large" | undefined;
        let inputGuarded = true;
        const restoreInput = () => {
          if (!inputGuarded) return;
          if (inputDescriptor) Object.defineProperty(frame, "input", inputDescriptor);
          else delete frame.input;
          inputGuarded = false;
        };
        const validateControl = () => {
          restoreInput();
          if (invalidControl) rejection = "invalid_request_error";
          else if (projectedBytes(controlValue) > maxBytes) rejection = "inbound_body_too_large";
          if (rejection) throw rejected;
        };
        Object.defineProperty(frame, "input", {
          configurable: true, enumerable: inputDescriptor?.enumerable ?? false,
          get() { validateControl(); return inputDescriptor?.value; },
          set(next) { validateControl(); Reflect.set(frame, "input", next); },
        });
        let continued: boolean;
        try {
          continued = original.continue(frame);
          if (continued && inputGuarded) validateControl();
          else restoreInput();
        } catch (error) {
          restoreInput(); undo();
          if (error === rejected && rejection) {
            suppressRefusedResults(frame); state.socket.send(conflictFrame(rejection)); return true;
          }
          throw error;
        }
        if (typeof continued !== "boolean") { undo(); throw new Error("Invalid native continuation result"); }
        if (!continued) {
          undo();
          if (data.turnId !== before || state.current !== previous || data.nativeControl !== controlProxy) {
            throw new Error("Native continuation changed during dispatch");
          }
          const prepared = prepareTurn();
          if (!prepared) { suppressRefusedResults(frame); return true; }
          applyFrameProjection(frame, value, prepared.value);
          context.turn = prepared.turn;
          context.control = false;
          state.current = prepared.turn;
        } else if (previous && record(controlValue.reasoning) && typeof controlValue.reasoning.effort === "string") {
          previous.effectiveEffort = controlValue.reasoning.effort;
        }
        return continued;
      };
      const member = Reflect.get(original, key, original);
      return typeof member === "function" ? member.bind(original) : member;
    },
    set(_target, key, val) { return Reflect.set(original, key, val, original); },
  });
  if (!Reflect.set(data, "nativeControl", controlProxy, data) || data.nativeControl !== controlProxy) {
    state.socket.send(conflictFrame("invalid_request_error")); return;
  }
  try { return dispatch(raw, context); }
  finally {
    restoreRefusedInput?.();
    if (data.nativeControl === controlProxy) Reflect.set(data, "nativeControl", original, data);
  }
}

function isDisallowedControlModelChange(
  control: boolean, continuation: boolean, hasDynamicRules: boolean,
  previous: Turn | undefined, value: Record<string, unknown>,
): boolean {
  return control && (!continuation || !hasDynamicRules) && Boolean(previous?.clientModel)
    && (Boolean(previous?.turn) || !hasDynamicRules) && Object.hasOwn(value, "model")
    && value.model !== previous!.clientModel && value.model !== previous!.turn?.targetModel;
}

function measureProjectedWsBytes(
  scan: ScannedConversionJson | undefined,
  originalText: string | undefined,
  value: Record<string, unknown>,
  projection: Record<string, unknown>,
): number {
  if (!scan) return Buffer.byteLength(overlayConvertedJson(originalText!, value, projection).text);
  const stream = applyConversionSpans(scan, projection);
  const length = conversionStreamByteLength(stream);
  void stream.cancel().catch(() => {});
  return length;
}

function shouldPassthroughWsEarly<T>(
  runtime: WsConversionRuntime<T>,
  data: WsData,
  rules: readonly unknown[],
  currentTurn: Turn | undefined,
  bytes: number,
): boolean {
  if (!rules.length && !currentTurn?.turn) return true;
  if (bytes > MAX_WS_FRAME_BYTES || data.responsesActivity?.closing) return true;
  return Boolean(data.nativeControl && bytes > resolveInboundBodyLimitBytes(runtime.deps.config().maxInboundBodyBytes));
}

function handleWsConversionMessage<T>(
  runtime: WsConversionRuntime<T>,
  state: SocketState<T>,
  raw: string | Buffer<ArrayBuffer>,
): void | Promise<void> {
  state.failed = undefined;
  const data = state.socket.data as unknown as WsData;
  if (!isAdmissionCurrent(data.admission, runtime.deps.config())) return invokeWsHandler(runtime, state, raw, { turn: {}, control: true });
  const rules = (runtime.deps.getRules?.() ?? runtime.deps.rules).get(state.keyId) ?? [];
  const bytes = rawBytes(raw);
  const priorScope = (): MessageScope => ({ turn: state.current ?? {}, control: true });
  if (shouldPassthroughWsEarly(runtime, data, rules, state.current, bytes)) return invokeWsHandler(runtime, state, raw, priorScope());
  const release = runtime.reserve(bytes * 8 + 32 * 1024 * 1024);
  if (!release) { state.socket.send(conflictFrame("server_busy")); return; }
  let invoking = false;
  let failureScope: MessageScope | undefined;
  let releaseFull: (() => void) | undefined;
  let candidate: Turn | undefined;
  let accepted = false;
  const dispatch = (frame: string | Buffer<ArrayBuffer>, context: MessageScope) => {
    invoking = true; failureScope = context; return invokeWsHandler(runtime, state, frame, context);
  };
  try {
    const decoded = decodeWsMessagePayload(runtime, raw, bytes);
    if (decoded.kind === "busy") { state.socket.send(conflictFrame("server_busy")); return; }
    releaseFull = decoded.releaseFull;
    if (decoded.kind === "passthrough") return dispatch(raw, priorScope());
    const { scan, value, originalText } = decoded;
    if (value.type !== "response.create" && value.type !== "response.inject" && value.type !== "response.steer") {
      return dispatch(raw, priorScope());
    }
    const create = value.type === "response.create";
    const control = !create || !!data.nativeControl;
    const previous = state.current;
    const continuation = create && control;
    if (isDisallowedControlModelChange(control, continuation, Boolean(runtime.deps.getRules), previous, value)) {
      state.socket.send(conflictFrame("invalid_request_error")); return;
    }
    if (control && !previous?.turn && (!create || !runtime.deps.getRules)) return dispatch(raw, priorScope());
    const config = runtime.deps.config();
    const maxBytes = Math.min(MAX_WS_FRAME_BYTES, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
    const projectedBytes = (projection: Record<string, unknown>): number => measureProjectedWsBytes(scan, originalText, value, projection);
    const prepareTurn = () => buildPreparedWsTurn(
      runtime, state, raw, scan, originalText, value, create, previous, rules, config, maxBytes, turn => { candidate = turn; },
    );
    const before = data.turnId;
    try {
      if (!continuation) {
        const prepared = prepareTurn();
        if (!prepared) return;
        const context: MessageScope = { turn: prepared.turn, control };
        if (create) state.current = prepared.turn;
        return dispatch(prepared.transformed, context);
      }
      return dispatchWsNativeContinuation(state, data, raw, value, previous, before, rules, config, maxBytes, projectedBytes, prepareTurn, dispatch);
    } finally {
      if (candidate && state.current === candidate) {
        if (data.turnId === before) state.current = previous;
        else { accepted = true; releaseTurn(previous); }
      }
    }
  } catch (error) {
    if (invoking) { state.failed = failureScope; throw error; }
    state.socket.send(conflictFrame("invalid_request_error"));
  } finally {
    if (!accepted) releaseTurn(candidate);
    releaseFull?.();
    release();
  }
}

export function wrapModelConversionWebsocket<T>(handler: Bun.WebSocketHandler<T>, deps: ModelConversionDeps): Bun.WebSocketHandler<T> {
  const capacity = deps.bodyBudget?.capacity() ?? resolveConcurrentInboundBodyLimitBytes(deps.config().maxConcurrentInboundBodyBytes);
  let reserved = 0;
  const runtime: WsConversionRuntime<T> = {
    handler,
    deps,
    states: new WeakMap<ServerWebSocket<T>, SocketState<T>>(),
    scope: new AsyncLocalStorage<MessageScope>(),
    reserve(bytes: number): (() => void) | undefined {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > capacity - reserved) return undefined;
      reserved += bytes;
      let active = true;
      return () => { if (active) { active = false; reserved -= bytes; } };
    },
  };
  return {
    ...handler,
    open(socket) { return handler.open?.call(handler, stateForSocket(runtime, socket)?.facade ?? socket); },
    message(socket, raw) {
      const state = stateForSocket(runtime, socket);
      return state ? handleWsConversionMessage(runtime, state, raw) : handler.message?.call(handler, socket, raw);
    },
    drain(socket) { return handler.drain?.call(handler, stateForSocket(runtime, socket)?.facade ?? socket); },
    close(socket, code, reason) {
      const state = runtime.states.get(socket);
      try { return handler.close?.call(handler, state?.facade ?? socket, code, reason); }
      finally { releaseTurn(state?.current); runtime.states.delete(socket); }
    },
    ping(socket, data) { return handler.ping?.call(handler, stateForSocket(runtime, socket)?.facade ?? socket, data); },
    pong(socket, data) { return handler.pong?.call(handler, stateForSocket(runtime, socket)?.facade ?? socket, data); },
    error(error, socket) {
      if (!socket) return handler.error?.call(handler, error, socket);
      const state = stateForSocket(runtime, socket);
      if (!state?.failed) return handler.error?.call(handler, error, state?.facade ?? socket);
      const turn = state.failed;
      state.failed = undefined;
      return runtime.scope.run(turn, () => handler.error?.call(handler, error, state.facade));
    },
  };
}
