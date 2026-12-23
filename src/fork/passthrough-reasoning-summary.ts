/** Opt-in reasoning summary projection for third-party non-GPT native Responses passthrough. */

import type { TranslatorBudget } from "../lib/translator-budget";
import { isThirdPartyNonGptResponsesRoute } from "../providers/openai-tiers-destination";
import type { InboundWire } from "../providers/registry/types";
import {
  createReasoningSummaryChannelBlockRewrite,
  rewriteReasoningSummaryInJson,
} from "../server/responses-reasoning-summary-rewrite";
import type { SseBlockRewrite } from "../server/sse-payload-rewrite";
import type { OcxProviderConfig } from "../types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Check whether a third-party non-GPT Responses route opts into summary projection. */
export function shouldProjectPassthroughReasoningSummary(
  rawBody: unknown,
  provider: OcxProviderConfig,
  modelId: string,
  inboundWire: InboundWire,
): boolean {
  if (inboundWire !== "responses") return false;
  if (!isThirdPartyNonGptResponsesRoute(provider, modelId)) return false;
  if (provider.rawReasoningAsSummary !== true || provider.hideRawReasoning === true) return false;
  if (isPlainObject(rawBody) && isPlainObject(rawBody.reasoning) && rawBody.reasoning.summary === "none") {
    return false;
  }
  return true;
}

/** Build the SSE block rewrite when a third-party non-GPT passthrough route opts in. */
export function createPassthroughReasoningSummaryBlockRewrite(
  rawBody: unknown,
  provider: OcxProviderConfig,
  modelId: string,
  inboundWire: InboundWire,
  translatorBudget?: TranslatorBudget,
): SseBlockRewrite | undefined {
  if (!shouldProjectPassthroughReasoningSummary(rawBody, provider, modelId, inboundWire)) return undefined;
  return createReasoningSummaryChannelBlockRewrite({ translatorBudget });
}

function rewriteReasoningSummaryJsonText(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json;
  }
  const rewritten = rewriteReasoningSummaryInJson(parsed);
  return rewritten !== parsed ? JSON.stringify(rewritten) : json;
}

/** Project non-streaming JSON reasoning items when a third-party non-GPT passthrough route opts in. */
export function rewritePassthroughReasoningSummaryJsonString(
  json: string,
  rawBody: unknown,
  provider: OcxProviderConfig,
  modelId: string,
  inboundWire: InboundWire,
): string {
  if (!shouldProjectPassthroughReasoningSummary(rawBody, provider, modelId, inboundWire)) return json;
  return rewriteReasoningSummaryJsonText(json);
}

/** Build paired SSE and JSON summary projection handlers for a passthrough turn. */
export function createPassthroughReasoningSummary(
  rawBody: unknown,
  provider: OcxProviderConfig,
  modelId: string,
  inboundWire: InboundWire,
  translatorBudget?: TranslatorBudget,
): {
  blockRewrite: SseBlockRewrite | undefined;
  rewriteJson: (json: string) => string;
} {
  const enabled = shouldProjectPassthroughReasoningSummary(rawBody, provider, modelId, inboundWire);
  return {
    blockRewrite: enabled ? createReasoningSummaryChannelBlockRewrite({ translatorBudget }) : undefined,
    rewriteJson: (json: string) => (enabled ? rewriteReasoningSummaryJsonText(json) : json),
  };
}
