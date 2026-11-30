import { codexTurnStartsNewHistory } from "../../adapters/anthropic/per-message-effort";
import { resolveNativeReasoningRetention } from "../../config/schema/native-reasoning-retention";
import type { ClientToolCatalogRestriction } from "../../lib/empty-tool-catalog";
import { sanitizeLogMetadataString } from "../../lib/redact";
import { anthropicSessionKeyFromParts } from "../../oauth/anthropic-routing";
import { markProtocolEntry, protocolMarkFeatures } from "../../protocols/trace";
import { parseRequest } from "../../responses/parser";
import { markBodyNonPersistable, previousResponseProviderState } from "../../responses/state";
import { evidenceFromBody } from "../../routing/request-evidence";
import type { PolicyRequestEvidence } from "../../routing/evaluator";
import type { RouteResult } from "../../router";
import type { OcxParsedRequest } from "../../types";
import { isAntigravityRoute } from "../antigravity-direct-eligibility";
import { resolveContextPrincipal } from "../auth-cors";
import { parseSyntheticRowId } from "../fast-row";
import {
  assignNativeLogConversationId, fillHermesLogConversationFallback, nativeLogConversationIdFromHeaders,
  reasoningReplayConversationIdFromResponsesRequest, sessionIdHeaderFromRequest,
} from "../request-log-conversation";
import {
  rebindCacheDiagnosticBody, readConfiguredCodexServiceTier, requestLogSpeedLabel,
  type RequestLogContext,
} from "../request-log";
import {
  collectDeclaredBareCustomWireToolNames, collectDeclaredWireToolNames, collectTranslatedHostedToolNames,
  currentTurnWireToolCatalogBody, hasExplicitEmptyToolCatalog,
} from "../responses-undeclared-tool-guard";
import { buildToolBridgeMaps } from "./collaboration";
import type { HandleResponsesOptions, ResponsesRequestContext } from "./core-options";

/** Policy-routing evidence. The direct lane's settings-only body has no conversation to scan. */
export function routeEvidence(options: Pick<HandleResponsesOptions, "directRequest">, parsed: OcxParsedRequest): PolicyRequestEvidence {
  return options.directRequest?.evidence ?? evidenceFromBody(parsed._rawBody);
}

/**
 * Leave the Antigravity direct lane for this request: put the bridge conversation back on the
 * Responses body so every `_rawBody` reader sees what the bridge would have sent, and trace the
 * request as the bridge. The IR conversation already decoded stays: it equals what
 * `parseRequest` builds from the restored body (`tests/protocols/chat-ir-parity.test.ts`).
 */
export function restoreDirectRequestConversation(options: HandleResponsesOptions, body: unknown, logCtx: RequestLogContext): void {
  const direct = options.directRequest;
  if (!direct) return;
  options.directRequest = undefined;
  if (body && typeof body === "object" && !Array.isArray(body)) Object.assign(body, direct.bridgeConversation());
  if (options.clientEncoder) options.clientEncoder = { ...options.clientEncoder, requestLane: "bridge" };
  markProtocolEntry(logCtx, {
    inbound: direct.protocol,
    lane: "bridge",
    reasonCodes: ["not-migrated"],
    features: protocolMarkFeatures(logCtx) ?? [],
  });
}

/**
 * Leave the direct lane as soon as the route stops being the Antigravity route it was decided
 * for. Called after every route assignment, so readers that run between a reroute and dispatch
 * (canonical sanitization, ciphertext stripping, final normalization) see the bridge body.
 */
export function leaveDirectLaneIfRerouted(
  options: HandleResponsesOptions,
  route: Pick<RouteResult, "providerName" | "modelId" | "provider">,
  parsed: OcxParsedRequest,
  logCtx: RequestLogContext,
): void {
  const direct = options.directRequest;
  if (!direct) return;
  if (route.providerName === direct.providerName && route.modelId === direct.modelId && isAntigravityRoute(route)) return;
  restoreDirectRequestConversation(options, parsed._rawBody, logCtx);
}

