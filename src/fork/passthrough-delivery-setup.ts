import { releaseCodexAuthContextProbeLease } from "../codex/auth-context";
import { isReplayRefusalResponse, markResponseNonReplayable } from "../lib/upstream-retry";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { isXaiGrokOAuth } from "../providers/xai-privacy-mode";
import { createSseInspector, relaySseWithFailedTail, relayWithAbort } from "../server/relay";
import { noteRelaySyntheticTail } from "../server/request-log-terminal-status";
import { consumeComboFailure } from "../server/responses/core-combo-failure";
import { resolveStallTimeoutMs } from "../stall-timeout";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "../server/responses/core-options";
import { readDisplaySafeErrorText } from "../server/responses/core-errors";
import type {
  PassthroughDeliveryEffects,
  PassthroughDeliveryExchange,
  PassthroughDeliveryRequestState,
} from "../server/responses/passthrough-quota-outcomes";
import { isCodexWsPreludeProjection, isCodexWsUpstreamResponse } from "../server/responses/ws-upstream";
import { codexLocalFailure } from "./codex-passthrough-local-errors";
import { relayUnmodifiedCodexSse, syncPassthroughUpstreamHttpStatus } from "./codex-passthrough-response";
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
  request: PassthroughDeliveryExchange["request"];
  nativeExchange: Omit<PassthroughDeliveryExchange, "request">;
  upstreamResponse: Response;
}) {
  const { requestContext, admissionState, requestState, responseEffects, request, nativeExchange, upstreamResponse } = args;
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
    enabled: codexPermissions !== undefined, outboundHeaders: request?.headers, callerHeaders: req.headers,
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
    inboundObserver: nativeExchange.inboundDebugObserver, requestUrl: request?.url,
    model: route.modelId, threadIdTag: request?.threadIdTag, httpStatus: upstreamResponse.status,
  });
  const inferResponsesMessagePhases = codexPermissions?.backfillResponseFields !== false
    && routeUsesResponsesMessagePhaseInference(route.provider, route.modelId);
  return {
    kimiDelivery, reasoningSummary, codexPermissions, privateDelivery,
    canonicalBufferedJson, debugHelper, inferResponsesMessagePhases,
  };
}

export async function readForkPassthroughUpstreamError(args: {
  upstreamResponse: Response;
  headers: Headers;
  passthroughCt: string | null;
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "options">;
  requestState: Pick<PassthroughDeliveryRequestState, "route">;
  upstream: AbortController;
  codexPermissions: ReturnType<typeof resolveCodexPassthroughAttempt>;
  privateDelivery: ReturnType<typeof createCodexPassthroughPrivateDelivery>;
}): Promise<{ kind: "response"; response: Response } | { kind: "errorText"; errorText: string; grokOAuth: boolean }> {
  const { upstreamResponse, headers, passthroughCt, requestContext, requestState, upstream, codexPermissions, privateDelivery } = args;
  const { logCtx, options } = requestContext;
  const { route } = requestState;
  if (codexPermissions?.redactUpstreamErrors === false && !(upstreamResponse.status === 413 && codexPermissions.synthesizeTerminalFailure)) {
    return {
      kind: "response",
      response: await privateDelivery.buildProtectedResponse(upstreamResponse, headers, () => relayWithAbort(upstreamResponse.body, upstream)),
    };
  }
  const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
  const comboPrivate = privateDelivery.comboArgs(passthroughCt, headers);
  if (options.comboAttempt) {
    const comboCause: Pick<typeof logCtx, "causeHint"> = {};
    const failureResult = await privateDelivery.runProtected(() =>
      consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth, comboPrivate?.protect, comboPrivate?.headers, comboPrivate?.deadlines));
    if (!failureResult.ok) return { kind: "response", response: failureResult.failed };
    const failure = failureResult.value;
    if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
    options.onConsumedComboFailure?.(failure);
    return { kind: "response", response: failure.response };
  }
  const errorTextResult = await privateDelivery.runProtected(() =>
    privateDelivery.readErrorText(upstreamResponse, () => readDisplaySafeErrorText(upstreamResponse, upstream.signal, "")));
  if (!errorTextResult.ok) return { kind: "response", response: errorTextResult.failed };
  return { kind: "errorText", errorText: errorTextResult.value, grokOAuth };
}

export function buildForkTeeClientBody(args: {
  rewrittenBody: ReadableStream<Uint8Array>;
  upstream: AbortController;
  clientGone: AbortController;
  responseEffects: PassthroughDeliveryEffects;
  logCtx: ResponsesRequestContext["logCtx"];
  codexSafetyBufferingOptions: PassthroughDeliveryExchange["codexSafetyBufferingOptions"];
  synthesizedCopyMask: Parameters<typeof relaySseWithFailedTail>[3] extends infer O ? O extends { maskCredential?: infer M } ? M : never : never;
  forwardedEvidenceRedaction: Parameters<typeof relaySseWithFailedTail>[3] extends infer O ? O extends { redactForwardedEvidence?: infer R } ? R : never : never;
  codexPermissions: ReturnType<typeof resolveCodexPassthroughAttempt>;
  debugHelper: ReturnType<typeof createPassthroughResponsesDebugHelper>;
}): ReadableStream<Uint8Array> {
  const { rewrittenBody, upstream, clientGone, responseEffects, logCtx, codexSafetyBufferingOptions, synthesizedCopyMask, forwardedEvidenceRedaction, codexPermissions, debugHelper } = args;
  const onCancel = (reason?: unknown) => {
    responseEffects.responseCompletionCancelled = true;
    clientGone.abort(reason);
  };
  const body = codexPermissions?.synthesizeTerminalFailure === false
    ? relayUnmodifiedCodexSse(rewrittenBody, upstream, createSseInspector({ allowResponseDone: true }), onCancel)
    : relaySseWithFailedTail(rewrittenBody, upstream, onCancel, {
      upstreamError: logCtx.upstreamError,
      terminalBoundary: codexSafetyBufferingOptions,
      maskCredential: synthesizedCopyMask,
      redactForwardedEvidence: forwardedEvidenceRedaction,
      onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict),
    });
  return debugHelper.observeDownstreamSse(body);
}
