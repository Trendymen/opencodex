import type { SseInspector } from "../server/relay";
import type { SseBlockRewrite } from "../server/sse-payload-rewrite";
import type { ResponsesTerminalStatus } from "../bridge";
import type { CodexPassthroughPermissions } from "./codex-passthrough-contract";
import { TRANSLATOR_MAX_SSE_EVENT_BYTES } from "../lib/translator-budget";
import { responsesCompletionError } from "../lib/errors";
import type { RequestLogContext } from "../server/request-log";
import { upstreamErrorIsLocal } from "../server/request-log-failure-detail";
import { snapshotTerminalClassifierState } from "../server/request-log-terminal-status";

export function codexRawJsonTerminal(response: Record<string, unknown>, permissions?: CodexPassthroughPermissions):
  { payload: Record<string, unknown>; status: ResponsesTerminalStatus } | undefined {
  if (permissions?.backfillResponseFields !== false && permissions?.synthesizeTerminalFailure !== false) return undefined;
  const status = codexDoneTerminalStatus({ type: "response.done", response })!;
  return { payload: { type: permissions?.synthesizeTerminalFailure === false ? "response.done" : `response.${status}`, response }, status };
}

export function codexRawErrorBody(text: string, permissions?: CodexPassthroughPermissions): { response: unknown } | undefined {
  if (permissions?.backfillResponseFields !== false && permissions?.synthesizeTerminalFailure !== false && permissions?.redactUpstreamErrors !== false) return undefined;
  try { return { response: JSON.parse(text) }; }
  catch { return { response: text }; }
}

export function codexRawJsonSse(response: Record<string, unknown>, permissions?: CodexPassthroughPermissions): ReadableStream<Uint8Array> | undefined {
  const terminal = codexRawJsonTerminal(response, permissions); if (!terminal) return undefined;
  const bytes = new TextEncoder().encode(`event: ${terminal.payload.type}\ndata: ${JSON.stringify(terminal.payload)}\n\n`);
  if (bytes.byteLength > TRANSLATOR_MAX_SSE_EVENT_BYTES) throw new RangeError("Responses JSON terminal exceeds the SSE event limit");
  return new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
}

export function codexDoneTerminalStatus(value: unknown): ResponsesTerminalStatus | null {
  const event = value && typeof value === "object" ? value as { type?: unknown; response?: { status?: unknown } } : undefined;
  if (event?.type !== "response.done") return null;
  if (event.response?.status === "completed") {
    return responsesCompletionError({ ...event, type: "response.completed" }) ? "failed" : "completed";
  }
  return event.response?.status === "incomplete" || event.response?.status === "cancelled" ? "incomplete" : "failed";
}

export function codexDoneTerminalLogEvent(
  value: unknown,
  status = codexDoneTerminalStatus(value),
): Record<string, unknown> | undefined {
  if (status === null) return undefined;
  const event = value as Record<string, unknown> & { response?: { status?: unknown } };
  const type = event.response?.status === "completed" ? "completed" : status;
  return { ...event, type: `response.${type}` };
}

export function relayUnmodifiedCodexSse(body: ReadableStream<Uint8Array>, upstream: AbortController,
  inspector: SseInspector, onClientGone?: (reason?: unknown) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader(); let closed = false;
  const dispose = () => { inspector.dispose(); try { reader.releaseLock(); } catch { /* pending read */ } };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read(); if (closed) return;
        if (next.done) { inspector.finish(); closed = true; controller.close(); dispose(); return; }
        inspector.feed(next.value); controller.enqueue(next.value);
        if (inspector.terminalSeen()) {
          closed = true; controller.close(); const reason = "Responses terminal event received";
          onClientGone?.(reason); void reader.cancel(reason).catch(() => {}); dispose();
        }
      } catch (error) {
        if (closed) return; closed = true; inspector.dispose(); controller.error(error); upstream.abort(error);
        void reader.cancel(error).catch(() => {}); dispose();
      }
    },
    cancel(reason) {
      if (closed) return; closed = true; inspector.dispose();
      if (onClientGone) onClientGone(reason); else upstream.abort(reason);
      void reader.cancel(reason).catch(() => {}); dispose();
    },
  });
}

