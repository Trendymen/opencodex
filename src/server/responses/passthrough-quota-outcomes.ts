import type { ResponsesTerminalStatus } from "../../bridge";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { codexProbeLeaseId, codexProbeQuotaScope, codexTransientProbeGrant } from "../../codex/auth-context";
import { isMainQuotaDispatchLive, isMainQuotaDispatchWsClaimed, type MainQuotaDispatch } from "../../codex/main-account-cache";
import { isKeyedRequestOwnedMain, releaseRequestOwnedMainOnOutcome } from "../../codex/request-owned-affinity";
import { recordCodexUpstreamOutcome } from "../../codex/routing";
import { codexFailureWindowOutcomeMeta } from "../../codex/routing/failure-window";
import { recordSubagentQuotaFailureForThreadSpawn } from "../../codex/subagent-model-fallback";
import { isNonReplayableResponse, isReplayRefusalResponse, isTerminalResetReplacement } from "../../lib/upstream-retry";
import { wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import type { OcxProviderConfig } from "../../types";
import { relayWithAbort } from "../relay";
import { codexLocalFailure, decideCodexLocalError } from "../../fork/codex-passthrough-local-errors";
import type { CodexPassthroughPermissions } from "../../fork/codex-passthrough-contract";
import type { createCodexPassthroughPrivateDelivery } from "../../fork/codex-passthrough-secrets";
import type { createPassthroughResponsesDebugHelper } from "../../fork/inbound-response-debug";
import type { createKimiDeliveryHandlers } from "../../fork/kimi-passthrough-response";
import type { createPassthroughReasoningSummary } from "../../fork/passthrough-reasoning-summary";
import { codexDenialOutcomeMeta, codexForwardTerminalOutcomeRecorder, codexQuotaOutcomeMeta, isFixedCodexAccount, shouldDeferCodexResetDerivedCooldown, shouldRetryCodexPoolAccountQuota, usesCodexForwardPoolAuth } from "./core-codex-account";
import { consumeComboFailure } from "./core-combo-failure";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { sanitizeNonReplayableUpstreamError } from "./non-replayable-error";
import type { PassthroughExchange } from "./passthrough-dispatch";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesEffects } from "./response-effects";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesTransport } from "./request-transport";
import { isCodexWsPreludeProjection, isCodexWsQuotaObservedResponse, isCodexWsUpstreamResponse } from "./ws-upstream";

export type PassthroughDeliveryRequestState = Pick<
  PreparedResponsesRequest,
  "parsed" | "route" | "subagentQuotaFailureModel" | "subagentFallbackAccountId" | "clientRequestedStream" | "translatorBudget" | "substituteMainCredential" | "inboundWire"
>;

export type PassthroughDeliveryEffects = Pick<
  ResponsesEffects,
  | "plaintextV2AgentMessageToolNames" | "commitReasoningReplayServingRoute" | "routedMuseToolNameAliases"
  | "routedNamespaceToolAliases" | "plaintextV2AgentMessageAliasedToolNames" | "recordTerminalOutcomes" | "responseCompletionCancelled"
>;

export type PassthroughDeliveryExchange = Pick<
  PassthroughExchange,
  | "upstreamResponse" | "codexSafetyBufferingOptions" | "upstream" | "request" | "connectMs" | "imageGenCallAliases"
  | "selfNamedNamespaceScrubAuthorization" | "authorizedBareNamespaceToolAliases" | "rememberPassthroughResponseChecked"
  | "routedCustomToolNames" | "routedCustomToolRepairNames" | "declaredWireToolNames" | "routedToolSearchNames"
  | "outboundRequestBody" | "functionRepairSchemas" | "undeclaredToolGuardActive" | "declaredNamelessClientCallTypes"
  | "providerExecutedCallTypes" | "declaredBareWireToolNames" | "recoverableBareCustomWireToolNames"
  | "rememberPassthroughResponse" | "noteInspectedPayload" | "normalizeFunctionCompletionJson"
  | "localUpstream" | "pool401OutcomeSettled" | "terminalOutcomeRecorded"
  | "nestedExecRepairPlan" | "nestedExecRepairCoordinator" | "nestedExecInspection" | "inboundDebugObserver"
  | "inboundDebugUsesRawTerminalRepairTap" | "isEventStream" | "notePlaintextClientTerminal"
>;

