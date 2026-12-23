import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { isWin32EagerRewrite, selectEagerPath } from "../../lib/bun-stream-caps";
import { carryProxyError } from "../../lib/client-error-body";
import { clientFacingModelText } from "../../lib/error-destination";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { markPacedStream } from "../../lib/paced-stream";
import type { AuxiliaryModelSend } from "../../lib/request-execution-budget";
import { guardResponseBodyInactivity, isResponseBodyInactivityGuarded } from "../../lib/response-body-inactivity";
import { applyTerminalRefusalClientHeaders, hasExplicitClientReplayVeto, isNonReplayableResponse, isReplayRefusalResponse, markResponseNonReplayable, requireClientReplayVeto } from "../../lib/upstream-retry";
import { rendersArkQuotaAsClientError } from "../../fork/ark-quota-display";
import { markCodexOverloadSource, resolvePassthroughCodexOverloadSource } from "../../fork/codex-overload-provenance";
import { codexLocalFailure } from "../../fork/codex-passthrough-local-errors";
import { relayUnmodifiedCodexSse, syncPassthroughUpstreamHttpStatus } from "../../fork/codex-passthrough-response";
import { createCodexPassthroughPrivateDelivery } from "../../fork/codex-passthrough-secrets";
import { resolveCodexPassthroughAttempt } from "../../fork/codex-passthrough-turn";
import { createPassthroughResponsesDebugHelper } from "../../fork/inbound-response-debug";
import { createKimiDeliveryHandlers } from "../../fork/kimi-passthrough-response";
import { createPassthroughReasoningSummary } from "../../fork/passthrough-reasoning-summary";
import { routeUsesResponsesMessagePhaseInference } from "../../fork/responses-message-phase";
import { stampMetaMusePlanRefusal } from "../../providers/meta-muse-plan-refusal";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import { isXaiGrokCliResponsesDestination, isXaiResponsesDestination } from "../../providers/xai-transport";
import { explicitStallTimeoutMs, resolveStallTimeoutMs } from "../../stall-timeout";
import { isUsageDebugEnabled } from "../../usage/debug";
import { routeKnownModels } from "../../usage/log";
import { createPassthroughWebSearchBridgeStream, planPassthroughWebSearchBridge, resolvePassthroughWebSearchBridgeAuth } from "../../web-search/passthrough-bridge";
import { createGrokUpstreamEnvelopeEchoBlockRewrite, responsesRequestMayReplayToolOutput } from "../grok-upstream-envelope-echo";
import { sliceChunks, teeWithBoundedInspection } from "../inspection-tee";
import { registerTurn, trackStreamLifetime, unregisterTurn } from "../lifecycle";
import { LINK_PACED_SLICE_BYTES, linkTurnPacesReads } from "../link-turn";
import { consumeForInspection, consumeForResponseLogMetadata, createSseInspector, markEagerRelaySseResponse, markNativePassthroughSseResponse, relaySseWithFailedTail, relayWithAbort } from "../relay";
import { sanitizePassthroughHeaders } from "../relay-passthrough-headers";
import { relaySseEagerBounded } from "../relay-eager";
import { noteUpstreamRequestId } from "../request-log";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { noteRelaySyntheticTail } from "../request-log-terminal-status";
import { relayResponsesSseWithTerminalRepair } from "../responses-terminal-repair";
import { relaySseWithBlockRewrite, type SseBlockRewrite } from "../sse-payload-rewrite";
import { BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS, bufferedResponsesReadOptions, collectBufferedResponsesSse, type BufferedResponsesSseResult } from "./buffered-sse-json";
import { guardBufferedComboRequiredTool } from "./combo-required-tool-contract";
import { jsonContextOverflowResponse, streamingContextOverflowResponse } from "./context-overflow";
import { liveMainQuotaDispatch } from "./core-codex-account";
import { consumeComboFailure } from "./core-combo-failure";
import { readDisplaySafeErrorText } from "./core-errors";
import { linkAbortSignal } from "./core-lifetime";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { ESTIMATED_USAGE_HEADER, estimatesMissingUsage } from "./estimated-usage";
import { estimateInputTokens } from "./input-admission";
import type { NativeTerminalReplayHttpEdits } from "./native-terminal-replay";
import { isNativeControlResponse } from "./native-response-control";
import { projectResponsesUpstreamRefusal } from "./non-replayable-error";
import { createBufferedJsonHelpers } from "./passthrough-buffered-json";
import { bufferedResetSelectionStartedAt } from "./passthrough-completion";
import { formatPassthroughUpstreamError } from "./passthrough-error";
import { deliverPassthroughJsonResponse } from "./passthrough-json-delivery";
import { classifyPlaintextV2SseResponse, replayBufferedSse } from "./passthrough-plaintext-sse";
import { createNativeTerminalReporter, deliverPassthroughNonReplayableOrRedirect, providerKnownModels, recordPassthroughArrivalQuotaAndOutcome, type PassthroughDeliveryDeps, type PassthroughDeliveryEffects, type PassthroughDeliveryExchange, type PassthroughDeliveryRequestState } from "./passthrough-quota-outcomes";
import { buildPassthroughSseRewriteChain, buildPassthroughWebSearchBridgeOptions } from "./passthrough-sse-rewrites";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { carryPolicyCandidateRefusal } from "./policy-request-scope";
import { discardResponseBody } from "./recovery-attempt-primitives";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesTransport } from "./request-transport";
import { attachResponseToolOwnership } from "./response-tool-ownership";
import { createRefusalTextMask } from "./terminal-error-redaction";
import { isCodexWsPreludeProjection, isCodexWsUpstreamResponse } from "./ws-upstream";

