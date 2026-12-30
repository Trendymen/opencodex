import { isProviderTextDebugEnabled } from "../lib/debug-settings";
import { redactSecretString } from "../lib/redact";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const MAX_EVENT_TYPES = 64;
const MAX_SHAPE_TYPES = 16;
const DEFAULT_TEXT_SAMPLE_LIMIT = 256;
const MAX_TEXT_SAMPLE_LIMIT = 8 * 1024;
const MAX_ARTIFACT_TEXT_ENTRIES = 512;
const MAX_LIVE_TIMELINE_BYTES = 512 * 1024;
const DEFAULT_TIMELINE_LIMIT = 4_096;
const SAFE_ITEM_ID = /^[A-Za-z0-9_.:-]+$/;

const KNOWN_EVENT_TYPES = new Set([
  "response.json", "response.created", "response.in_progress", "response.completed", "response.failed",
  "response.incomplete", "response.output_item.added", "response.output_item.done", "response.content_part.added",
  "response.content_part.done", "response.output_text.delta", "response.output_text.done",
  "response.output_text.annotation.added", "response.reasoning_text.delta", "response.reasoning_text.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.function_call_arguments.delta", "response.function_call_arguments.done",
  "response.custom_tool_call_input.delta", "response.custom_tool_call_input.done",
  "response.refusal.delta", "response.refusal.done", "response.error",
]);
const KNOWN_ITEM_TYPES = new Set([
  "message", "reasoning", "function_call", "custom_tool_call", "tool_search_call", "web_search_call",
  "computer_call", "image_generation_call", "code_interpreter_call", "mcp_call", "mcp_list_tools",
  "mcp_approval_request", "item_reference", "compaction",
]);
const KNOWN_CONTENT_TYPES = new Set(["output_text", "reasoning_text", "summary_text", "refusal", "input_text"]);
const KNOWN_ROLES = new Set(["assistant", "user", "system", "developer"]);
const KNOWN_PHASES = new Set(["commentary", "final_answer"]);
const KNOWN_RESPONSE_STATUSES = new Set(["queued", "in_progress", "completed", "failed", "incomplete", "cancelled", "cancelling"]);

type InboundResponsesDebugStage = "upstream-inbound" | "downstream-after-rewrite";
type CapturedItemMeta = { itemId?: string; itemType?: string; role?: string; phase?: string };

type TextSampleEntry = {
  stage: InboundResponsesDebugStage;
  eventType: string;
  channel: string;
  kind: "delta" | "done" | "snapshot";
  itemId: string;
  itemType?: string;
  role?: string;
  phase?: string;
  text: string;
  textBytes: number;
  sampleBytes: number;
  truncated?: true;
};

type ObserverState = {
  timelineLimit: number;
  textSampleLimit: number;
  stage: InboundResponsesDebugStage;
  eventCounts: Record<string, number>;
  textBytes: { reasoningText: number; reasoningSummaryText: number; outputText: number };
  timeline: Record<string, unknown>[];
  timelineBytes: number;
  timelineTruncated: boolean;
  textSamples: TextSampleEntry[];
  textSampleBytes: number;
  textCaptureTruncated: boolean;
  terminal: "completed" | "failed" | "incomplete" | "none";
  kind: "inbound-sse-summary" | "inbound-json-summary" | "inbound-downstream-summary";
};

function knownLabel(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== "string") return undefined;
  return allowed.has(value) ? value : "other";
}

function payloadTypeSummary(value: unknown, allowed: ReadonlySet<string>): { types: string[]; truncated: boolean } {
  if (!Array.isArray(value)) return { types: [], truncated: false };
  return {
    types: value.slice(0, MAX_SHAPE_TYPES).map(entry => knownLabel(isPlainObject(entry) ? entry.type : undefined, allowed) ?? "other"),
    truncated: value.length > MAX_SHAPE_TYPES,
  };
}

function stringBytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

function utf8SamplePrefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

