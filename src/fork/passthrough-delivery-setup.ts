import { releaseCodexAuthContextProbeLease } from "../codex/auth-context";
import { hasResponseMediaType } from "../lib/http-response-semantics";
import { isReplayRefusalResponse, markResponseNonReplayable } from "../lib/upstream-retry";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { trackStreamLifetime } from "../server/lifecycle";
import { createSseInspector } from "../server/relay";
import { consumeComboFailure } from "../server/responses/core-combo-failure";
import { isNativeControlResponse } from "../server/responses/native-response-control";
import { classifyPlaintextV2SseResponse } from "../server/responses/passthrough-plaintext-sse";
import { resolveStallTimeoutMs } from "../stall-timeout";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "../server/responses/core-options";
import type {
  PassthroughDeliveryDeps,
  PassthroughDeliveryEffects,
  PassthroughDeliveryExchange,
  PassthroughDeliveryRequestState,
} from "../server/responses/passthrough-quota-outcomes";
import { isCodexWsPreludeProjection, isCodexWsUpstreamResponse } from "../server/responses/ws-upstream";
import { codexLocalFailure } from "./codex-passthrough-local-errors";
import { syncPassthroughUpstreamHttpStatus } from "./codex-passthrough-response";
import { createCodexPassthroughPrivateDelivery } from "./codex-passthrough-secrets";
import { resolveCodexPassthroughAttempt } from "./codex-passthrough-turn";
import { createPassthroughResponsesDebugHelper } from "./inbound-response-debug";
import { createKimiDeliveryHandlers } from "./kimi-passthrough-response";
import { createPassthroughReasoningSummary } from "./passthrough-reasoning-summary";
import { routeUsesResponsesMessagePhaseInference } from "./responses-message-phase";

export function prepareForkPassthroughDelivery(args: {
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: PassthroughDeliveryRequestState;
  responseEffects: PassthroughDeliveryEffects;
  requestMeta: Partial<Pick<PassthroughDeliveryExchange["request"], "headers" | "url" | "threadIdTag">>;
  nativeExchange: Omit<PassthroughDeliveryExchange, "request">;
  upstreamResponse: Response;
}) {
  const { requestContext, admissionState, requestState, responseEffects, requestMeta, nativeExchange, upstreamResponse } = args;
  const { logCtx, config, options, req } = requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget, inboundWire } = requestState;
  const kimiDelivery = createKimiDeliveryHandlers({
    provider: route.provider, modelId: route.modelId, plaintextDecision: parsed._plaintextV2Decision,
    schemas: nativeExchange.functionRepairSchemas,
    aliases: () => [responseEffects.routedNamespaceToolAliases, nativeExchange.authorizedBareNamespaceToolAliases],
    budget: translatorBudget, logCtx,
  });
  const reasoningSummary = createPassthroughReasoningSummary(parsed._rawBody, route.provider, route.modelId, inboundWire, translatorBudget);
  syncPassthroughUpstreamHttpStatus(
    logCtx,
    upstreamResponse.status,
    !isReplayRefusalResponse(upstreamResponse)
      && !codexLocalFailure(upstreamResponse)
      && !isCodexWsPreludeProjection(upstreamResponse)
      && !isCodexWsUpstreamResponse(upstreamResponse),
  );
  const codexPermissions = resolveCodexPassthroughAttempt(options.codexPassthroughTurn, {
    providerName: route.providerName, provider: route.provider, inboundWire,
  });
  const privateDelivery = createCodexPassthroughPrivateDelivery({
    enabled: codexPermissions !== undefined, outboundHeaders: requestMeta.headers, callerHeaders: req.headers,
    authCtx: admissionState.authCtx, substituteMainCredential: requestState.substituteMainCredential,
    configuredHeaders: route.provider.headers, translatorBudget,
    privateErrorBodyReadDeadline: codexPermissions?.privateErrorBodyReadDeadline,
    privateSseReadDeadline: codexPermissions?.privateSseReadDeadline,
    stallTimeoutMs: resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
    upstream: nativeExchange.upstream, clientSignal: options.abortSignal ?? req.signal, logCtx,
    onNativePassthroughTerminal: options.onNativePassthroughTerminal,
    onAbortCleanup: () => {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      nativeExchange.nestedExecInspection?.dispose();
      nativeExchange.nestedExecRepairCoordinator?.dispose();
    },
    markNonReplayable: markResponseNonReplayable,
  });
  const canonicalBufferedJson = clientRequestedStream !== true
    && isCanonicalOpenAiForwardProvider(route.provider)
    && codexPermissions?.normalizeRequestParameters !== false;
  const debugHelper = createPassthroughResponsesDebugHelper({
    inboundObserver: nativeExchange.inboundDebugObserver, requestUrl: requestMeta.url,
    model: route.modelId, threadIdTag: requestMeta.threadIdTag, httpStatus: upstreamResponse.status,
  });
  const inferResponsesMessagePhases = codexPermissions?.backfillResponseFields !== false
    && routeUsesResponsesMessagePhaseInference(route.provider, route.modelId);
  return {
    kimiDelivery, reasoningSummary, codexPermissions, privateDelivery,
    canonicalBufferedJson, debugHelper, inferResponsesMessagePhases,
  };
}