let relayPlatformForTests: NodeJS.Platform | undefined;

/** Internal test contract, not operator configuration: no config key reaches this. */
export function setRelayPlatformForTests(platform: NodeJS.Platform | undefined): void {
  relayPlatformForTests = platform;
}

async function deliverNativeControlStream(deps: PassthroughDeliveryDeps, upstreamResponse: Response, headers: Headers): Promise<Response> {
  const { options } = deps.requestContext;
  options.nativeControl!.relayActive = true;
  deps.responseEffects.commitReasoningReplayServingRoute(deps.nativeExchange.request.headers);
  const protectedBodyResult = await deps.privateDelivery.runProtected(() => deps.privateDelivery.protectSse(upstreamResponse.body!));
  if (!protectedBodyResult.ok) return protectedBodyResult.failed;
  const body = trackStreamLifetime(protectedBodyResult.value, deps.nativeExchange.upstream, undefined, options.turnAdmissionLease);
  return new Response(body, { status: upstreamResponse.status, headers });
}

async function feedBufferedEffectInspectorChunks(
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

async function deliverCanonicalBufferedJson(args: {
  deps: PassthroughDeliveryDeps;
  canonicalBufferedJson: boolean;
  upstreamResponse: Response;
  passthroughSseBody: ReadableStream<Uint8Array>;
  headers: Headers;
  passthroughHeaderOptions: Parameters<typeof sanitizePassthroughHeaders>[1];
  clientBlockRewrite: SseBlockRewrite | undefined;
  githubCopilotRepairEnabled: boolean;
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  synthesizedCopyMask: (text: string) => string;
  getTerminalReplayHttp: () => NativeTerminalReplayHttpEdits | undefined;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
}): Promise<Response | undefined> {
  const { deps, canonicalBufferedJson, upstreamResponse, passthroughSseBody, headers, passthroughHeaderOptions, clientBlockRewrite, githubCopilotRepairEnabled, terminalRecorder, synthesizedCopyMask, getTerminalReplayHttp, holdReplayVeto, requiredToolFailure } = args;
  const { logCtx, config, options, req } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { commitReasoningReplayServingRoute } = deps.responseEffects;
  const { nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload, rememberPassthroughResponseChecked } = nativeExchange;

  if (canonicalBufferedJson) {
    const signal = options.abortSignal ?? req.signal;
    const bufferedRead = bufferedResponsesReadOptions(
      resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
      BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      bufferedResetSelectionStartedAt(nativeExchange.upstreamResponse) ?? Date.now(),
    );
    const { cancelAfterValidation, disposeBufferedState, reportNativeTerminal, failBufferedTurn, deliverFailedCompletion, mapBufferedReadError, prepareBufferedClientJson, buildBufferedJsonResponse } = createBufferedJsonHelpers({
      deps, upstreamResponse, headers, passthroughHeaderOptions, signal, deadlineAt: bufferedRead.deadlineAt,
      terminalRecorder, synthesizedCopyMask, holdReplayVeto,
    });
    let raw: BufferedResponsesSseResult | undefined = await collectBufferedResponsesSse(
      passthroughSseBody, upstream,
      { signal, terminalBoundary: codexSafetyBufferingOptions, read: bufferedRead, retainTranscript: true, maskCredential: synthesizedCopyMask },
    );
    if (!raw.ok) return mapBufferedReadError(raw, false);
    if (raw.terminal.failedCompletion) return deliverFailedCompletion(raw.terminal.failedCompletion);
    if (!raw.bytes) return failBufferedTurn("upstream SSE transcript was not retained for rewriting");
    let rawBytes: Uint8Array | undefined = raw.bytes;
    raw = undefined;

    let bufferedClientBody: ReadableStream<Uint8Array> | undefined = clientBlockRewrite
      ? relaySseWithBlockRewrite(replayBufferedSse(rawBytes), clientBlockRewrite, translatorBudget)
      : replayBufferedSse(rawBytes);
    const client = await collectBufferedResponsesSse(bufferedClientBody, upstream, {
      signal, maskCredential: synthesizedCopyMask, read: bufferedRead, retainTranscript: false,
    });
    bufferedClientBody = undefined;
    if (!client.ok) return mapBufferedReadError(client, true);
    if (client.terminal.failedCompletion) return deliverFailedCompletion(client.terminal.failedCompletion);
    if (Date.now() >= bufferedRead.deadlineAt) return failBufferedTurn("buffered Responses turn exceeded the safe total deadline");
    if (signal.aborted) return cancelAfterValidation();

    const terminalReplayHttp = getTerminalReplayHttp();
    const prepared = await prepareBufferedClientJson(client.terminal.response, terminalReplayHttp, requiredToolFailure);
    if ("response" in prepared) return prepared.response;
    const effectInspector = createSseInspector({
      onTerminal: reportNativeTerminal, logCtx, onParsedPayload: noteInspectedPayload,
      onFirstOutput: options.onFirstOutput, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
    });
    let effectInspectionFinished = false;
    try {
      if (!await feedBufferedEffectInspectorChunks(rawBytes, effectInspector, signal)) return cancelAfterValidation();
      effectInspector.finish();
      effectInspectionFinished = true;
    } finally {
      effectInspector.dispose();
      if (!effectInspectionFinished) disposeBufferedState();
    }
    if (signal.aborted) return cancelAfterValidation();
    try {
      if (!terminalReplayHttp) commitReasoningReplayServingRoute(nativeExchange.request.headers);
      rawBytes = undefined;
      if (!terminalReplayHttp && client.terminal.status === "completed") {
        rememberPassthroughResponseChecked(client.terminal.response);
        nativeExchange.nestedExecRepairCoordinator?.markClientCommitted();
      }
      deps.debugHelper.noteDownstreamJson(client.terminal.response);
    } finally {
      disposeBufferedState();
    }
    return buildBufferedJsonResponse(prepared.clientJson, terminalReplayHttp);
  }
  return undefined;
}

async function deliverPassthroughSseStream(args: {
  deps: PassthroughDeliveryDeps;
  request: PassthroughDeliveryExchange["request"];
  isEventStream: boolean;
  canonicalBufferedJson: boolean;
  grokUpstreamEchoEnabled: boolean;
  estimateUsage: boolean;
  inputEstimate: () => number;
  upstreamResponse: Response;
  headers: Headers;
  passthroughHeaderOptions: Parameters<typeof sanitizePassthroughHeaders>[1];
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
  setInboundDebugUsesRawTerminalRepairTap: (value: boolean) => void;
  dispatchSidecarSend?: AuxiliaryModelSend;
}): Promise<Response | undefined> {
  const { deps, request, isEventStream, canonicalBufferedJson, grokUpstreamEchoEnabled, estimateUsage, inputEstimate, upstreamResponse, headers, passthroughHeaderOptions, terminalRecorder, holdReplayVeto, requiredToolFailure, setInboundDebugUsesRawTerminalRepairTap, dispatchSidecarSend } = args;
  const { logCtx, config, options } = deps.requestContext;
  const { parsed, route, translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange, sidecarState } = deps;
  const { upstream, rememberPassthroughResponse, rememberPassthroughResponseChecked } = nativeExchange;

  if (isEventStream && upstreamResponse.body) {
    if (!canonicalBufferedJson) responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
    const terminalRepairPolicy = route.staticPolicy.model.responsesTerminalRepair;
    const useTerminalRepair = Boolean(terminalRepairPolicy) && deps.codexPermissions?.synthesizeTerminalFailure !== false;
    const webSearchBridgeAuth = resolvePassthroughWebSearchBridgeAuth(route.provider.webSearchBridge?.backend, config, sidecarState.openAiSidecar, route.providerName);
    const webSearchBridgePlan = planPassthroughWebSearchBridge(parsed, route.provider, {
      providerName: route.providerName, isPassthrough: true, stream: parsed.stream === true, auth: webSearchBridgeAuth,
    });
    const nativeSseStallMs = canonicalBufferedJson || isResponseBodyInactivityGuarded(upstreamResponse) ? 0 : explicitStallTimeoutMs(config.stallTimeoutSec);
    const nativeSseBody = nativeSseStallMs > 0
      ? guardResponseBodyInactivity(upstreamResponse, upstream.signal, nativeSseStallMs, { explicitBudget: true }).response.body!
      : upstreamResponse.body;
    setInboundDebugUsesRawTerminalRepairTap(Boolean(nativeExchange.inboundDebugObserver) && (useTerminalRepair || webSearchBridgePlan !== undefined));
    const protectedSse = await deps.privateDelivery.protectNativeSse(nativeSseBody, {
      canonicalBufferedJson,
      upstreamInactivityGuarded: nativeSseStallMs > 0 || isResponseBodyInactivityGuarded(upstreamResponse),
    });
    if ("failed" in protectedSse) return protectedSse.failed;
    let passthroughSseBody = terminalRepairPolicy && useTerminalRepair
      ? relayResponsesSseWithTerminalRepair(protectedSse.body, upstream, terminalRepairPolicy, translatorBudget, options.responsesTerminalRepairScheduler, logCtx, deps.debugHelper.rawInboundSseTap())
      : protectedSse.body;
    passthroughSseBody = webSearchBridgePlan
      ? createPassthroughWebSearchBridgeStream({
        firstLeg: passthroughSseBody,
        ...buildPassthroughWebSearchBridgeOptions({ deps, request, plan: webSearchBridgePlan, auth: webSearchBridgeAuth, terminalRepairPolicy, useTerminalRepair, dispatchSidecarSend }),
      })
      : passthroughSseBody;
    const repairConfig = route.provider.responsesItemIdRepair;
    const githubCopilotRepairEnabled = route.providerName === "github-copilot";
    const { clientBlockRewrite, hasClientCacheRewrite, requiredStreamInspector, getTerminalReplayHttp, synthesizedCopyMask, forwardedEvidenceRedaction } = buildPassthroughSseRewriteChain({
      deps, request, upstreamResponse, canonicalBufferedJson, grokUpstreamEchoEnabled, githubCopilotRepairEnabled, repairConfig,
      hasWebSearchBridge: Boolean(webSearchBridgePlan), estimateUsage, inputEstimate,
      buildGrokEchoRewrite: onCompleted => createGrokUpstreamEnvelopeEchoBlockRewrite(
        translatorBudget, onCompleted,
        { collapseCumulativeDeltas: isXaiGrokCliResponsesDestination(route.provider) },
      ),
    });
    if (estimateUsage && !canonicalBufferedJson) headers.set(ESTIMATED_USAGE_HEADER, "when-missing");
    const needsClientRewrite = clientBlockRewrite !== undefined;

    const buffered = await deliverCanonicalBufferedJson({
      deps, canonicalBufferedJson, upstreamResponse, passthroughSseBody, headers, passthroughHeaderOptions,
      clientBlockRewrite, githubCopilotRepairEnabled, terminalRecorder, synthesizedCopyMask, getTerminalReplayHttp, holdReplayVeto, requiredToolFailure,
    });
    if (buffered) return buffered;

    const relayPlatform = relayPlatformForTests ?? process.platform;
    if (linkTurnPacesReads(logCtx)) passthroughSseBody = markPacedStream(sliceChunks(passthroughSseBody, LINK_PACED_SLICE_BYTES));
    const win32EagerRewrite = isWin32EagerRewrite(relayPlatform, needsClientRewrite);
    const eagerPath = selectEagerPath(
      relayPlatform,
      needsClientRewrite,
      config.streamMode ?? "auto",
    );
    const forceCodexWsEagerRelay = isCodexWsUpstreamResponse(upstreamResponse);
    const overloadSource = resolvePassthroughCodexOverloadSource({
      codexPermissions: deps.codexPermissions, inboundTransport: options.inboundTransport, inboundWire: options.inboundWire,
      clientRequestedStream: deps.requestState.clientRequestedStream, canonicalBufferedJson,
      isWebsocketUpstream: forceCodexWsEagerRelay, upstreamResponse, headers, signal: upstream.signal, maskCredential: deps.privateDelivery.guard?.mask,
    });
    const phaseBarrierRequiresEagerRelay = deps.inferResponsesMessagePhases;
    const inlineEagerRewrite = needsClientRewrite && (forceCodexWsEagerRelay || win32EagerRewrite || eagerPath?.useEagerRelay === true || phaseBarrierRequiresEagerRelay);
    const onCompletedResponse = !hasClientCacheRewrite && rememberPassthroughResponse && !grokUpstreamEchoEnabled && responseEffects.plaintextV2AgentMessageToolNames.size === 0
      ? rememberPassthroughResponseChecked : undefined;
    const reportNativeTerminal = responseEffects.recordTerminalOutcomes
      ? createNativeTerminalReporter({
        requestContext: deps.requestContext, admissionState: deps.admissionState, requestState: deps.requestState,
        terminalRecorder, recordSubagentQuotaFailure: true,
      })
      : undefined;

    if (forceCodexWsEagerRelay || eagerPath?.useEagerRelay || win32EagerRewrite || phaseBarrierRequiresEagerRelay) {
      return deliverEagerPassthroughSse({
        deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector,
        reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, inlineEagerRewrite,
        synthesizedCopyMask, forwardedEvidenceRedaction, overloadSource,
      });
    }
    return deliverTeePassthroughSse({
      deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector,
      reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, synthesizedCopyMask, forwardedEvidenceRedaction, overloadSource,
    });
  }
  return undefined;
}

type PassthroughSseRelayArgs = {
  deps: PassthroughDeliveryDeps; upstreamResponse: Response; passthroughSseBody: ReadableStream<Uint8Array>;
  headers: Headers; clientBlockRewrite: SseBlockRewrite | undefined;
  requiredStreamInspector: ReturnType<typeof buildPassthroughSseRewriteChain>["requiredStreamInspector"];
  reportNativeTerminal: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  onCompletedResponse: ((response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown }) => void) | undefined;
  githubCopilotRepairEnabled: boolean; synthesizedCopyMask: (text: string) => string;
  forwardedEvidenceRedaction: ReturnType<typeof buildPassthroughSseRewriteChain>["forwardedEvidenceRedaction"];
  overloadSource: ReturnType<typeof resolvePassthroughCodexOverloadSource>;
};

