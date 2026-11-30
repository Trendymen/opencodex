import { effectiveAzureOutputBudget } from "../../adapters/azure";
import { normalizeThinkingOptions } from "../../clients/reasoning-controls";
import { nativeEffortClamp, shouldApplyNativeEffortClamp } from "../../codex/catalog";
import { sanitizeLogMetadataString } from "../../lib/redact";
import type { RouteResult } from "../../router";
import type { InboundWire } from "../../providers/registry";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig, TierDecision } from "../../types";
import {
  resolveCodexModelEntitlements,
  entitledCodexAccountIdsForModel,
} from "../../codex/model-entitlements";
import type { SubagentModelEligibleAccountIds } from "../../codex/subagent-model-fallback";
import { subagentFallbackNeedsModelEntitlements } from "../../codex/subagent-model-fallback";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import { prepareEffortNormalization, stripEmptyLadderEffort, supportedLadderFor } from "../effort-policy";
import { resolveOpenCodeGoTransport } from "../../providers/opencode-go-transport";
import { assignNativeLogConversationId, fillHermesLogConversationFallback, getOrAllocateRequestSessionLane, nativeLogConversationIdFromHeaders, reasoningReplayConversationIdFromResponsesRequest, sessionIdHeaderFromRequest } from "../request-log-conversation";
import { shouldPreparePlaintextV2AgentMessages } from "../../responses/plaintext-v2-agent-messages";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import { hasValidatedActiveReasoningEffort } from "../../responses/parser";
import { responseTierAuthorityForProvider } from "../../providers/openai-tiers-destination";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { applyOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { renameRoutedIdentityInContext } from "../../adapters/identity";
import {
  fastPolicyForModel,
  serviceTierSupportFromPolicy,
  SERVICE_TIER_ADAPTERS,
} from "../../providers/service-tier";
import {
  tierObservationContext,
  decideTier,
  tierValueAfterDecision,
  canonicalFastTierMarker,
} from "../../providers/fastwire";
import { multiAgentGuidanceText, injectDeveloperMessage, collabSurface } from "./collaboration";
import { multiAgentGuidanceEnabled } from "../../config";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { readConfiguredCodexServiceTier, recordAttemptRequestedEffort, requestLogSpeedLabel } from "../request-log";
import type { ResolvedFastPolicy } from "../../providers/fastwire";
import { applyDroidResponsesReasoningDefault } from "../droid-reasoning-default";
import { applyXaiOauthFastModel, xaiOauthFastModelForDecision } from "../../providers/xai-fast-model";
import { isAntigravityRoute } from "../antigravity-direct-eligibility";
import { resolveContextPrincipal } from "../auth-cors";
import { markProtocolEntry, protocolMarkFeatures } from "../../protocols/trace";
import { evidenceFromBody } from "../../routing/request-evidence";
import type { PolicyRequestEvidence } from "../../routing/evaluator";
import type { ResponsesRequestContext } from "./core-options";
import type { ClientToolCatalogRestriction } from "../../lib/empty-tool-catalog";
import {
  collectDeclaredBareCustomWireToolNames,
  collectDeclaredWireToolNames,
  collectTranslatedHostedToolNames,
  currentTurnWireToolCatalogBody,
  hasExplicitEmptyToolCatalog,
} from "../responses-undeclared-tool-guard";

export function snapshotCurrentTurnToolCatalog(
  parsed: OcxParsedRequest,
  options: Pick<HandleResponsesOptions, "directRequest" | "clientDeclaredEmptyToolCatalog">,
  inboundWire: InboundWire,
): ClientToolCatalogRestriction {
  // Capture before route rewrites or hosted sidecars can add tools; replayed catalogs are history.
  // Direct decoders already own current function names (including legacy Chat functions).
  // Project only those names; bridging the conversation would retain its reasoning twice.
  const catalogBody = options.directRequest && parsed.context.tools?.length
    ? { tools: parsed.context.tools.map(tool => ({ type: "function", name: tool.name })) } : parsed._rawBody;
  const currentCatalog = currentTurnWireToolCatalogBody(catalogBody, parsed._replayPrefixLen);
  // A hosted tool declared this turn authorizes the function name its translation uses.
  const translatedHostedNames = collectTranslatedHostedToolNames(currentCatalog);
  return {
    declaredToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog), ...translatedHostedNames]),
    bareCustomToolNames: collectDeclaredBareCustomWireToolNames(currentCatalog),
    canonicalToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog, { canonicalOnly: true }), ...translatedHostedNames]),
    // Ordinary Responses validation stays with its delivery owner; replay cannot add authority.
    enforceDeclaredToolNames: (inboundWire === "responses" && (parsed._replayPrefixLen ?? 0) > 0)
      || options.clientDeclaredEmptyToolCatalog === true
      || hasExplicitEmptyToolCatalog(currentCatalog),
  };
}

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