export function parseResponsesInbound(
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">,
  body: unknown,
  identities: {
    inboundOwnThreadId: string | undefined;
    inboundClientThreadId: string | undefined;
    cursorClientThreadId: string | undefined;
    previousResponseInputExpanded: boolean;
  },
) {
  const { options, config, req, logCtx } = requestContext;
  const { inboundOwnThreadId, inboundClientThreadId, cursorClientThreadId, previousResponseInputExpanded } = identities;
  const inboundWire = options.inboundWire ?? "responses";
  const translatorBudget = options.translatorBudget;
  let parsed = parseRequest(body);
  // Antigravity direct lane: the body carried only the request settings, so the parse above
  // produced them with an empty conversation; the conversation itself comes straight from the
  // client body. The caller catches a decode error in the same way as a parse error.
  if (options.directRequest) parsed = options.directRequest.decode(parsed);
  parsed._nativeReasoningRetention = resolveNativeReasoningRetention(config);
  // Capture before route rewrites or hosted sidecars can add tools; replayed catalogs are history.
  // Direct decoders already own current function names (including legacy Chat functions).
  // Project only those names; bridging the conversation would retain its reasoning twice.
  const catalogBody = options.directRequest && parsed.context.tools?.length
    ? { tools: parsed.context.tools.map(tool => ({ type: "function", name: tool.name })) } : parsed._rawBody;
  const currentCatalog = currentTurnWireToolCatalogBody(catalogBody, parsed._replayPrefixLen);
  // A hosted tool declared this turn authorizes the function name its translation uses.
  const translatedHostedNames = collectTranslatedHostedToolNames(currentCatalog);
  const clientToolCatalogRestriction: ClientToolCatalogRestriction = {
    declaredToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog), ...translatedHostedNames]),
    bareCustomToolNames: collectDeclaredBareCustomWireToolNames(currentCatalog),
    canonicalToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog, { canonicalOnly: true }), ...translatedHostedNames]),
    // Ordinary Responses validation stays with its delivery owner; replay cannot add authority.
    enforceDeclaredToolNames: (inboundWire === "responses" && (parsed._replayPrefixLen ?? 0) > 0)
      || options.clientDeclaredEmptyToolCatalog === true
      || hasExplicitEmptyToolCatalog(currentCatalog),
  };
  if (options.inboundWire === "anthropic") {
    parsed._nativeReasoningReplay = options.nativeReasoningReplay;
    parsed._nativeReasoningMint = options.nativeReasoningMint;
    parsed._anthropicServerTools = options.anthropicServerTools;
    // The lowered named choice serves the wire builder but grants no client or synthetic tool permission.
    if (options.anthropicHostedAdvisorSelection) {
      parsed.options.explicitRootFunctionChoices = [];
      parsed.options.explicitClientToolChoices = [];
    }
    parsed._anthropicServerReplay = options.anthropicServerReplay;
    parsed._anthropicSystemCachePrefix = options.anthropicSystemCachePrefix;
    parsed._anthropicInbound = true;
    if (parsed.options.textFormat?.type === "json_schema") parsed._structuredOutputConformance = true;
  }
  if (options.advisorInternal || options.internalSidecarCall || options.internalDecisionCall) {
    parsed._proxyOwnedSystemPrompt = true;
  }
  // Codex's own "new" turn metadata, for the experimental Anthropic perMessageEffort option (#6895).
  parsed._codexNewHistory = codexTurnStartsNewHistory(body, req.headers, options.inboundTransport);
  parsed._promptCacheKeyIsSharedCohort = options.promptCacheKeyIsSharedCohort;
  // The body may have been rebuilt since the inbound observation (previous-response
  // expansion); alias the parsed raw body to the same draft so the outbound
  // observation at the adapter seam still finds it.
  rebindCacheDiagnosticBody(parsed._rawBody, logCtx.cacheDiagnosticDraft);
  // Captured before any parser mutates it, so both grammars see the client's id.
  const { fastRow, effortRow } = parseSyntheticRowId(parsed.modelId, config);
  if (fastRow) {
    parsed.modelId = fastRow.baseId;
    parsed.options.serviceTier = "priority";
    const raw = parsed._rawBody as Record<string, unknown>;
    raw.model = fastRow.baseId;
    raw.service_tier = "priority";
  }
  if (effortRow) {
    parsed.modelId = effortRow.baseId;
    parsed.options.reasoning = effortRow.effort;
    const raw = parsed._rawBody as Record<string, unknown>;
    const rawReasoning = raw.reasoning;
    raw.model = effortRow.baseId;
    raw.reasoning = {
      ...(rawReasoning && typeof rawReasoning === "object" && !Array.isArray(rawReasoning)
        ? rawReasoning as Record<string, unknown>
        : {}),
      effort: effortRow.effort,
    };
  }
  if (options.comboReplaySnapshot?.recoveredPlaintext) {
    markBodyNonPersistable(parsed._rawBody);
  }
  const beforeToolMaps = translatorBudget.snapshot().currentBytes;
  const toolBridgeMaps = buildToolBridgeMaps(parsed, translatorBudget);
  const toolBridgeRetainedBytes = translatorBudget.snapshot().currentBytes - beforeToolMaps;
  if (previousResponseInputExpanded) parsed._previousResponseInputExpanded = true;
  const providerContinuationCandidate = options.comboReplaySnapshot
    ? options.comboReplaySnapshot.providerContinuation
    : previousResponseProviderState(parsed.previousResponseId);
  if (providerContinuationCandidate) parsed._providerContinuationCandidate = providerContinuationCandidate;
  if (inboundOwnThreadId) parsed._codexOwnThreadId = inboundOwnThreadId;
  if (inboundClientThreadId) {
    parsed._clientThreadId = inboundClientThreadId;
  } else if (
    options.inboundWire === "anthropic"
    && options.promptCacheKeyIsSharedCohort !== true
    && typeof parsed.options.promptCacheKey === "string"
    && parsed.options.promptCacheKey.trim().length > 0
  ) {
    // Claude Code has no Codex parent-thread header, but its metadata.user_id is
    // translated into a stable per-session prompt_cache_key. Use it as the replay
    // thread identity so Gemini thought signatures are remembered by call_id for
    // Anthropic Messages clients too (#1735/#1926). Keep `_clientThreadId` unset so
    // existing provider session-id derivation (first-user-text fallback) is unchanged.
    // Normalize through anthropicSessionKeyFromParts so overlong keys are hashed and
    // trimming matches the affinity/session-key path exactly (no raw >128-char ids).
    const normalizedCacheKey = anthropicSessionKeyFromParts({
      promptCacheKey: parsed.options.promptCacheKey,
      // The enclosing branch already proves this is not the shared cohort.
      promptCacheKeyIsSharedCohort: false,
    });
    if (normalizedCacheKey) parsed._reasoningReplayScope = { clientThreadId: normalizedCacheKey };
  }
  if (cursorClientThreadId) parsed._cursorClientThreadId = cursorClientThreadId;
  if (options.shadowCallIntercepted === true) parsed._cursorIsolateConversation = true;
  if (options.memoryModelPhase !== undefined) {
    parsed._memoryModelPhase = options.memoryModelPhase;
    parsed._cursorIsolateConversation = true;
  }
  if (options.advisorSessionIdentity) parsed._advisorSessionIdentity = options.advisorSessionIdentity;
  return { parsed, toolBridgeMaps, clientToolCatalogRestriction, toolBridgeRetainedBytes };
}