function deliverEagerPassthroughSse(args: PassthroughSseRelayArgs & { inlineEagerRewrite: boolean }): Response {
  const { deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector, reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, inlineEagerRewrite, synthesizedCopyMask, forwardedEvidenceRedaction, overloadSource } = args;
  const { logCtx, options } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload } = nativeExchange;
  const turnAc = new AbortController();
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc, options.turnAdmissionLease);
  const inspector = (requiredStreamInspector?.inspectorFactory ?? createSseInspector)({
    allowResponseDone: deps.codexPermissions?.synthesizeTerminalFailure === false,
    onTerminal: reportNativeTerminal, logCtx, onCompletedResponse,
    onParsedPayload: noteInspectedPayload, onFirstOutput: options.onFirstOutput, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
  });
  const clientInspector = deps.debugHelper.createDownstreamSseInspector();
  const eagerBody = relaySseEagerBounded(passthroughSseBody, turnAc, {
    inspectChunk: chunk => inspector.feed(chunk),
    finishInspection: () => inspector.finish(),
    disposeInspection: deps.debugHelper.wrapInboundCleanup({ before: () => inspector.dispose(), after: () => nativeExchange.nestedExecInspection?.dispose() }),
    ...(clientInspector ? { onClientChunk: (chunk: Uint8Array) => clientInspector.feed(chunk) } : {}),
    sawTerminal: () => inspector.terminalSeen(),
    ...(clientBlockRewrite ? { rewriteBlocks: clientBlockRewrite } : {}),
    onSynthetic: (kind, reason, httpStatusOverride) => {
      if (!reportNativeTerminal) return;
      if (kind === "incomplete") { logCtx.terminalSource = "synthetic"; reportNativeTerminal("incomplete"); }
      else if (reason === "upstream_error") { logCtx.terminalSource = "synthetic"; reportNativeTerminal("failed", httpStatusOverride ?? logCtx.terminalHttpStatus ?? 502); }
      else {
        logCtx.transportPhase = "mid_stream"; logCtx.terminalSource = "synthetic";
        if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
        reportNativeTerminal("failed", 502);
      }
    },
    onClientCancel: () => { responseEffects.responseCompletionCancelled = true; options.onNativePassthroughCancel?.(); },
    onDone: deps.debugHelper.wrapDownstreamCleanup(clientInspector, () => { nativeExchange.nestedExecInspection?.dispose(); unregisterTurn(turnAc); }),
  }, {
    synthesizeTerminalFailure: deps.codexPermissions?.synthesizeTerminalFailure,
    clientGoneSignal: options.abortSignal, terminalBoundary: codexSafetyBufferingOptions, maskCredential: synthesizedCopyMask,
    redactForwardedEvidence: forwardedEvidenceRedaction,
    onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict),
    ...(inlineEagerRewrite ? { rewriteBudget: translatorBudget } : {}),
    ...(logCtx.upstreamError === undefined ? {} : { upstreamError: logCtx.upstreamError }),
  });
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
  const result = markEagerRelaySseResponse(markNativePassthroughSseResponse(new Response(eagerBody, { status: upstreamResponse.status, headers })));
  if (overloadSource) markCodexOverloadSource(result, overloadSource);
  return result;
}

