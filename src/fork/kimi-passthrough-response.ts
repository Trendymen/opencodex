import { rememberProxyErrorMessage } from "../lib/client-error-body";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { FunctionCallRepairSchemas } from "../responses/function-call-compat";
import type { RoutedNamespaceToolAliases } from "../responses/namespace-tool-compat";
import type { PassthroughDispatchInputs } from "../server/responses-passthrough-dispatch-types";
import type { NativeReplayGuard } from "../server/responses/native-replay-guard";
import type { OcxProviderConfig, OcxReasoningReplayScopeRef } from "../types";
import { createKimiPlaintextAgentGuard, KIMI_PLAINTEXT_AGENT_ERROR_CODE, KIMI_PLAINTEXT_AGENT_ERROR_MESSAGE } from "./kimi-plaintext-agent-guard";
import { bindKimiLocalReplayScope, containsRetainedKimiNativeReasoning, kimiReplayScopeForEndpoint, rememberKimiNativeReasoning } from "./kimi-reasoning-replay";
import { createKimiSplitAgentCallRepair } from "./kimi-split-agent-call";

type ReplayResponse = { id?: unknown; output?: unknown; status?: unknown };

export function bindKimiLocalReplayRequest(
  parsed: PassthroughDispatchInputs["requestState"]["parsed"],
  options: PassthroughDispatchInputs["requestContext"]["options"],
  route: PassthroughDispatchInputs["requestState"]["route"],
) {
  if (route.provider.authMode !== "forward" && route.provider.arkKimiResponsesModels?.includes(route.modelId)) {
    bindKimiLocalReplayScope(parsed._reasoningReplayScope, options, parsed._codexOwnThreadId);
  }
  return parsed;
}

export function createKimiPassthroughReplay(
  guard: Pick<NativeReplayGuard, "sendHandler" | "record">,
  state: () => {
    parsed: PassthroughDispatchInputs["requestState"]["parsed"];
    route: PassthroughDispatchInputs["requestState"]["route"];
    url: string;
  },
) {
  let servedScope: OcxReasoningReplayScopeRef | undefined;
  let servedBody: BodyInit | null | undefined;
  let retainedReasoning: boolean | undefined;
  const capture = (body: BodyInit | null | undefined, url?: string): void => {
    const { parsed, route, url: currentUrl } = state();
    servedScope = route.provider.authMode !== "forward" && route.provider.arkKimiResponsesModels?.includes(route.modelId)
      ? kimiReplayScopeForEndpoint(parsed._reasoningReplayScope, url ?? currentUrl) : undefined;
    servedBody = body;
    retainedReasoning = undefined;
  };
  const track = (next?: () => void) => (body?: BodyInit | null): void => guard.sendHandler(() => {
    next?.();
    capture(body);
  })(body);
  track.record = (request: Parameters<NativeReplayGuard["record"]>[0], body: BodyInit | null | undefined): void => {
    guard.record(request, body);
    capture(body, request.url);
  };
  track.hasRetainedReasoning = (body: string | undefined): boolean => {
    if (!servedScope || state().parsed._stripReasoningEncryptedContent !== true
      || typeof servedBody !== "string" || servedBody !== body) return false;
    if (retainedReasoning !== undefined) return retainedReasoning;
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(servedBody); } catch { return retainedReasoning = false; }
    return retainedReasoning = containsRetainedKimiNativeReasoning(parsedBody, servedScope);
  };
  track.remember = (
    accepted: unknown,
    response: { status?: unknown },
    rememberPassthroughResponse: ((response: ReplayResponse) => void) | undefined,
  ): void => {
    if (response.status === "completed" && servedScope) rememberKimiNativeReasoning((accepted as ReplayResponse | null)?.output, servedScope);
    rememberPassthroughResponse?.(accepted as ReplayResponse);
  };
  return track;
}

export function createKimiDeliveryHandlers(options: {
  provider: OcxProviderConfig;
  modelId: string;
  plaintextDecision: boolean | undefined;
  schemas: FunctionCallRepairSchemas;
  aliases: () => readonly RoutedNamespaceToolAliases[];
  budget?: TranslatorBudget;
  logCtx: object;
}) {
  const opaqueAgentGuard = createKimiPlaintextAgentGuard({
    provider: options.provider,
    modelId: options.modelId,
    plaintextDecision: options.plaintextDecision,
    schemas: options.schemas,
    aliases: options.aliases,
    budget: options.budget,
    onRefusal: () => rememberProxyErrorMessage(options.logCtx, KIMI_PLAINTEXT_AGENT_ERROR_MESSAGE, {
      status: 502,
      type: "upstream_error",
      code: KIMI_PLAINTEXT_AGENT_ERROR_CODE,
    }),
  });
  const splitAgentCalls = createKimiSplitAgentCallRepair({
    provider: options.provider,
    modelId: options.modelId,
    schemas: options.schemas,
    budget: options.budget,
  });
  return {
    active: splitAgentCalls !== undefined || opaqueAgentGuard !== undefined,
    splitBlockRewrite: splitAgentCalls?.blockRewrite,
    guardBlockRewrite: opaqueAgentGuard?.blockRewrite,
    applyJson: (json: string): { ok: true; json: string } | { ok: false; response: Response } => {
      let current = json;
      if (splitAgentCalls) {
        const repaired = splitAgentCalls.rewriteJson(current);
        if (repaired === undefined) return { ok: false, response: splitAgentCalls.errorResponse() };
        current = repaired;
      }
      if (opaqueAgentGuard?.rejectJson(current)) {
        return { ok: false, response: opaqueAgentGuard.errorResponse() };
      }
      return { ok: true, json: current };
    },
  };
}