// 在客户端流改写阶段旁路采集已修复的响应续接快照。
function createPassthroughClientCacheBlockRewrite(inspector: SseInspector): SseBlockRewrite {
  const encoder = new TextEncoder();
  return Object.assign((block: string): readonly string[] => {
    inspector.feed(encoder.encode(`${block}\n\n`));
    return [block];
  }, { dispose: () => inspector.dispose() });
}

export function syncPassthroughUpstreamHttpStatus(
  logCtx: { upstreamHttpStatus?: number; activeAttempt?: { upstreamHttpStatus?: number } },
  status: number,
  record: boolean,
): void {
  if (record) {
    logCtx.upstreamHttpStatus = status;
    if (logCtx.activeAttempt) logCtx.activeAttempt.upstreamHttpStatus = status;
  } else delete logCtx.upstreamHttpStatus;
}

function shouldApplyPassthroughClientCacheRewrite(input: {
  canonicalBufferedJson: boolean;
  grokUpstreamEchoEnabled: boolean;
  hasKimiHandlers: boolean;
  hasPlaintextV2AgentMessageTools: boolean;
  hasReasoningSummaryRewrite: boolean;
  hasRememberPassthroughResponse: boolean;
  codexPermissions?: CodexPassthroughPermissions;
  hasWireBlockRewrites: boolean;
}): boolean {
  return !input.canonicalBufferedJson
    && !input.grokUpstreamEchoEnabled
    && (input.hasKimiHandlers
      || input.hasPlaintextV2AgentMessageTools
      || (input.hasReasoningSummaryRewrite && input.hasRememberPassthroughResponse)
      || (!!input.codexPermissions && input.hasRememberPassthroughResponse && input.hasWireBlockRewrites));
}

export function buildPassthroughClientCacheBlockRewrite(
  input: Parameters<typeof shouldApplyPassthroughClientCacheRewrite>[0],
  createInspector: () => SseInspector,
): SseBlockRewrite | undefined {
  return shouldApplyPassthroughClientCacheRewrite(input)
    ? createPassthroughClientCacheBlockRewrite(createInspector())
    : undefined;
}

const RAW_TERMINAL_LOG_FIELDS = [
  "observedTerminalStatus", "terminalHttpStatus", "terminalErrorCode", "terminalIncompleteReason",
  "committedIncompleteReason", "terminalResetAt", "upstreamError", "upstreamErrorCode", "upstreamErrorType", "failureDetail",
] as const;

export function createRawTerminalRollbackTracker(logCtx: RequestLogContext): {
  onBeforeLog(rawTransition?: "terminal" | "successor"): () => void;
} {
  const context = logCtx as unknown as Record<string, unknown>;
  let resetRawTerminal: (() => void) | undefined;
  return {
    onBeforeLog(rawTransition?: "terminal" | "successor"): () => void {
      if (rawTransition === "successor") {
        if (!upstreamErrorIsLocal(logCtx) && logCtx.terminalSource !== "synthetic" && logCtx.localTerminalReason === undefined) {
          resetRawTerminal?.();
        }
        resetRawTerminal = undefined;
      }
      if (rawTransition !== "terminal") return () => {};
      const before = RAW_TERMINAL_LOG_FIELDS.map(field => context[field]);
      const classifier = snapshotTerminalClassifierState(logCtx);
      return () => {
        const after = RAW_TERMINAL_LOG_FIELDS.map(field => context[field]);
        const resetClassifier = classifier();
        resetRawTerminal = () => {
          RAW_TERMINAL_LOG_FIELDS.forEach((field, index) => {
            if (Object.is(before[index], after[index]) || !Object.is(context[field], after[index])) return;
            if (before[index] === undefined) delete context[field];
            else context[field] = before[index];
          });
          resetClassifier();
        };
      };
    },
  };
}