export type PassthroughDeliveryDeps = {
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: PassthroughDeliveryRequestState;
  transportState: Pick<ResponsesTransport, "requestBindings">;
  sidecarState: Pick<ResponsesSidecarAuth, "openAiSidecar">;
  responseEffects: PassthroughDeliveryEffects;
  nativeExchange: Omit<PassthroughDeliveryExchange, "request"> & {
    request: Pick<PassthroughDeliveryExchange["request"], "headers">;
  };
  codexPermissions: CodexPassthroughPermissions | undefined;
  privateDelivery: ReturnType<typeof createCodexPassthroughPrivateDelivery>;
  debugHelper: ReturnType<typeof createPassthroughResponsesDebugHelper>;
  kimiDelivery: ReturnType<typeof createKimiDeliveryHandlers>;
  reasoningSummary: ReturnType<typeof createPassthroughReasoningSummary>;
  inferResponsesMessagePhases: boolean;
};

export function providerKnownModels(provider: OcxProviderConfig): string[] {
  return [...(provider.models ?? []), ...(provider.retainModels ?? []), ...(provider.defaultModel ? [provider.defaultModel] : [])];
}

export function createNativeTerminalReporter(args: {
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: Pick<PassthroughDeliveryRequestState, "subagentQuotaFailureModel" | "subagentFallbackAccountId">;
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  recordSubagentQuotaFailure: boolean;
  abortSignal?: AbortSignal;
}): (status: ResponsesTerminalStatus, httpStatusOverride?: number) => void {
  const { logCtx, config, options, req } = args.requestContext;
  const { admissionState, requestState, terminalRecorder, recordSubagentQuotaFailure, abortSignal } = args;
  return (status, httpStatusOverride) => {
    if (abortSignal?.aborted) return;
    terminalRecorder?.(status, httpStatusOverride);
    if (recordSubagentQuotaFailure && (status === "failed" || status === "incomplete")) {
      const quotaFailureMessage = [httpStatusOverride, logCtx.terminalHttpStatus].find(value => value === 429 || value === 402);
      if (!isFixedCodexAccount(admissionState.authCtx) && quotaFailureMessage !== undefined) {
        recordSubagentQuotaFailureForThreadSpawn(
          req.headers, requestState.subagentQuotaFailureModel, quotaFailureMessage, config, requestState.subagentFallbackAccountId,
        );
      }
    }
    options.onNativePassthroughTerminal?.(status);
  };
}