/** Preview the billed xAI lane without mutating request state or resolving credentials. */
export function previewXaiOauthWireModel(
  parsed: { options: Pick<OcxParsedRequest["options"], "serviceTier"> },
  route: RouteResult,
  config: OcxConfig,
  inboundWire: InboundWire,
): string {
  if (route.providerName !== "xai" || route.provider.authMode !== "oauth") return route.modelId;
  const provider = resolveWireProtocolOverride(
    route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy,
  );
  const policy = fastPolicyForModel(
    provider, route.modelId, route.providerName, inboundWire, config.providers[route.providerName],
  );
  return xaiOauthFastModelForDecision(
    { ...route, provider }, decideTier(policy, config.fastMode, parsed.options.serviceTier),
  ) ?? route.modelId;
}

export const MAX_FAST_WIRE_CAPABILITY_WARNINGS = 256;

export const warnedFastWireCapabilityGaps = new Set<string>();


export function warnFastWireCapabilityGap(providerName: string, modelId: string): void {
  const safeProvider = sanitizeLogMetadataString(providerName) ?? "unknown";
  const safeModel = sanitizeLogMetadataString(modelId) ?? "unknown";
  const key = `${safeProvider}\0${safeModel}`;
  if (warnedFastWireCapabilityGaps.has(key)) return;
  if (warnedFastWireCapabilityGaps.size >= MAX_FAST_WIRE_CAPABILITY_WARNINGS) {
    const oldest = warnedFastWireCapabilityGaps.values().next().value;
    if (oldest !== undefined) warnedFastWireCapabilityGaps.delete(oldest);
  }
  warnedFastWireCapabilityGaps.add(key);
  console.warn(
    `[opencodex] Fast policy for ${safeProvider}/${safeModel} has service-tier capability but no Fast wire; preserving only caller-permitted tier behavior`,
  );
}


/**
 * Keep this trust boundary deliberately narrow: only a key-auth Responses route may consume
 * opaque child-task ciphertext, and the model's final wire override must still be Responses.
 * Callers keep combo attempts on their existing native-only recovery/fail-closed behavior.
 */
export function canPassThroughEncryptedV2AgentTask(
  route: RouteResult,
  inboundWire: InboundWire,
): boolean {
  if (route.combo !== undefined) return false;
  const provider = route.provider;
  if (
    inboundWire !== "responses"
    || provider.allowEncryptedV2AgentTasks !== true
    || (provider.authMode ?? "key") !== "key"
  ) return false;

  return resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    provider,
    inboundWire,
    route.staticPolicy,
  ).adapter === "openai-responses";
}


export async function resolveSubagentFallbackModelEligibility(args: {
  config: OcxConfig;
  fallbackChain: readonly string[] | null;
  nativeMainReadsForbidden: boolean;
  resolver: typeof resolveCodexModelEntitlements;
}): Promise<SubagentModelEligibleAccountIds | undefined> {
  if (!subagentFallbackNeedsModelEntitlements(args.fallbackChain, args.config)) return undefined;
  const excludeAccountIds = args.nativeMainReadsForbidden
    ? new Set([MAIN_CODEX_ACCOUNT_ID])
    : undefined;
  const snapshot = await args.resolver(args.config, { excludeAccountIds });
  return (modelId) => {
    const entitledAccountIds = entitledCodexAccountIdsForModel(snapshot, modelId);
    return entitledAccountIds
      ? new Set([...entitledAccountIds].filter(accountId => !excludeAccountIds?.has(accountId)))
      : undefined;
  };
}