function deliverTeePassthroughSse(args: PassthroughSseRelayArgs): Response {
  const { deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector, reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, synthesizedCopyMask, forwardedEvidenceRedaction, overloadSource } = args;
  const { logCtx, options } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload } = nativeExchange;
  const turnAc = new AbortController();
  const clientGone = new AbortController();
  const clientGoneSignal = options.abortSignal ? AbortSignal.any([clientGone.signal, options.abortSignal]) : clientGone.signal;
  const [nativeBody, inspectBody] = teeWithBoundedInspection(passthroughSseBody, { clientGoneSignal });
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc, options.turnAdmissionLease);
  const inspectionConsumerOptions = {
    inspectorFactory: (handlers: Parameters<typeof createSseInspector>[0]) =>
      (requiredStreamInspector?.inspectorFactory ?? createSseInspector)({ ...handlers, allowResponseDone: deps.codexPermissions?.synthesizeTerminalFailure === false }),
    clientGoneSignal, drainBounds: { ms: 15_000, bytes: 32 * 1024 * 1024 },
    upstream, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled, onParsedPayload: noteInspectedPayload,
  };
  const onInspectionDone = deps.debugHelper.wrapInboundCleanup({ after: () => { nativeExchange.nestedExecInspection?.dispose(); unregisterTurn(turnAc); } });
  if (reportNativeTerminal) {
    consumeForInspection(
      inspectBody, reportNativeTerminal, turnAc.signal, onInspectionDone, logCtx,
      () => { responseEffects.responseCompletionCancelled = true; options.onNativePassthroughCancel?.(); },
      onCompletedResponse, options.onFirstOutput, inspectionConsumerOptions,
    );
  } else {
    consumeForResponseLogMetadata(inspectBody, logCtx, turnAc.signal, onInspectionDone, onCompletedResponse, options.onFirstOutput, inspectionConsumerOptions);
  }
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
  const rewrittenBody = clientBlockRewrite !== undefined
    ? relaySseWithBlockRewrite(nativeBody, clientBlockRewrite, translatorBudget)
    : nativeBody;
  const clientBody = deps.debugHelper.observeDownstreamSse(deps.codexPermissions?.synthesizeTerminalFailure === false
    ? relayUnmodifiedCodexSse(rewrittenBody, upstream, createSseInspector({ allowResponseDone: true }), reason => {
      responseEffects.responseCompletionCancelled = true;
      clientGone.abort(reason);
    })
    : relaySseWithFailedTail(
      rewrittenBody,
      upstream,
      reason => { responseEffects.responseCompletionCancelled = true; clientGone.abort(reason); },
      {
        upstreamError: logCtx.upstreamError, terminalBoundary: codexSafetyBufferingOptions, maskCredential: synthesizedCopyMask,
        redactForwardedEvidence: forwardedEvidenceRedaction,
        onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict),
      },
    ));
  const result = markNativePassthroughSseResponse(new Response(clientBody, { status: upstreamResponse.status, headers }));
  if (overloadSource) markCodexOverloadSource(result, overloadSource);
  return result;
}