export async function recordPassthroughArrivalQuotaAndOutcome(args: {
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: PassthroughDeliveryRequestState;
  nativeExchange: Pick<PassthroughDeliveryExchange, "pool401OutcomeSettled" | "terminalOutcomeRecorded">;
  upstreamResponse: Response;
  isEventStream: boolean;
  arrivalMainDispatch: MainQuotaDispatch | undefined;
}): Promise<((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined> {
  const { logCtx, config, options } = args.requestContext;
  const { admissionState, requestState, nativeExchange, upstreamResponse, isEventStream, arrivalMainDispatch } = args;
  const { route } = requestState;
  const recordTerminalOutcome = codexForwardTerminalOutcomeRecorder(config, admissionState.authCtx, route.provider, route.modelId, logCtx);
  let terminalOutcomeRecorded = false;
  const terminalRecorder = recordTerminalOutcome
    ? (status: ResponsesTerminalStatus, httpStatusOverride?: number): void => {
      if (terminalOutcomeRecorded) return;
      terminalOutcomeRecorded = true;
      if (!nativeExchange.terminalOutcomeRecorded) recordTerminalOutcome(status, httpStatusOverride);
    }
    : undefined;
  const terminalBodyWillRecord = !!terminalRecorder && upstreamResponse.ok && isEventStream;
  if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
    const quotaMeta = { ...codexQuotaOutcomeMeta(upstreamResponse), ...(await codexDenialOutcomeMeta(upstreamResponse)) };
    const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
    if (!isCodexWsQuotaObservedResponse(upstreamResponse)) {
      applyAccountQuotaFromUpstreamHeaders(
        admissionState.authCtx.accountId, upstreamResponse.headers, admissionState.authCtx.writerGeneration,
        admissionState.authCtx.kind === "main-pool" ? admissionState.authCtx.mainQuotaWriter : undefined,
        {
          modelId: route.modelId,
          poolWriter: admissionState.authCtx.kind === "pool" ? admissionState.authCtx.poolQuotaWriter : undefined,
          poolResponse: admissionState.authCtx.kind === "pool",
        },
      );
    }
    if (terminalBodyWillRecord) {
      options.setTerminalOutcomeRecorder?.(createNativeTerminalReporter({
        requestContext: args.requestContext, admissionState, requestState, terminalRecorder, recordSubagentQuotaFailure: true,
      }));
    } else if (!nativeExchange.pool401OutcomeSettled && !shouldDeferCodexResetDerivedCooldown(upstreamResponse, options.deferCodexResetDerivedCooldown)
      && !isReplayRefusalResponse(upstreamResponse) && !wasPermanentAccountRefusal(upstreamResponse)) {
      recordCodexUpstreamOutcome(config, admissionState.authCtx.accountId, upstreamResponse.status, {
        ...codexFailureWindowOutcomeMeta(admissionState.authCtx), ...quotaMeta,
        threadId: admissionState.authCtx.affinityKey, fixedAccount: admissionState.authCtx.fixedAccount, modelId: route.modelId,
        probeLeaseId: codexProbeLeaseId(admissionState.authCtx), probeQuotaScope: codexProbeQuotaScope(admissionState.authCtx),
        transientProbe: codexTransientProbeGrant(admissionState.authCtx), writerGeneration: admissionState.authCtx.writerGeneration,
        ...(admissionState.authCtx.kind === "pool" ? { credentialGeneration: admissionState.authCtx.generation } : {}),
      });
    }
  } else {
    if (terminalBodyWillRecord) {
      options.setTerminalOutcomeRecorder?.(createNativeTerminalReporter({
        requestContext: args.requestContext, admissionState, requestState, terminalRecorder, recordSubagentQuotaFailure: false,
      }));
    }
    if (isKeyedRequestOwnedMain(admissionState.authCtx) && !terminalBodyWillRecord && !upstreamResponse.ok
      && !isNonReplayableResponse(upstreamResponse) && !isReplayRefusalResponse(upstreamResponse)
      && !wasPermanentAccountRefusal(upstreamResponse) && isCanonicalOpenAiForwardProvider(route.provider)) {
      const outcome = upstreamResponse.status >= 500 && await shouldRetryCodexPoolAccountQuota(upstreamResponse, options.abortSignal)
        ? 429 : upstreamResponse.status;
      releaseRequestOwnedMainOnOutcome(admissionState.authCtx, outcome, route.modelId);
    }
    if (arrivalMainDispatch && !isMainQuotaDispatchWsClaimed(arrivalMainDispatch)
      && !(isCodexWsUpstreamResponse(upstreamResponse) || isCodexWsPreludeProjection(upstreamResponse))) {
      const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
      if (isMainQuotaDispatchLive(arrivalMainDispatch)) {
        applyAccountQuotaFromUpstreamHeaders(MAIN_CODEX_ACCOUNT_ID, upstreamResponse.headers,
          arrivalMainDispatch.configGeneration, arrivalMainDispatch.writer, { modelId: route.modelId });
      }
    }
  }
  return terminalRecorder;
}

export async function deliverPassthroughNonReplayableOrRedirect(args: {
  upstreamResponse: Response;
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "options">;
  requestState: Pick<PassthroughDeliveryRequestState, "route">;
  upstream: AbortController;
  headers: Headers;
  passthroughCt: string | null;
  codexPermissions: CodexPassthroughPermissions | undefined;
  privateDelivery: ReturnType<typeof createCodexPassthroughPrivateDelivery>;
}): Promise<Response | undefined> {
  const { logCtx, options } = args.requestContext;
  const { route } = args.requestState;
  const { upstreamResponse, upstream, headers, passthroughCt, codexPermissions, privateDelivery } = args;
  const terminalReplacement = isTerminalResetReplacement(upstreamResponse);
  const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
  const localFailure = codexLocalFailure(upstreamResponse);
  const comboPrivate = privateDelivery.comboArgs(passthroughCt, headers);
  if (!upstreamResponse.ok && localFailure && decideCodexLocalError(codexPermissions, localFailure).kind === "gateway") {
    return await privateDelivery.buildProtectedResponse(upstreamResponse, headers, () => relayWithAbort(upstreamResponse.body, upstream));
  }
  if ((terminalReplacement || (isNonReplayableResponse(upstreamResponse) && !isReplayRefusalResponse(upstreamResponse) && !wasPermanentAccountRefusal(upstreamResponse))) && codexPermissions?.redactUpstreamErrors !== false) {
    if (options.comboAttempt) {
      const comboCause: Pick<typeof logCtx, "causeHint"> = {};
      const failureResult = await privateDelivery.runProtected(() =>
        consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth, comboPrivate?.protect, comboPrivate?.headers, comboPrivate?.deadlines));
      if (!failureResult.ok) return failureResult.failed;
      const failure = failureResult.value;
      if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
      const response = await sanitizeNonReplayableUpstreamError(failure.response, upstream.signal, {
        terminalReplacement, grokOAuthLogCtx: grokOAuth ? logCtx : undefined,
      });
      options.onConsumedComboFailure?.({ ...failure, response });
      return response;
    }
    return await sanitizeNonReplayableUpstreamError(upstreamResponse, upstream.signal, {
      terminalReplacement, grokOAuthLogCtx: grokOAuth ? logCtx : undefined,
    });
  }
  if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
    return await privateDelivery.buildProtectedResponse(upstreamResponse, headers, () => upstreamResponse.body);
  }
  return undefined;
}
