import { inspectResponseLogSsePayload, usageFromResponsesPayload, type RequestLogContext } from "../request-log";
import { upstreamErrorIsLocal } from "../request-log-failure-detail";
import { snapshotTerminalClassifierState } from "../request-log-terminal-status";
import type { OcxUsage } from "../../types";
import { MAX_NATIVE_STEERING_RESPONSES } from "./native-steering";
import { rememberConfigurationUpdateEffortForLog } from "./configuration-update-effort";

/** Count every terminal once. Control frames may echo user input: never sample them. */
export function createNativeSteeringLogObserver(
  logCtx: RequestLogContext,
  onFirstOutput?: () => void,
): (payload: string, rawTransition?: "terminal" | "successor") => void {
  let outputSeen = false;
  const usages = new Map<string, OcxUsage>();
  const terminalFields = [
    "observedTerminalStatus", "terminalHttpStatus", "terminalErrorCode", "terminalIncompleteReason",
    "committedIncompleteReason", "terminalResetAt", "upstreamError", "upstreamErrorCode", "upstreamErrorType", "failureDetail",
  ] as const;
  const context = logCtx as unknown as Record<string, unknown>;
  let resetRawTerminal: (() => void) | undefined;
  return (payload, rawTransition) => {
    let event: { type?: string; delta?: unknown; response?: { id?: string; status?: string; usage?: unknown; incomplete_details?: { reason?: string } } };
    try { event = JSON.parse(payload); } catch { return; }
    if (event.type?.startsWith("response.steer.") || event.type?.startsWith("response.inject.")) return;
    if (rawTransition === "successor") {
      if (!upstreamErrorIsLocal(logCtx) && logCtx.terminalSource !== "synthetic" && logCtx.localTerminalReason === undefined) {
        resetRawTerminal?.();
      }
      resetRawTerminal = undefined;
    }
    const before = rawTransition === "terminal" ? terminalFields.map(field => context[field]) : undefined;
    const classifier = rawTransition === "terminal" ? snapshotTerminalClassifierState(logCtx) : undefined;
    if (!outputSeen && event.type?.endsWith(".delta") && typeof event.delta === "string" && event.delta.length) {
      outputSeen = true; onFirstOutput?.();
    }
    // A steered parent is not a failed logical turn. Keep its usage, but never
    // label an eventual successful successor as an upstream failure.
    if (!(event.type === "response.incomplete" && event.response?.incomplete_details?.reason === "steered")) {
      inspectResponseLogSsePayload(logCtx, payload);
    }
    if (before && classifier) {
      const after = terminalFields.map(field => context[field]);
      const resetClassifier = classifier();
      resetRawTerminal = () => {
        terminalFields.forEach((field, index) => {
          if (Object.is(before[index], after[index]) || !Object.is(context[field], after[index])) return;
          if (before[index] === undefined) delete context[field];
          else context[field] = before[index];
        });
        resetClassifier();
      };
    }
    const terminal = ["response.completed", "response.done", "response.failed", "response.incomplete"].includes(event.type ?? "");
    if (terminal && typeof event.response?.id === "string") {
      const rememberable = (event.type === "response.completed" || event.type === "response.incomplete")
        ? event.response.status !== "failed" && event.response.status !== "cancelled"
        : event.type === "response.done" && (event.response.status === "completed" || event.response.status === "incomplete");
      if (rememberable) rememberConfigurationUpdateEffortForLog(logCtx, event.response.id);
      const usage = usageFromResponsesPayload(event.response.usage);
      if (usage && (usages.has(event.response.id) || usages.size < MAX_NATIVE_STEERING_RESPONSES)) {
        // Retain numeric counters only, never arbitrary rawUsage metadata.
        const counters: OcxUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
        for (const key of ["totalTokens", "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "cacheCreation1hInputTokens", "reasoningOutputTokens"] as const) {
          if (typeof usage[key] === "number") counters[key] = usage[key];
        }
        usages.set(event.response.id, counters);
      }
    }
    if (!usages.size) return;
    const total: OcxUsage = { inputTokens: 0, outputTokens: 0 };
    for (const usage of usages.values()) {
      for (const key of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "cacheCreation1hInputTokens", "reasoningOutputTokens"] as const) {
        const value = usage[key];
        if (typeof value === "number" && Number.isFinite(value)) total[key] = (total[key] ?? 0) + value;
      }
    }
    logCtx.usage = total;
    if (logCtx.activeAttempt) logCtx.activeAttempt.usage = total;
  };
}