/** Apply display preferences for the adapter that will produce the upstream reply. */
export function applyReasoningDisplayPolicy(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
  inboundWire: InboundWire,
): void {
  const summary = (parsed._rawBody as { reasoning?: { summary?: unknown } } | undefined)?.reasoning?.summary;
  parsed.options.rawReasoningAsSummary = inboundWire === "responses"
    && provider.adapter === "openai-chat" && provider.rawReasoningAsSummary === true
    && summary !== "none";
  if (inboundWire === "responses" && parsed._rawBody) {
    parsed.options.hideThinkingSummary = summary === "none"
      || (!summary && !hasValidatedActiveReasoningEffort(parsed.options)
        && provider.showThinkingSummary !== true && !parsed.options.rawReasoningAsSummary);
  }
  parsed.options.hideRawReasoning = provider.hideRawReasoning === true;
}

/**
 * Apply every route-dependent request mutation against the final selected route.
 * Must run only after subagent fallback has settled the model/provider.
 */
export async function applyFinalRouteRequestNormalization(args: {
  parsed: OcxParsedRequest;
  route: RouteResult;
  config: OcxConfig;
  req: Request;
  logCtx: RequestLogContext;
  inboundWire: InboundWire;
  inboundTransport?: "websocket";
  claudeGoAffinity?: HandleResponsesOptions["claudeGoAffinity"];
  droidDefaultEffort?: HandleResponsesOptions["droidDefaultEffort"];
  deferMultiAgentGuidance?: boolean;
  onDeferredGuidanceReasoning?: (reasoning: OcxParsedRequest["options"]["reasoning"]) => void;
}): Promise<void> {
  const { parsed, route, config, req, logCtx, inboundWire, inboundTransport } = args;
  parsed._chatCompletionsInput = inboundWire === "chat";
  const effortSelector = prepareEffortNormalization(parsed, route);
  if (applyDroidResponsesReasoningDefault(
    parsed._rawBody,
    args.droidDefaultEffort,
    { provider: route.provider, modelId: route.modelId },
  )) parsed.options.reasoning = args.droidDefaultEffort;

  // Only Anthropic message routes retain the Codex-facing selector. Other providers must keep
  // their existing response.model contract even when their public and wire model ids differ.
  // Request preparation assigns the original client label separately for synthetic turns.
  const responseModelId = parsed.modelId;
  const preserveAnthropicResponseModel = route.providerName === "anthropic"
    || route.provider.adapter === "anthropic";
  const finalSelectedModelId = route.modelId;
  const virtualModel = applyOpenAiVirtualModel(parsed, route, logCtx, inboundWire);

  // Apply the routed model id upstream: routing may strip a "<provider>/" namespace.
  if (route.modelId !== parsed.modelId) {
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as { model?: string }).model = route.modelId;
    }
    parsed.modelId = route.modelId;
  }
  // #5221: the parser named the identity sentence from the CLIENT selector, because routing had
  // not run when it read the body, and only the adapters that build their own system text rename
  // it afterwards. Settle it on the id this request really sends, here where that id is final —
  // every dispatch path (passthrough, runTurn, adapter request build) reads the context after
  // this, and a combo child runs this for its own target.
  parsed.context = renameRoutedIdentityInContext(parsed.context, route.modelId);
  // Transport-neutral reliability policy (#875): applies to any Responses
  // upstream whose final adapter is openai-responses, not only WS turns.
  const responsesUpstreamStreaming = route.staticPolicy.model.responsesUpstreamStreaming;

  // Preserve the routed destination for Go recognition, then settle the wire before
  // deriving protocol-scoped affinity. Recognition must not inspect the flipped adapter.
  const routedProvider = route.provider;
  const wireProvider = resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    routedProvider,
    inboundWire,
    route.staticPolicy,
  );
  route.provider = resolveOpenCodeGoTransport(wireProvider,
    args.claudeGoAffinity ? args.claudeGoAffinity.sessionLane : getOrAllocateRequestSessionLane(req),
    routedProvider);
  parsed._plaintextV2AgentMessages = shouldPreparePlaintextV2AgentMessages({
    enabled: parsed._plaintextV2Decision === true && isPlaintextV2AgentMessagesEnabled(config),
    inboundWire,
    canonicalChatGpt: isCanonicalOpenAiForwardProvider(route.provider),
    requestBody: parsed._rawBody,
  });
  if (parsed._plaintextV2AgentMessages) parsed._plaintextV2EverPrepared = true;
  applyReasoningDisplayPolicy(parsed, route.provider, inboundWire);
  if (preserveAnthropicResponseModel) parsed._responseModelId = responseModelId;
  logCtx.model = virtualModel?.selectedModelId ?? route.modelId;
  logCtx.provider = route.providerName;
  logCtx.spendPoolId = route.providerName;
  // Admission precedes adapter serialization. Reserve the same explicit output cap
  // the final destination will send, and recompute from the caller on every fallback.
  const rawBudget = parsed._rawBody && typeof parsed._rawBody === "object"
    ? (parsed._rawBody as { max_output_tokens?: unknown }).max_output_tokens : undefined;
  const outputBudget = effectiveAzureOutputBudget(route.provider,
    route.provider.adapter === "azure" || route.provider.adapter === "azure-openai"
      ? rawBudget : parsed.options.maxOutputTokens);
  if (typeof outputBudget === "number" && outputBudget > 0) {
    logCtx.spendOutputCeilingTokens = Math.trunc(outputBudget);
  }
  logCtx.providerAdapter = route.provider.adapter;
  logCtx.routeDecision = route.routeDecision;
  logCtx.policyEligibility = route.policyEligibility;
  if (route.routeReason === "model-alias" || route.modelId !== responseModelId && responseModelId.includes("/")) logCtx.requestedAlias = responseModelId;

  if (responsesUpstreamStreaming === false && route.provider.adapter === "openai-responses") {
    parsed.stream = false;
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as Record<string, unknown>).stream = false;
    }
  }

  // Generic Responses clients (e.g. AI-SDK apps) omit `store`, but the canonical
  // forward Codex backend rejects a native request without an explicit store:false.
  // Default it only there — every other Responses upstream (key-auth providers and
  // custom forward gateways) intentionally keeps the omitted-store server-side
  // default for previous_response_id reuse — and never override an explicit value.
  if (
    isCanonicalOpenAiForwardProvider(route.provider)
    && parsed._rawBody && typeof parsed._rawBody === "object"
    && (parsed._rawBody as Record<string, unknown>).store === undefined
  ) {
    (parsed._rawBody as Record<string, unknown>).store = false;
  }

  if (parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId) {
    logCtx.resolvedModel = route.modelId;
    logCtx.wireModel = route.modelId;
    logCtx.responseModelEcho = parsed._responseModelId;
    logCtx.preserveResolvedModelFromRoute = true;
  }

  // Resolve Fast policy after the final route/wire settles. A1 records the decision on parsed
  // options; the Responses adapter owns the final outbound body write.
  const fastPolicy = fastPolicyForModel(
    route.provider,
    route.modelId,
    route.providerName,
    inboundWire,
    config.providers[route.providerName],
  );
  const modelServiceTierSupport = serviceTierSupportFromPolicy(fastPolicy);
  const callerTier = parsed.options.serviceTier;
  // Capture destination evidence policy separately from the unchanged outbound Fast decision.
  parsed.options.tierObservation = tierObservationContext(
    fastPolicy,
    config.fastMode,
    callerTier,
    responseTierAuthorityForProvider(route.provider),
  );
  parsed.options.tierDecision = decideTier(fastPolicy, config.fastMode, callerTier);
  parsed.options.serviceTier = tierValueAfterDecision(parsed.options.tierDecision, callerTier);
  if (fastPolicy.capability === true && fastPolicy.fastWire === null) {
    warnFastWireCapabilityGap(route.providerName, route.modelId);
  }
  applyServiceTierGate(
    route.provider,
    parsed._rawBody,
    parsed.options,
    route.modelId,
    route.providerName,
    inboundWire,
    fastPolicy,
  );
  // xAI OAuth Fast is a serving-lane switch: serialize the variant id, keep the logical id for policy.
  applyXaiOauthFastModel(parsed, route, logCtx);
  if (modelServiceTierSupport === false) {
    logCtx.requestedServiceTier = undefined;
    logCtx.requestedSpeedLabel = undefined;
  }

  if (args.deferMultiAgentGuidance && isCanonicalOpenAiForwardProvider(route.provider)) {
    args.onDeferredGuidanceReasoning?.(parsed.options.reasoning);
  } else await applyRoutedMultiAgentGuidance(parsed, route, config);

  {
    const { applyPinnedEffort } = await import("../effort-policy");
    const pinned = applyPinnedEffort(parsed, route, config, effortSelector);
    if (pinned) {
      logCtx.requestedEffort = pinned.from ? `${pinned.from}->${pinned.to}` : pinned.to;
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(`[opencodex] ${route.modelId}: pinned reasoning effort applied (${pinned.from ?? "none"} -> ${pinned.to})`);
      }
    }
  }

  {
    // Last word on a memory turn's effort: the phase setting is more specific than a provider-wide
    // pin, and Codex hard-codes the phase effort with no config key of its own.
    const phase = parsed._memoryModelPhase;
    if (phase) {
      const { applyMemoryModelEffort } = await import("./memory-models");
      const applied = applyMemoryModelEffort(parsed, config, phase);
      if (applied) {
        logCtx.requestedEffort = applied.from ? `${applied.from}->${applied.to}` : applied.to;
        if (isInjectionDebugEnabled()) {
          injectionDebugLog(`[opencodex] ${route.modelId}: memory ${phase} effort applied (${applied.from ?? "none"} -> ${applied.to})`);
        }
      }
    }
  }

  {
    // Native passthrough keeps its snapshot-owned effort contract, including saved exclusions.
    if (!shouldApplyNativeEffortClamp(route.providerName, route.provider, finalSelectedModelId)) {
      const previousEffort = parsed.options.reasoning;
      const previousThinkingEnabled = parsed.options.thinkingEnabled;
      normalizeThinkingOptions(route.provider, route.modelId, parsed.options);
      const raw = parsed._rawBody as { reasoning?: unknown } | undefined;
      if (previousEffort !== undefined && parsed.options.reasoning === undefined) {
        if (raw) raw.reasoning = stripEmptyLadderEffort(raw.reasoning, []);
      }
      if (previousThinkingEnabled !== undefined && parsed.options.thinkingEnabled === undefined
        && raw?.reasoning && typeof raw.reasoning === "object" && !Array.isArray(raw.reasoning)) {
        delete (raw.reasoning as { enabled?: boolean }).enabled;
        if (Object.keys(raw.reasoning).length === 0) delete raw.reasoning;
      }
    }
    const { applyEffortCap, effortCapAppliesTo, supportedLadderFor } = await import("../effort-policy");
    const surface = collabSurface(parsed);
    if (effortCapAppliesTo(surface, req.headers, config, parsed._compactionRequest === true)) {
      const capped = applyEffortCap(parsed, req.headers, config, supportedLadderFor(route));
      if (capped) {
        logCtx.requestedEffort = `${capped.from}->${capped.to}`;
        if (isInjectionDebugEnabled()) {
          injectionDebugLog(`[opencodex] ${route.modelId}: effort cap applied (${capped.from} -> ${capped.to}, ${capped.subagent ? "sub-agent" : "main"} turn)`);
        }
      }
    } else if (isInjectionDebugEnabled() && (config.effortCap || config.subagentEffortCap)) {
      injectionDebugLog(`[opencodex] ${route.modelId}: effort cap skipped (surface=${surface ?? "none"}, v2 feature only)`);
    }
  }

  {
    const raw = parsed._rawBody as { reasoning?: { effort?: string } } | undefined;
    // The parser folds `ultra` to `max` only in options.reasoning; the passthrough adapter
    // serializes the raw body, so a raw `ultra` must reach the clamp itself (#7590).
    const rawUltra = raw?.reasoning && typeof raw.reasoning === "object" && raw.reasoning.effort === "ultra";
    const clamped = shouldApplyNativeEffortClamp(route.providerName, route.provider, finalSelectedModelId)
      ? nativeEffortClamp(route.modelId, rawUltra ? "ultra" : parsed.options.reasoning)
      : null;
    if (clamped) {
      parsed.options.reasoning = clamped;
      if (raw?.reasoning && typeof raw.reasoning === "object") raw.reasoning.effort = clamped;
      logCtx.requestedEffort = `${logCtx.requestedEffort ?? (rawUltra ? "ultra" : "max")}->${clamped}`;
    }
  }
  // Chat ingress cannot strip effort against a provisional policy pick. Apply the
  // concrete target's restriction to BOTH adapter options and the raw wire copy;
  // policy-fallback retains the original body before this attempt-local mutation.
  if (inboundWire === "chat" && supportedLadderFor(route)?.length === 0) {
    parsed.options.reasoning = undefined;
    const raw = parsed._rawBody as { reasoning?: unknown } | undefined;
    if (raw) {
      const reasoning = stripEmptyLadderEffort(raw.reasoning, []);
      if (reasoning === undefined) delete raw.reasoning;
      else raw.reasoning = reasoning;
    }
  }
  recordAttemptRequestedEffort(logCtx);
  logCtx.modelSupportsServiceTier = SERVICE_TIER_ADAPTERS.has(route.provider.adapter)
    ? modelServiceTierSupport
    : undefined;
}

