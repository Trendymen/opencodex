import type { OcxProviderConfig } from "../types";
import type { InboundWire } from "../providers/registry/types";
import { getProviderRegistryEntry } from "../providers/registry";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider, normalizedOpenAiBaseUrl } from "../providers/openai-tiers-destination";
import { readCodexPassthroughConfig, resolveCodexPassthroughPermissions, CODEX_PASSTHROUGH_DEFAULTS, type CodexPassthroughPermissions } from "./codex-passthrough-contract";
import { retainCodexRequestSource, bindCodexRequestSourceItems, type CodexRequestSource } from "./codex-passthrough-source";
import type { DecodedJsonCapture } from "../server/request-decompress";
import type { TranslatorBudget } from "../lib/translator-budget";
import { carryCodexOverloadSource } from "./codex-overload-provenance";

declare const turnBrand: unique symbol;
export type CodexPassthroughTurn = { readonly [turnBrand]: true };
type TurnState = { overrides: Readonly<Record<string, CodexPassthroughPermissions>>; sourceRequired: boolean; source?: CodexRequestSource; released: boolean; activeSelections: number; releaseWhenIdle: boolean };
const turns = new WeakMap<CodexPassthroughTurn, TurnState>();
const responses = new WeakMap<Response, CodexPassthroughPermissions | null>();

function possibleDestination(auth: unknown, base: unknown): boolean {
  const origin = normalizedOpenAiBaseUrl(typeof base === "string" ? base : undefined);
  if (typeof auth !== "string" || !origin) return true;
  return auth === "forward" && origin === CODEX_FORWARD_BASE_URL;
}

function possibleProvider(name: string, provider: OcxProviderConfig): boolean {
  const entry = getProviderRegistryEntry(name);
  return possibleDestination(provider?.authMode, provider?.baseUrl)
    || !!entry && possibleDestination(entry.authKind, entry.baseUrl);
}

function shouldRetainCodexRequestSource(providers: Readonly<Record<string, OcxProviderConfig>>, inboundWire: InboundWire): boolean {
  if (inboundWire !== "responses") return false;
  const entries = Object.entries(providers);
  return entries.length === 0 || entries.some(([name, provider]) => possibleProvider(name, provider));
}

export function captureCodexPassthroughTurn(providers: Readonly<Record<string, OcxProviderConfig>>, inboundWire: InboundWire): CodexPassthroughTurn | undefined {
  if (inboundWire !== "responses") return undefined;
  const sourceRequired = shouldRetainCodexRequestSource(providers, inboundWire);
  const overrides = Object.fromEntries(Object.entries(providers).filter(([name, provider]) => possibleProvider(name, provider))
    .map(([name, provider]) => [name, resolveCodexPassthroughPermissions(readCodexPassthroughConfig(provider?.codexPassthrough).value)]));
  const turn = Object.freeze({}) as CodexPassthroughTurn;
  turns.set(turn, { overrides: Object.freeze(overrides), sourceRequired, released: false, activeSelections: 0, releaseWhenIdle: false });
  return turn;
}

export function resolveCodexPassthroughAttempt(turn: CodexPassthroughTurn | undefined, destination: {
  providerName: string; provider: OcxProviderConfig; inboundWire: InboundWire;
}): CodexPassthroughPermissions | undefined {
  if (!turn || destination.inboundWire !== "responses" || !isCanonicalOpenAiForwardProvider(destination.provider)) return undefined;
  const overrides = turns.get(turn)?.overrides;
  return overrides && Object.hasOwn(overrides, destination.providerName) ? overrides[destination.providerName] : CODEX_PASSTHROUGH_DEFAULTS;
}

export function codexPassthroughStreamPolicy(provider: OcxProviderConfig, permissions: CodexPassthroughPermissions | undefined,
  parsedStream: boolean, clientRequestedStream: boolean): { upstreamRequestsStream: boolean; canonicalBufferedJson: boolean } {
  const normalizedStream = isCanonicalOpenAiForwardProvider(provider) && permissions?.normalizeRequestParameters !== false;
  // Recovery must classify the stream requested upstream, including when ChatGPT omits Content-Type.
  // Parameter normalization forces SSE on the outbound copy without changing the client's preference.
  // JSON clients stay on HTTP so delivery can fold SSE and preserve manual redirect handling.
  return {
    upstreamRequestsStream: parsedStream === true || normalizedStream,
    canonicalBufferedJson: clientRequestedStream !== true && normalizedStream,
  };
}

export function codexPassthroughSourceRequired(turn: CodexPassthroughTurn | undefined): boolean {
  return !!turn && turns.get(turn)?.sourceRequired === true;
}

export function retainCodexPassthroughTurnSource(turn: CodexPassthroughTurn | undefined, capture: DecodedJsonCapture, budget: TranslatorBudget, request?: Request): void {
  const state = turn && turns.get(turn);
  if (!state?.sourceRequired) return;
  if (state.source) { bindCodexRequestSourceItems(state.source, capture.value, request); return; }
  const source = retainCodexRequestSource(capture, budget);
  if (state.released) source.release();
  else state.source = source;
}

export function codexPassthroughRequestSource(turn: CodexPassthroughTurn | undefined): CodexRequestSource | undefined {
  const state = turn && turns.get(turn);
  return state && !state.released ? state.source : undefined;
}

export function enterCodexPassthroughSelection(turn: CodexPassthroughTurn | undefined): () => void {
  const state = turn && turns.get(turn);
  if (!state || state.released) return () => {};
  state.activeSelections += 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    state.activeSelections = Math.max(0, state.activeSelections - 1);
    if (state.activeSelections === 0 && state.releaseWhenIdle) releaseCodexPassthroughTurnSource(turn);
  };
}

export function releaseCodexPassthroughTurnSourceWhenIdle(turn: CodexPassthroughTurn | undefined): boolean {
  const state = turn && turns.get(turn);
  if (!state || state.released) return true;
  if (state.activeSelections > 0) {
    state.releaseWhenIdle = true;
    return false;
  }
  releaseCodexPassthroughTurnSource(turn);
  return true;
}

export function releaseCodexPassthroughTurnSource(turn: CodexPassthroughTurn | undefined): void {
  const state = turn && turns.get(turn);
  if (!state || state.released) return;
  state.released = true;
  state.releaseWhenIdle = false;
  state.source?.release();
  state.source = undefined;
}

export function markCodexPassthroughResponse(response: Response, permissions: CodexPassthroughPermissions | undefined): Response {
  if (permissions) responses.set(response, permissions);
  else responses.delete(response);
  return response;
}

export function codexPassthroughResponsePermissions(response: Response): CodexPassthroughPermissions | undefined {
  return responses.get(response) ?? undefined;
}

export function carryCodexPassthroughResponse(source: Response, target: Response): Response {
  carryCodexOverloadSource(source, target);
  carryReplayRefusal(source, target);
  if (responses.get(source) === null) { responses.set(target, null); return target; }
  return markCodexPassthroughResponse(target, responses.get(source) ?? undefined);
}

export function markCodexPassthroughAttemptResponse(response: Response, turn: CodexPassthroughTurn | undefined,
  destination: Parameters<typeof resolveCodexPassthroughAttempt>[1]): Response {
  if (!responses.has(response)) responses.set(response, resolveCodexPassthroughAttempt(turn, destination) ?? null);
  return response;
}
import { carryReplayRefusal } from "../lib/upstream-retry";