function safeItemId(value: unknown): string | undefined {
  if (typeof value !== "string" || redactSecretString(value) !== value || !SAFE_ITEM_ID.test(value)) return undefined;
  return Buffer.byteLength(value, "utf8") <= 128 ? value : undefined;
}

function sampleObserverText(
  state: ObserverState,
  channel: string,
  kind: "delta" | "done" | "snapshot",
  value: unknown,
  itemId: unknown,
  eventType: string,
  explicitMeta?: CapturedItemMeta,
): void {
  if (typeof value !== "string" || value.length === 0 || state.textSampleLimit === 0) return;
  const textBytes = Buffer.byteLength(value, "utf8");
  const redacted = redactSecretString(value);
  const cut = utf8SamplePrefix(redacted, state.textSampleLimit);
  const sampleBytes = Buffer.byteLength(cut, "utf8");
  const truncated = sampleBytes < Buffer.byteLength(redacted, "utf8");
  if (truncated) state.textCaptureTruncated = true;
  if (cut.length === 0) return;
  if (state.textSamples.length >= MAX_ARTIFACT_TEXT_ENTRIES || state.textSampleBytes + sampleBytes > MAX_LIVE_TIMELINE_BYTES) {
    state.textCaptureTruncated = true;
    return;
  }
  state.textSampleBytes += sampleBytes;
  const capturedItemId = safeItemId(itemId) ?? (itemId === undefined || itemId === null ? "missing" : "redacted");
  state.textSamples.push({
    stage: state.stage,
    eventType,
    channel,
    kind,
    itemId: capturedItemId,
    ...(explicitMeta?.itemType ? { itemType: explicitMeta.itemType } : {}),
    ...(explicitMeta?.role ? { role: explicitMeta.role } : {}),
    ...(explicitMeta?.phase ? { phase: explicitMeta.phase } : {}),
    text: cut,
    textBytes,
    sampleBytes,
    ...(truncated ? { truncated: true as const } : {}),
  });
}

function addObserverEvent(state: ObserverState, type: string): void {
  let key = knownLabel(type, KNOWN_EVENT_TYPES) ?? "other";
  if (!Object.hasOwn(state.eventCounts, key) && Object.keys(state.eventCounts).length >= MAX_EVENT_TYPES - 1) key = "other";
  state.eventCounts[key] = (state.eventCounts[key] ?? 0) + 1;
}

function addObserverTimeline(state: ObserverState, entry: Record<string, unknown>): void {
  if (state.timeline.length >= state.timelineLimit) { state.timelineTruncated = true; return; }
  const next = { seq: state.timeline.length, ...entry };
  const nextBytes = Buffer.byteLength(JSON.stringify(next), "utf8");
  if (state.timelineBytes + nextBytes > MAX_LIVE_TIMELINE_BYTES) { state.timelineTruncated = true; return; }
  const { outputSample: _sample, outputTextBytes: _bytes, ...structural } = next as Record<string, unknown>;
  state.timeline.push(structural);
  state.timelineBytes += nextBytes;
}