export async function applyRoutedMultiAgentGuidance(parsed: OcxParsedRequest, route: RouteResult, config: OcxConfig,
  deferredReasoning?: { value: OcxParsedRequest["options"]["reasoning"] }): Promise<void> {
  const selected = deferredReasoning ? { ...parsed, options: { ...parsed.options, reasoning: deferredReasoning.value } } : parsed;
  const guidance = await multiAgentGuidanceText(selected, {
    multiAgentGuidanceEnabled: config.multiAgentGuidanceEnabled,
    codexAccountNamespace: route.codexAccountNamespace,
    injectionModel: config.injectionModel,
    injectionEffort: config.injectionEffort,
    subagentModels: config.subagentModels,
    subagentModelFallback: config.subagentModelFallback,
    injectionPrompt: config.injectionPrompt,
  });
  if (guidance) {
    injectDeveloperMessage(parsed, guidance);
    if (isInjectionDebugEnabled()) {
      injectionDebugLog(`[opencodex] ${route.modelId}: multi-agent guidance injected (surface=${collabSurface(selected)}, guidanceEnabled=${multiAgentGuidanceEnabled(config)}, ${guidance.length} chars)`);
    }
  } else if (isInjectionDebugEnabled() && collabSurface(selected) !== null) {
    injectionDebugLog(`[opencodex] ${route.modelId}: collab surface=${collabSurface(selected)}, guidance silent (effort=${selected.options.reasoning ?? "unset"}, injectionModel=${config.injectionModel ?? "unset"})`);
  }
}