export async function deliverPassthroughResponse(
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: PassthroughDeliveryRequestState,
  transportState: Pick<ResponsesTransport, "requestBindings">,
  sidecarState: Pick<ResponsesSidecarAuth, "openAiSidecar">,
  responseEffects: PassthroughDeliveryEffects,
  exchange: PassthroughDeliveryExchange,
  dispatchSidecarSend?: AuxiliaryModelSend,
): Promise<Response> {
  const { request, ...nativeExchange } = exchange;
  const { logCtx, config, options, req } = requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget, inboundWire } = requestState;
  const { upstream, codexSafetyBufferingOptions, providerExecutedCallTypes } = nativeExchange;
  if (options.refusalMask) options.refusalMask.apply = createRefusalTextMask(request);
  const kimiDelivery = createKimiDeliveryHandlers({
    provider: route.provider, modelId: route.modelId, plaintextDecision: parsed._plaintextV2Decision,
    schemas: nativeExchange.functionRepairSchemas,
    aliases: () => [responseEffects.routedNamespaceToolAliases, nativeExchange.authorizedBareNamespaceToolAliases],
    budget: translatorBudget, logCtx,
  });
  const reasoningSummary = createPassthroughReasoningSummary(parsed._rawBody, route.provider, route.modelId, inboundWire, translatorBudget);
  const arrivalMainDispatch = liveMainQuotaDispatch(admissionState.authCtx, route.provider, nativeExchange.upstreamResponse);
  const estimateUsage = estimatesMissingUsage(route.provider, options);
  let usageInputEstimate: number | undefined;
  const inputEstimate = (): number => usageInputEstimate ??= estimateInputTokens(parsed, route.modelId, route.provider);
  let upstreamResponse = nativeExchange.upstreamResponse;

  const requiredToolFailure = async (text: string): Promise<Response | undefined> => {
    if (!options.comboAttempt || clientRequestedStream === true || isNonReplayableResponse(upstreamResponse)) return;
    const candidate = attachResponseToolOwnership(new Response(text, { status: upstreamResponse.status, headers: { "content-type": "application/json" } }), providerExecutedCallTypes);
    const verdict = await guardBufferedComboRequiredTool(candidate, parsed._rawBody, route.provider.adapter);
    return verdict.ok ? undefined : verdict;
  };
  syncPassthroughUpstreamHttpStatus(logCtx, upstreamResponse.status, !isReplayRefusalResponse(upstreamResponse)
    && !codexLocalFailure(upstreamResponse) && !isCodexWsPreludeProjection(upstreamResponse) && !isCodexWsUpstreamResponse(upstreamResponse));
  const codexPermissions = resolveCodexPassthroughAttempt(options.codexPassthroughTurn, { providerName: route.providerName, provider: route.provider, inboundWire });
  const privateDelivery = createCodexPassthroughPrivateDelivery({
    enabled: codexPermissions !== undefined, outboundHeaders: request?.headers, callerHeaders: req.headers,
    authCtx: admissionState.authCtx, substituteMainCredential: requestState.substituteMainCredential,
    configuredHeaders: route.provider.headers, translatorBudget,
    privateErrorBodyReadDeadline: codexPermissions?.privateErrorBodyReadDeadline,
    privateSseReadDeadline: codexPermissions?.privateSseReadDeadline,
    stallTimeoutMs: resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
    upstream, clientSignal: options.abortSignal ?? req.signal, logCtx,
    onNativePassthroughTerminal: options.onNativePassthroughTerminal,
    onAbortCleanup: () => { releaseCodexAuthContextProbeLease(admissionState.authCtx); nativeExchange.nestedExecInspection?.dispose(); nativeExchange.nestedExecRepairCoordinator?.dispose(); },
    markNonReplayable: markResponseNonReplayable,
  });
  const canonicalBufferedJson = clientRequestedStream !== true && isCanonicalOpenAiForwardProvider(route.provider)
    && codexPermissions?.normalizeRequestParameters !== false;
  const debugHelper = createPassthroughResponsesDebugHelper({
    inboundObserver: nativeExchange.inboundDebugObserver, requestUrl: request?.url,
    model: route.modelId, threadIdTag: request?.threadIdTag, httpStatus: upstreamResponse.status,
  });
  const originalContentType = upstreamResponse.headers.get("content-type");
  if (isUsageDebugEnabled() && originalContentType) logCtx.usageDebugContentType = originalContentType;
  const maybeClassifyPlaintextV2Sse = async (): Promise<Response> => {
    if (responseEffects.plaintextV2AgentMessageToolNames.size === 0 || !upstreamResponse.ok || !upstreamResponse.body
      || !(parsed.stream || canonicalBufferedJson) || hasResponseMediaType(upstreamResponse.headers, "text/event-stream")
      || hasResponseMediaType(upstreamResponse.headers, "application/json") || isCodexWsUpstreamResponse(upstreamResponse)
      || (options.nativeControl && isNativeControlResponse(upstreamResponse))) {
      return upstreamResponse;
    }
    return classifyPlaintextV2SseResponse(upstreamResponse, {
      timeoutMs: resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
      signal: options.abortSignal ?? req.signal,
    });
  };
  upstreamResponse = await maybeClassifyPlaintextV2Sse();

  const passthroughHeaderOptions = { ...codexSafetyBufferingOptions, knownModels: [...routeKnownModels(logCtx), ...providerKnownModels(route.provider)], provider: logCtx.provider };
  const sanitizedHeaders = sanitizePassthroughHeaders(upstreamResponse.headers, passthroughHeaderOptions);
  const protectedHeaders = privateDelivery.protectHeadersResult(sanitizedHeaders, () => upstreamResponse.body);
  if (!protectedHeaders.ok) return protectedHeaders.failed;
  const headers = protectedHeaders.headers;
  if (!upstreamResponse.ok) noteUpstreamRequestId(logCtx, headers);
  const holdReplayVeto = (response: Response, bodyVeto = false): Response => {
    if (bodyVeto || hasExplicitClientReplayVeto(upstreamResponse)) { requireClientReplayVeto(response); applyTerminalRefusalClientHeaders(response.headers); }
    return response;
  };
  const resolvedModel = headers.get("openai-model") ?? undefined;
  if (resolvedModel) {
    logCtx.servedModel = resolvedModel;
    if (!logCtx.preserveResolvedModelFromRoute) logCtx.resolvedModel = resolvedModel;
  }
  const passthroughCt = headers.get("content-type");
  const isEventStream = hasResponseMediaType(headers, "text/event-stream")
    || (responseEffects.plaintextV2AgentMessageToolNames.size === 0 && upstreamResponse.ok && !!upstreamResponse.body && !passthroughCt && (parsed.stream || canonicalBufferedJson));
  exchange.isEventStream = Boolean(isEventStream);
  const inferResponsesMessagePhases = codexPermissions?.backfillResponseFields !== false && routeUsesResponsesMessagePhaseInference(route.provider, route.modelId);
  const terminalRecorder = await recordPassthroughArrivalQuotaAndOutcome({
    requestContext, admissionState, requestState, nativeExchange, upstreamResponse, isEventStream, arrivalMainDispatch,
  });
  const earlyExit = await deliverPassthroughNonReplayableOrRedirect({
    upstreamResponse, requestContext, requestState, upstream, headers, passthroughCt, codexPermissions, privateDelivery,
  });
  if (earlyExit) return earlyExit;

  if (!upstreamResponse.ok) {
    if (codexPermissions?.redactUpstreamErrors === false && !(upstreamResponse.status === 413 && codexPermissions.synthesizeTerminalFailure)) {
      return await privateDelivery.buildProtectedResponse(upstreamResponse, headers, () => relayWithAbort(upstreamResponse.body, upstream));
    }
    const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
    const comboPrivate = privateDelivery.comboArgs(passthroughCt, headers);
    if (options.comboAttempt) {
      const comboCause: Pick<typeof logCtx, "causeHint"> = {};
      const failureResult = await privateDelivery.runProtected(() =>
        consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth, comboPrivate?.protect, comboPrivate?.headers, comboPrivate?.deadlines));
      if (!failureResult.ok) return failureResult.failed;
      const failure = failureResult.value;
      if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
      options.onConsumedComboFailure?.(failure);
      return failure.response;
    }
    const errorTextResult = await privateDelivery.runProtected(() =>
      privateDelivery.readErrorText(upstreamResponse, () => readDisplaySafeErrorText(upstreamResponse, upstream.signal, "")));
    if (!errorTextResult.ok) return errorTextResult.failed;
    const errorText = errorTextResult.value;
    const refusal = projectResponsesUpstreamRefusal(upstreamResponse, errorText, grokOAuth ? logCtx : undefined);
    if (refusal) return refusal;
    if (upstreamResponse.status === 413 && codexPermissions?.synthesizeTerminalFailure !== false) {
      if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
      return clientRequestedStream ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget) : jsonContextOverflowResponse();
    }
    const policyRefusal = rewriteUpstreamPolicyRefusal({
      status: upstreamResponse.status, errorText, stream: clientRequestedStream, modelId: clientFacingModelText(options.clientModelLabel),
      destinationIsXai: isXaiResponsesDestination(route.provider), translatorBudget, turnAdmissionLease: options.turnAdmissionLease,
    });
    if (policyRefusal) return policyRefusal;
    stampMetaMusePlanRefusal(logCtx, upstreamResponse.status, errorText);
    return carryPolicyCandidateRefusal(upstreamResponse, carryProxyError(upstreamResponse, formatPassthroughUpstreamError(upstreamResponse.status, errorText, {
      statusText: upstreamResponse.statusText, headers, replayRefusal: isReplayRefusalResponse(upstreamResponse),
      renderQuotaAsClientError: rendersArkQuotaAsClientError(route.providerName),
    })));
  }

  // The relay keeps these dependencies for the stream lifetime. Retry still owns the original request.
  const deps: PassthroughDeliveryDeps = {
    requestContext, admissionState, requestState, transportState, sidecarState, responseEffects,
    nativeExchange: { ...nativeExchange, request: { headers: request.headers } },
    codexPermissions, privateDelivery, debugHelper, kimiDelivery, reasoningSummary, inferResponsesMessagePhases,
  };
  if (options.nativeControl && isNativeControlResponse(upstreamResponse) && upstreamResponse.body) {
    return await deliverNativeControlStream(deps, upstreamResponse, headers);
  }
  const grokUpstreamEchoEnabled = isXaiResponsesDestination(route.provider)
      && responsesRequestMayReplayToolOutput(parsed._rawBody);
  const sseResponse = await deliverPassthroughSseStream({
    deps, request, isEventStream, canonicalBufferedJson, grokUpstreamEchoEnabled, estimateUsage, inputEstimate,
    upstreamResponse, headers, passthroughHeaderOptions, terminalRecorder, holdReplayVeto, requiredToolFailure,
    setInboundDebugUsesRawTerminalRepairTap: value => { exchange.inboundDebugUsesRawTerminalRepairTap = value; },
    dispatchSidecarSend,
  });
  if (sseResponse) return sseResponse;
  if (hasResponseMediaType(headers, "application/json")) {
    return deliverPassthroughJsonResponse({ deps, upstreamResponse, headers, grokUpstreamEchoEnabled, estimateUsage, inputEstimate, holdReplayVeto, requiredToolFailure });
  }
  if (responseEffects.plaintextV2AgentMessageToolNames.size > 0) {
    discardResponseBody(upstreamResponse);
    return holdReplayVeto(formatErrorResponse(502, "upstream_error", "plaintext V2 agent-message response used an unsupported content type"));
  }
  const unclassifiedFailure = privateDelivery.failUnclassifiedBody(() => upstreamResponse.body);
  if (unclassifiedFailure) return unclassifiedFailure;
  nativeExchange.nestedExecInspection?.dispose();
  nativeExchange.nestedExecRepairCoordinator?.dispose();
  responseEffects.commitReasoningReplayServingRoute(request.headers);
  const body = relayWithAbort(upstreamResponse.body, upstream);
  const turnAc = new AbortController();
  const tracked = body ? trackStreamLifetime(body, turnAc, undefined, options.turnAdmissionLease) : null;
  return new Response(tracked, { status: upstreamResponse.status, headers });
}
