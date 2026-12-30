import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { debugProviderDiagnostic } from "../lib/debug";
import { isDebugEnabled, isProviderTextDebugEnabled } from "../lib/debug-settings";
import { carryPacedStream, pacedQueuingStrategy } from "../lib/paced-stream";
import { createSseInspector } from "../server/relay";
import {
  abandonProviderDebugCaptureGroup,
  beginProviderDebugCaptureGroup,
  completeProviderDebugCaptureGroup,
  persistProviderDebugCaptureArtifact,
  persistProviderDebugFile,
} from "./debug-persistence";
import { createInboundResponsesDebugObserver } from "./inbound-response-debug-observer";

const MAX_CONTEXT_BYTES = 256;
const SAFE_CONTEXT_VALUE = /^[A-Za-z0-9._~/:@+-]+$/;
const OPAQUE_THREAD_TAG = /^[a-f0-9]{12}$/;

function observeClientBoundResponsesSse(
  body: ReadableStream<Uint8Array>,
  observer: ReturnType<typeof createInboundResponsesDebugObserver> | undefined,
  persist: () => void,
): ReadableStream<Uint8Array> {
  if (!observer) return body;
  const inspector = createSseInspector({ onParsedPayload: payload => observer.notePayload(payload) });
  const reader = body.getReader();
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    try { inspector.finish(); } catch { /* diagnostics must not alter delivery */ }
    inspector.dispose();
    persist();
  };
  return carryPacedStream(body, new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          settle();
          controller.close();
          return;
        }
        if (value) inspector.feed(value);
        controller.enqueue(value);
      } catch (error) {
        settle();
        controller.error(error);
      }
    },
    cancel(reason) {
      settle();
      return reader.cancel(reason);
    },
  }, pacedQueuingStrategy(body)));
}

function persistInboundResponsesDebugSummary(args: {
  observer: ReturnType<typeof createInboundResponsesDebugObserver>;
  host: string;
  pathname: string;
  model: string;
  stage?: "upstream-inbound" | "downstream-after-rewrite";
  threadIdTag?: string;
  httpStatus?: number;
  writeArtifact?: boolean;
  persist?: (entry: Record<string, unknown>) => void;
}): void {
  if (!isDebugEnabled()) return;
  const context = (value: string): string => (
    Buffer.byteLength(value, "utf8") <= MAX_CONTEXT_BYTES && SAFE_CONTEXT_VALUE.test(value) ? value : "other"
  );
  const observerSummary = args.observer.summary();
  const textSamples = isProviderTextDebugEnabled() ? observerSummary.textSamples ?? [] : [];
  const textCaptureTruncated = observerSummary.textCaptureTruncated === true;
  const { textSamples: _s, textCaptureTruncated: _t, ...summary } = observerSummary as unknown as Record<string, unknown>;
  const textPayload = args.writeArtifact !== false && textSamples.length > 0
    ? textSamples.map((sample: { channel: string; kind: string; text: string }) => `${JSON.stringify(sample)}\n`).join("")
    : undefined;
  let textRef: string | undefined;
  const sourceTimeline = summary.timeline as Array<Record<string, unknown>>;
  const timelineRows = sourceTimeline.filter(
    row => typeof (row as { type?: unknown }).type === "string" && String((row as { type?: unknown }).type).endsWith(".delta"),
  );
  const timelinePayload = timelineRows.length > 0 ? timelineRows.map(row => `${JSON.stringify(row)}\n`).join("") : undefined;
  let timelineRef: string | undefined;
  const now = new Date();
  const debugDay = now.toISOString().slice(0, 10);
  const debugHour = String(now.getUTCHours()).padStart(2, "0");
  const reserveBytes = Buffer.byteLength(textPayload ?? "", "utf8") + Buffer.byteLength(timelinePayload ?? "", "utf8");
  const group = args.persist ? undefined : (textPayload || timelinePayload) ? beginProviderDebugCaptureGroup(reserveBytes) : undefined;
  if (textPayload) {
    textRef = group
      ? persistProviderDebugCaptureArtifact(group, "artifact", textPayload)
      : args.persist ? posix.join("provider-debug-artifacts", debugDay, debugHour, `${Date.now()}-${randomUUID()}.jsonl`) : undefined;
    if (textRef && !group && !persistProviderDebugFile(textRef, textPayload)) textRef = undefined;
  }
  if (timelinePayload) {
    timelineRef = group
      ? persistProviderDebugCaptureArtifact(group, "timeline", timelinePayload)
      : args.persist ? posix.join("provider-debug", debugDay, debugHour, "timelines", `timeline-${Date.now()}-${randomUUID()}.jsonl`) : undefined;
    if (timelineRef && !group && !persistProviderDebugFile(timelineRef, timelinePayload)) timelineRef = undefined;
    if (timelineRef) {
      summary.timeline = sourceTimeline.filter(
        row => !(typeof (row as { type?: unknown }).type === "string" && String((row as { type?: unknown }).type).endsWith(".delta")),
      );
    }
  }
  const entry: Record<string, unknown> = {
    ...summary,
    ...(args.stage === "downstream-after-rewrite" ? { kind: "inbound-downstream-summary" } : {}),
    ...(args.stage ? { stage: args.stage } : {}),
    ...(group ? { debugGroup: group.id } : {}),
    ...(textRef ? { textRef } : {}),
    timelineRef,
    ...(textCaptureTruncated ? { textCaptureTruncated: true } : {}),
    host: context(args.host),
    pathname: context(args.pathname),
    model: context(args.model),
    ...(args.threadIdTag && OPAQUE_THREAD_TAG.test(args.threadIdTag) ? { threadIdTag: args.threadIdTag } : {}),
    ...(args.httpStatus !== undefined && Number.isInteger(args.httpStatus)
      && args.httpStatus >= 100 && args.httpStatus <= 599 ? { httpStatus: args.httpStatus } : {}),
  };
  if (args.persist) { args.persist(entry); return; }
  try {
    debugProviderDiagnostic("openai-responses", typeof entry.kind === "string" ? entry.kind : "inbound-sse-summary", entry, { durableFullLine: true });
  } finally {
    if (group && !completeProviderDebugCaptureGroup(group)) abandonProviderDebugCaptureGroup(group);
  }
}