/**
 * Service-tier capability gate, applied after the final route/wire is settled. A
 * provider explicitly documented as NOT supporting `service_tier` must never
 * receive it: strip the field and clear the logging value even when the caller
 * supplied one (fail closed). A policy-produced canonical Fast decision has
 * already passed capability validation and cannot be vetoed by Chat's caller
 * forwarding permission. On unclassified routes every caller tier remains subject
 * to `forwardCallerTier`.
 */
export function applyServiceTierGate(
  provider: OcxProviderConfig,
  rawBody: unknown,
  options: { serviceTier?: string; tierDecision?: TierDecision },
  modelId?: string,
  providerName?: string,
  inbound: InboundWire = "responses",
  resolvedPolicy?: ResolvedFastPolicy,
): void {
  // A direct unit caller without a model id retains the historical tri-state behavior for
  // adapters outside the OpenAI service-tier family. Once a model is known, resolve the final
  // model adapter as well: an explicit override to Anthropic (or another non-OpenAI wire) must
  // not carry a caller-supplied `service_tier` through a route that cannot forward it.
  if (modelId === undefined && !SERVICE_TIER_ADAPTERS.has(provider.adapter)) return;
  const policy = modelId === undefined
    ? undefined
    : resolvedPolicy ?? fastPolicyForModel(provider, modelId, providerName, inbound);
  const forwardCallerTier = modelId === undefined
    ? provider.supportsServiceTier !== false
    : policy!.forwardCallerTier;
  const rawTier = rawBody && typeof rawBody === "object"
    ? (rawBody as Record<string, unknown>).service_tier
    : undefined;
  const canonicalDecision = options.tierDecision?.kind === "set";
  const callerTierIsForeign = rawTier !== undefined
    && (typeof rawTier !== "string" || canonicalFastTierMarker(rawTier) === undefined);
  const dropForeignCallerTier = policy?.capability === true
    && policy.fastWire?.kind === "service-tier"
    && policy.fastWire?.foreignCallerTiers === "drop"
    && callerTierIsForeign;
  if (policy && policy.capability !== false && canonicalDecision) return;
  if (forwardCallerTier && !dropForeignCallerTier) return;
  if (rawBody && typeof rawBody === "object") {
    delete (rawBody as Record<string, unknown>).service_tier;
  }
  options.serviceTier = undefined;
}