export async function deliverNativeControlStream(
  deps: PassthroughDeliveryDeps,
  upstreamResponse: Response,
  headers: Headers,
): Promise<Response> {
  const { options } = deps.requestContext;
  options.nativeControl!.relayActive = true;
  deps.responseEffects.commitReasoningReplayServingRoute(deps.nativeExchange.request.headers);
  const protectedBodyResult = await deps.privateDelivery.runProtected(() => deps.privateDelivery.protectSse(upstreamResponse.body!));
  if (!protectedBodyResult.ok) return protectedBodyResult.failed;
  const body = trackStreamLifetime(protectedBodyResult.value, deps.nativeExchange.upstream, undefined, options.turnAdmissionLease);
  return new Response(body, { status: upstreamResponse.status, headers });
}

export async function feedBufferedEffectInspectorChunks(
  rawBytes: Uint8Array,
  effectInspector: ReturnType<typeof createSseInspector>,
  signal: AbortSignal,
): Promise<boolean> {
  for (let offset = 0; offset < rawBytes.byteLength; offset += 64 * 1024) {
    if (signal.aborted) return false;
    effectInspector.feed(rawBytes.subarray(offset, Math.min(rawBytes.byteLength, offset + 64 * 1024)));
    if (offset > 0 && offset % (1024 * 1024) === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (signal.aborted) return false;
    }
  }
  return !signal.aborted;
}

export async function maybeClassifyPlaintextV2SseResponse(args: {
  upstreamResponse: Response;
  plaintextV2ToolCount: number;
  streamOrBuffered: boolean;
  hasNativeControl: boolean;
  stallTimeoutSec: number | undefined;
  localUpstream: boolean;
  signal: AbortSignal;
}): Promise<Response> {
  const { upstreamResponse, plaintextV2ToolCount, streamOrBuffered, hasNativeControl, stallTimeoutSec, localUpstream, signal } = args;
  if (plaintextV2ToolCount === 0 || !upstreamResponse.ok || !upstreamResponse.body
    || !streamOrBuffered || hasResponseMediaType(upstreamResponse.headers, "text/event-stream")
    || hasResponseMediaType(upstreamResponse.headers, "application/json") || isCodexWsUpstreamResponse(upstreamResponse)
    || (hasNativeControl && isNativeControlResponse(upstreamResponse))) {
    return upstreamResponse;
  }
  return classifyPlaintextV2SseResponse(upstreamResponse, {
    timeoutMs: resolveStallTimeoutMs(stallTimeoutSec, { localUpstream }),
    signal,
  });
}

export async function readForkPassthroughComboError(args: {
  upstreamResponse: Response;
  headers: Headers;
  passthroughCt: string | null;
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "options">;
  grokOAuth: boolean;
  privateDelivery: ReturnType<typeof createCodexPassthroughPrivateDelivery>;
}): Promise<Response> {
  const { upstreamResponse, headers, passthroughCt, requestContext: { logCtx, options }, grokOAuth, privateDelivery } = args;
  const comboPrivate = privateDelivery.comboArgs(passthroughCt, headers);
  const comboCause: Pick<typeof logCtx, "causeHint"> = {};
  const failureResult = await privateDelivery.runProtected(() =>
    consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth, comboPrivate?.protect, comboPrivate?.headers, comboPrivate?.deadlines));
  if (!failureResult.ok) return failureResult.failed;
  const failure = failureResult.value;
  if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
  options.onConsumedComboFailure?.(failure);
  return failure.response;
}