// 统一管理直通响应的上游与下游调试观察和落盘。
export function createPassthroughResponsesDebugHelper(args: {
  inboundObserver?: ReturnType<typeof createInboundResponsesDebugObserver>;
  requestUrl?: string;
  model: string;
  threadIdTag?: string;
  httpStatus: number;
}) {
  let host = "";
  let pathname = "";
  try {
    const url = new URL(args.requestUrl ?? "");
    host = url.host;
    pathname = url.pathname;
  } catch {
    pathname = "invalid-url";
  }
  const downstreamObserver = isDebugEnabled() ? createInboundResponsesDebugObserver({ stage: "downstream-after-rewrite" }) : undefined;
  let inboundPersisted = false;
  let downstreamPersisted = false;
  const persistInbound = (): void => {
    if (inboundPersisted || !args.inboundObserver) return;
    inboundPersisted = true;
    persistInboundResponsesDebugSummary({
      observer: args.inboundObserver, host, pathname, model: args.model,
      stage: "upstream-inbound", threadIdTag: args.threadIdTag, httpStatus: args.httpStatus,
    });
  };
  const persistDownstream = (): void => {
    if (downstreamPersisted || !downstreamObserver) return;
    downstreamPersisted = true;
    persistInboundResponsesDebugSummary({
      observer: downstreamObserver, host, pathname, model: args.model,
      stage: "downstream-after-rewrite", threadIdTag: args.threadIdTag, httpStatus: args.httpStatus,
    });
  };
  const rawInboundSseTap = () => {
    if (!args.inboundObserver) return undefined;
    const inspector = createSseInspector({ onParsedPayload: payload => args.inboundObserver!.notePayload(payload) });
    return {
      onChunk: (chunk: Uint8Array) => inspector.feed(chunk),
      onFinish: () => inspector.finish(),
      onDispose: () => inspector.dispose(),
    };
  };
  const noteInboundJsonText = (text?: string): void => {
    if (args.inboundObserver) {
      if (text === undefined) args.inboundObserver.noteJsonResponse({});
      else {
        try { args.inboundObserver.noteJsonResponse(JSON.parse(text)); }
        catch { args.inboundObserver.noteJsonResponse({}); }
      }
    }
    persistInbound();
  };
  const noteDownstreamJson = (payload: unknown): void => {
    if (!downstreamObserver) return;
    downstreamObserver.noteJsonResponse(payload);
    persistDownstream();
  };
  const noteDownstreamJsonText = (text: string): void => {
    if (!downstreamObserver) return;
    try { downstreamObserver.noteJsonResponse(JSON.parse(text)); }
    catch { downstreamObserver.noteJsonResponse({}); }
    persistDownstream();
  };
  const createDownstreamSseInspector = () => downstreamObserver
    ? createSseInspector({ onParsedPayload: payload => downstreamObserver.notePayload(payload) })
    : undefined;
  const finishDownstreamSseInspector = (inspector?: ReturnType<typeof createSseInspector>): void => {
    try { inspector?.finish(); } catch { /* 诊断异常不影响正常交付 */ }
    inspector?.dispose();
    persistDownstream();
    persistInbound();
  };
  const observeDownstreamSse = (body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> =>
    observeClientBoundResponsesSse(body, downstreamObserver, persistDownstream);
  const wrapInboundCleanup = (cleanup: { before?: () => void; after?: () => void }) => (): void => {
    cleanup.before?.();
    persistInbound();
    cleanup.after?.();
  };
  const wrapDownstreamCleanup = (inspector: ReturnType<typeof createSseInspector> | undefined, after?: () => void) => (): void => {
    finishDownstreamSseInspector(inspector);
    after?.();
  };
  return {
    persistInbound, persistDownstream, rawInboundSseTap, noteInboundJsonText, noteDownstreamJson,
    noteDownstreamJsonText, createDownstreamSseInspector, finishDownstreamSseInspector,
    observeDownstreamSse, wrapInboundCleanup, wrapDownstreamCleanup,
  };
}