function noteObserverOutputItem(state: ObserverState, type: string, item: unknown): void {
  if (!isPlainObject(item)) { addObserverTimeline(state, { type }); return; }
  const content = payloadTypeSummary(item.content, KNOWN_CONTENT_TYPES);
  const itemType = knownLabel(item.type, KNOWN_ITEM_TYPES);
  const meta: CapturedItemMeta = {
    ...(safeItemId(item.id) ? { itemId: safeItemId(item.id) } : {}),
    ...(itemType ? { itemType } : {}),
    ...(knownLabel(item.role, KNOWN_ROLES) ? { role: knownLabel(item.role, KNOWN_ROLES) } : {}),
    ...(knownLabel(item.phase, KNOWN_PHASES) ? { phase: knownLabel(item.phase, KNOWN_PHASES) } : {}),
  };
  const joinedText = Array.isArray(item.content)
    ? item.content.map(part => isPlainObject(part) && typeof part.text === "string" ? part.text : "").join("") : "";
  let outputSample = "";
  if (joinedText) {
    outputSample = joinedText.slice(0, state.textSampleLimit);
    while (outputSample.length > 0 && Buffer.byteLength(outputSample, "utf8") > state.textSampleLimit) {
      outputSample = outputSample.slice(0, -1);
    }
  }
  const base = {
    type,
    ...meta,
    ...(type === "response.output_item.added" && itemType === "reasoning"
      ? { hasContentArray: Array.isArray(item.content), hasSummaryArray: Array.isArray(item.summary) } : {}),
    ...(Array.isArray(item.content)
      ? { contentTypes: content.types, ...(content.truncated ? { contentTypesTruncated: true } : {}) } : {}),
    ...(Array.isArray(item.summary) ? { summaryParts: item.summary.length } : {}),
    ...(outputSample ? { outputSample, outputTextBytes: Buffer.byteLength(joinedText, "utf8") } : {}),
    ...(typeof item.encrypted_content === "string" && item.encrypted_content.length > 0 ? { hasEncryptedContent: true } : {}),
  };
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (!isPlainObject(part)) continue;
      const partType = knownLabel(part.type, KNOWN_CONTENT_TYPES);
      if (partType === "reasoning_text") sampleObserverText(state, "reasoningText", "snapshot", part.text, item.id, type, meta);
      if (partType === "output_text") sampleObserverText(state, "outputText", "snapshot", part.text, item.id, type, meta);
    }
  }
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (isPlainObject(part) && knownLabel(part.type, KNOWN_CONTENT_TYPES) === "summary_text") {
        sampleObserverText(state, "reasoningSummaryText", "snapshot", part.text, item.id, type, meta);
      }
    }
  }
  addObserverTimeline(state, base);
}

function noteObserverResponse(state: ObserverState, type: string, responseValue: unknown): void {
  const response = isPlainObject(responseValue) ? responseValue : {};
  const output = payloadTypeSummary(response.output, KNOWN_ITEM_TYPES);
  addObserverTimeline(state, {
    type,
    ...(knownLabel(response.status, KNOWN_RESPONSE_STATUSES)
      ? { responseStatus: knownLabel(response.status, KNOWN_RESPONSE_STATUSES) } : {}),
    ...(Array.isArray(response.output)
      ? { outputItemTypes: output.types, ...(output.truncated ? { outputItemTypesTruncated: true } : {}) } : {}),
  });
}

function noteObserverOutputTextBytes(state: ObserverState, item: Record<string, unknown>): void {
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (!isPlainObject(part)) continue;
      const type = knownLabel(part.type, KNOWN_CONTENT_TYPES);
      if (type === "reasoning_text") state.textBytes.reasoningText += stringBytes(part.text);
      if (type === "output_text") state.textBytes.outputText += stringBytes(part.text);
    }
  }
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (isPlainObject(part)) state.textBytes.reasoningSummaryText += stringBytes(part.text);
    }
  }
}

function recordObserverTextEvent(
  state: ObserverState,
  channel: "reasoningText" | "reasoningSummaryText" | "outputText",
  payload: Record<string, unknown>,
  timelineType: string,
): void {
  const value = typeof payload.delta === "string" ? payload.delta : payload.text;
  const bytes = stringBytes(value);
  const isDelta = typeof payload.type === "string" && payload.type.endsWith("delta");
  sampleObserverText(state, channel, isDelta ? "delta" : "done", value, payload.item_id, timelineType);
  state.textBytes[channel] += bytes;
  addObserverTimeline(state, isDelta ? { type: timelineType, deltaBytes: bytes } : { type: timelineType, textBytes: bytes });
}