export function prepareResponsesReplayContext(
  parsed: OcxParsedRequest,
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">,
  resolvedConversationId: string | undefined,
): void {
  const { options, config, req, logCtx } = requestContext;
  // _clientThreadId remains the routing/continuation identity supplied by Codex. Replay state uses
  // a dedicated raw conversation namespace so mixed headers that carry the same identity still
  // match, and a shared/synthetic session_id cannot coalesce distinct thread/Cursor conversations.
  // Keep an Anthropic prompt_cache_key scope already bound above (#1735/#1926).
  if (!parsed._reasoningReplayScope) {
    const reasoningReplayConversationId = reasoningReplayConversationIdFromResponsesRequest({
      clientThreadId: parsed._clientThreadId,
      threadIdHeader: req.headers.get("thread-id"),
      cursorConversationId: parsed._cursorConversationId,
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    });
    if (reasoningReplayConversationId) {
      parsed._reasoningReplayScope = { clientThreadId: reasoningReplayConversationId };
    }
  }
  if (parsed._reasoningReplayScope) {
    // Scope replay cells to the caller principal. On loopback, admission carries no identity,
    // so resolve it from an opencodex API key the caller volunteered (same rule as context
    // history ownership). A caller that presents none has no principal, and none is invented:
    // every keyless local process would otherwise share one bucket, and a client-visible cell id
    // would become enough to read another caller's retained search result. Without a principal
    // bridgeSearchReplayScope yields no scope, so nothing is recorded or restored for it. The
    // field is always rewritten so an absent principal also clears one a reused holder carried.
    const clientPrincipalId = options.replayPrincipal
      ? options.replayPrincipal.clientPrincipalId
      : resolveContextPrincipal(req, config, options.admission);
    parsed._reasoningReplayScope = { ...parsed._reasoningReplayScope, clientPrincipalId };
  }
  // Prefer a pre-populated id (routed Claude) over Responses headers that may be
  // absent or synthetically injected (session_id from prompt_cache_key). A Hermes-only id
  // is a log fallback: native resolution replaces it, and it only fills an empty slot.
  assignNativeLogConversationId(logCtx, resolvedConversationId ?? nativeLogConversationIdFromHeaders(req.headers));
  fillHermesLogConversationFallback(logCtx, req.headers);
  // A rewritten turn logs the selector the client asked for, so the usage log never
  // claims the operator typed the fallback model themselves.
  logCtx.requestedModel = options.mainHardLockFallbackOverride?.sourceModel
    ?? options.compactionRoutingOverride?.sourceModel ?? parsed.modelId;
  logCtx.requestedEffort = parsed.options.reasoning;
  // What this request may spend beyond its input, for the durable spend reservation (#4707).
  // Read from the caller rather than from the adapter's serialized body, because the
  // reservation has to exist before the body does. A caller that omits it leaves the
  // provider/model default in charge and reserves only the input estimate; settlement then
  // books the real figure, so the gap is a looser bound up front, never a wrong one after.
  if (typeof parsed.options.maxOutputTokens === "number" && parsed.options.maxOutputTokens > 0) {
    logCtx.spendOutputCeilingTokens = Math.trunc(parsed.options.maxOutputTokens);
  }
  logCtx.callerServiceTier = sanitizeLogMetadataString(parsed.options.serviceTier);
  logCtx.requestedServiceTier = parsed.options.serviceTier;
  logCtx.requestedSpeedLabel = requestLogSpeedLabel(parsed.options.serviceTier);
  logCtx.configuredServiceTier = readConfiguredCodexServiceTier();
  logCtx.configuredSpeedLabel = requestLogSpeedLabel(logCtx.configuredServiceTier);

}