function noteObserverPayload(state: ObserverState, payload: unknown): void {
  if (!isPlainObject(payload) || typeof payload.type !== "string") return;
  addObserverEvent(state, payload.type);
  const timelineType = knownLabel(payload.type, KNOWN_EVENT_TYPES) ?? "other";
  switch (payload.type) {
    case "response.reasoning_text.delta":
    case "response.reasoning_text.done":
      recordObserverTextEvent(state, "reasoningText", payload, timelineType);
      return;
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_summary_text.done":
      recordObserverTextEvent(state, "reasoningSummaryText", payload, timelineType);
      return;
    case "response.output_text.delta":
    case "response.output_text.done":
      recordObserverTextEvent(state, "outputText", payload, timelineType);
      return;
    case "response.output_item.added":
    case "response.output_item.done":
      noteObserverOutputItem(state, timelineType, payload.item);
      return;
    case "response.completed":
    case "response.failed":
    case "response.incomplete":
      state.terminal = payload.type === "response.completed"
        ? "completed" : payload.type === "response.failed" ? "failed" : "incomplete";
      noteObserverResponse(state, timelineType, payload.response);
      return;
    default:
      addObserverTimeline(state, { type: timelineType });
  }
}

function noteObserverJsonResponse(state: ObserverState, payload: unknown): void {
  state.kind = "inbound-json-summary";
  addObserverEvent(state, "response.json");
  if (!isPlainObject(payload)) {
    addObserverTimeline(state, { type: "response.json", responseKind: typeof payload });
    return;
  }
  if (payload.status === "completed" || payload.status === "failed" || payload.status === "incomplete") {
    state.terminal = payload.status;
  }
  noteObserverResponse(state, "response.json", payload);
  if (!Array.isArray(payload.output)) return;
  for (const item of payload.output) {
    if (isPlainObject(item)) noteObserverOutputTextBytes(state, item);
    noteObserverOutputItem(state, "response.output_item.done", item);
  }
}

export function createInboundResponsesDebugObserver(options: {
  timelineLimit?: number;
  textSampleLimit?: number;
  stage?: InboundResponsesDebugStage;
} = {}): {
  notePayload: (payload: unknown) => void;
  noteJsonResponse: (payload: unknown) => void;
  summary: () => {
    kind: "inbound-sse-summary" | "inbound-json-summary" | "inbound-downstream-summary";
    terminal: "completed" | "failed" | "incomplete" | "none";
    eventCounts: Record<string, number>;
    textBytes: { reasoningText: number; reasoningSummaryText: number; outputText: number };
    timeline: Record<string, unknown>[];
    timelineTruncated: boolean;
    textSamples?: TextSampleEntry[];
    textRef?: string;
    textCaptureTruncated?: boolean;
  };
} {
  const state: ObserverState = {
    timelineLimit: Math.max(0, Math.trunc(options.timelineLimit ?? DEFAULT_TIMELINE_LIMIT)),
    textSampleLimit: isProviderTextDebugEnabled()
      ? Math.min(MAX_TEXT_SAMPLE_LIMIT, Math.max(0, Math.trunc(options.textSampleLimit ?? DEFAULT_TEXT_SAMPLE_LIMIT)))
      : 0,
    stage: options.stage ?? "upstream-inbound",
    eventCounts: {},
    textBytes: { reasoningText: 0, reasoningSummaryText: 0, outputText: 0 },
    timeline: [],
    timelineBytes: 0,
    timelineTruncated: false,
    textSamples: [],
    textSampleBytes: 0,
    textCaptureTruncated: false,
    terminal: "none",
    kind: "inbound-sse-summary",
  };
  return {
    notePayload: payload => noteObserverPayload(state, payload),
    noteJsonResponse: payload => noteObserverJsonResponse(state, payload),
    summary: () => ({
      kind: state.kind,
      terminal: state.terminal,
      eventCounts: state.eventCounts,
      textBytes: state.textBytes,
      timeline: state.timeline,
      timelineTruncated: state.timelineTruncated,
      ...(state.textSamples.length > 0 ? { textSamples: state.textSamples } : {}),
      ...(state.textCaptureTruncated ? { textCaptureTruncated: true } : {}),
    }),
  };
}
