import { validatesRestoredValue } from "../adapters/command-code-restored-schema";
import { stripResponsesOnlyEncryptedMarker } from "../adapters/responses-tool-schema";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../lib/translator-budget";
import { isOpenAiOperatedResponsesDestination } from "../providers/openai-tiers-destination";
import type { FunctionCallRepairSchema, FunctionCallRepairSchemas } from "../responses/function-call-compat";
import type { OcxProviderConfig } from "../types";

export const KIMI_SPLIT_MAX_ITEMS = 256;
const HISTORICAL_FIELDS = ["agent_type", "fork_turns", "message", "model", "reasoning_effort", "task_name"];
const HISTORICAL_SCHEMA: FunctionCallRepairSchema = {
  name: "spawn_agent",
  namespace: "collaboration",
  parameters: {
    type: "object",
    properties: Object.fromEntries(HISTORICAL_FIELDS.map(name => [name, { type: "string" }])),
    required: HISTORICAL_FIELDS,
    additionalProperties: false,
  },
};
const PAIRED_HISTORY_SCHEMA: FunctionCallRepairSchema = {
  ...HISTORICAL_SCHEMA,
  parameters: { ...HISTORICAL_SCHEMA.parameters, required: ["message", "task_name"] },
};
const WAIT_HISTORY_SCHEMA: FunctionCallRepairSchema = {
  name: "wait_agent",
  namespace: "collaboration",
  parameters: { type: "object", properties: { timeout_ms: { type: "number" } }, additionalProperties: false },
};

export type KimiSplitRecord = Record<string, unknown>;
type Fragment = { id: string; argumentsText: string };
export type SplitResult = {
  value: unknown;
  original: unknown[];
  fragments: Map<number, Fragment>;
  artifacts: Map<number, string>;
  argumentsText: string;
  rootIndex: number;
  root: KimiSplitRecord;
};

export function isKimiSplitRecord(value: unknown): value is KimiSplitRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isKimiSplitAgentRoute(provider: OcxProviderConfig, modelId: string): boolean {
  return provider.authMode !== "forward" && !isOpenAiOperatedResponsesDestination(provider)
    && provider.arkKimiResponsesModels?.includes(modelId) === true;
}

export function isKimiSplitTarget(item: unknown): item is KimiSplitRecord {
  return isKimiSplitRecord(item) && item.type === "function_call" && (item.name === "spawn_agent" || item.name === "wait_agent")
    && item.namespace === "collaboration" && typeof item.call_id === "string" && item.call_id.length > 0;
}

export function declaredKimiSplitSchema(schemas: FunctionCallRepairSchemas, name: string): FunctionCallRepairSchema | undefined {
  const schema = schemas.get("collaboration__" + name);
  return schema?.name === name && schema.namespace === "collaboration" ? schema : undefined;
}

export function anonymousSplitIdentity(item: unknown): item is KimiSplitRecord {
  return isKimiSplitRecord(item) && item.type === "function_call" && (item.name === "" || item.name === undefined)
    && (item.namespace === "" || item.namespace === undefined || item.namespace === null)
    && (item.call_id === "" || item.call_id === undefined || item.call_id === null)
    && typeof item.id === "string" && item.id.length > 0;
}

export function anonymousSplitCall(item: unknown): item is KimiSplitRecord {
  return anonymousSplitIdentity(item) && typeof item.arguments === "string";
}

function emptyAssistant(item: unknown): boolean {
  return isKimiSplitRecord(item) && item.type === "message" && item.role === "assistant" && Array.isArray(item.content)
    && item.content.length > 0 && item.content.every(part => isKimiSplitRecord(part) && part.type === "output_text" && part.text === "");
}

export function bareEmptyTextPart(part: unknown): boolean {
  return isKimiSplitRecord(part) && part.type === "output_text" && part.text === ""
    && Object.keys(part).every(key => key === "type" || key === "text"
      || ((key === "annotations" || key === "logprobs") && Array.isArray(part[key]) && part[key].length === 0));
}

export function bareEmptyAssistant(item: unknown, referencedIds: ReadonlySet<string>): boolean {
  if (!emptyAssistant(item) || !isKimiSplitRecord(item) || (typeof item.id === "string" && referencedIds.has(item.id))) return false;
  const fields = new Set(["type", "role", "content", "id", "status", "phase", "internal_chat_message_metadata_passthrough"]);
  if (Object.keys(item).some(key => !fields.has(key)) || (item.status !== undefined && item.status !== "completed")
    || (item.phase !== undefined && item.phase !== "commentary" && item.phase !== "final_answer")) return false;
  const metadata = item.internal_chat_message_metadata_passthrough;
  if (metadata !== undefined && (!isKimiSplitRecord(metadata)
    || Object.keys(metadata).some(key => key !== "turn_id" && key !== "content_item_kinds")
    || (metadata.turn_id !== undefined && typeof metadata.turn_id !== "string")
    || (metadata.content_item_kinds !== undefined && (!Array.isArray(metadata.content_item_kinds)
      || metadata.content_item_kinds.some(kind => kind !== "unknown"))))) return false;
  return (item.content as unknown[]).every(bareEmptyTextPart);
}

export function bareEmptyAssistantPreview(item: unknown): boolean {
  if (!isKimiSplitRecord(item) || (item.status !== undefined && item.status !== "in_progress" && item.status !== "completed")) return false;
  if (item.content !== undefined && (!Array.isArray(item.content) || !item.content.every(bareEmptyTextPart))) return false;
  const content = Array.isArray(item.content) && item.content.length > 0 ? item.content : [{ type: "output_text", text: "" }];
  return bareEmptyAssistant({ ...item, status: "completed", content }, new Set());
}

export function completedSplitRecord(value: KimiSplitRecord): boolean {
  return value.status === undefined || value.status === "completed";
}

function sameTurnEmptyBefore(input: unknown[], index: number, root: KimiSplitRecord, references: ReadonlySet<string>): boolean {
  const before = input[index - 1];
  const rootMetadata = root.internal_chat_message_metadata_passthrough;
  const beforeMetadata = isKimiSplitRecord(before) ? before.internal_chat_message_metadata_passthrough : undefined;
  return bareEmptyAssistant(before, references) && isKimiSplitRecord(rootMetadata) && typeof rootMetadata.turn_id === "string"
    && rootMetadata.turn_id.trim().length > 0 && isKimiSplitRecord(beforeMetadata) && beforeMetadata.turn_id === rootMetadata.turn_id;
}

export function validWaitValue(value: unknown, schema: FunctionCallRepairSchema): boolean {
  return isKimiSplitRecord(value) && Object.entries(value).every(([key, member]) =>
    key === "timeout_ms" && typeof member === "number" && Number.isSafeInteger(member) && member >= 0)
    && isKimiSplitRecord(schema.parameters) && schema.parameters.type === "object" && isKimiSplitRecord(schema.parameters.properties)
    && Object.hasOwn(schema.parameters.properties, "timeout_ms")
    && validatesRestoredValue(value, stripResponsesOnlyEncryptedMarker(schema.parameters));
}

function validArguments(text: string, schema: FunctionCallRepairSchema): boolean {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return false; }
  const wait = schema.name === "wait_agent" && schema.namespace === "collaboration";
  if (!isKimiSplitRecord(value) || (wait
    ? !validWaitValue(value, schema)
    : !Object.values(value).every(member => typeof member === "string"))) return false;
  const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const number = /(?:0|[1-9]\d*)/y;
  const seen = new Set<string>();
  let index = 0;
  const whitespace = () => { while (/\s/.test(text[index] ?? "") && index < text.length) index++; };
  whitespace();
  if (text[index++] !== "{") return false;
  whitespace();
  while (text[index] !== "}") {
    token.lastIndex = index;
    const key = token.exec(text);
    if (!key) return false;
    const name = JSON.parse(key[0]) as string;
    if (seen.has(name)) return false;
    seen.add(name);
    index = token.lastIndex;
    whitespace();
    if (text[index++] !== ":") return false;
    whitespace();
    const member = wait ? number : token;
    member.lastIndex = index;
    if (!member.exec(text)) return false;
    index = member.lastIndex;
    whitespace();
    if (text[index] === "}") break;
    if (text[index++] !== ",") return false;
    whitespace();
  }
  return schema.parameters !== undefined && validatesRestoredValue(value, stripResponsesOnlyEncryptedMarker(schema.parameters));
}

export function splitOutput(value: unknown, resolve: (name: string) => FunctionCallRepairSchema | undefined): SplitResult | "invalid" | undefined {
  if (!isKimiSplitRecord(value) || !Array.isArray(value.output)) return undefined;
  const output = value.output;
  for (let index = 0; index < output.length; index++) {
    const root = output[index];
    if (!isKimiSplitTarget(root) || typeof root.arguments !== "string") continue;
    try { JSON.parse(root.arguments); continue; } catch { /* inspect the incomplete call */ }
    const schema = resolve(root.name as string);
    if (!schema) continue;
    if (schema.name !== root.name || schema.namespace !== root.namespace) return "invalid";
    if (!completedSplitRecord(value) || !completedSplitRecord(root) || root.arguments.trim() !== "{" || typeof root.id !== "string" || !root.id) return "invalid";
    const fragments = new Map<number, Fragment>();
    const ids = new Set([root.id]);
    let argumentsText = root.arguments;
    for (let cursor = index + 1; cursor < output.length; cursor++) {
      const item = output[cursor];
      if (emptyAssistant(item)) continue;
      if (!anonymousSplitCall(item) || ids.has(item.id as string) || fragments.size >= KIMI_SPLIT_MAX_ITEMS) break;
      if (!completedSplitRecord(item)) return "invalid";
      ids.add(item.id as string);
      fragments.set(cursor, { id: item.id as string, argumentsText: item.arguments as string });
      argumentsText += item.arguments as string;
      if (Buffer.byteLength(argumentsText, "utf8") > TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) return "invalid";
      try { JSON.parse(argumentsText); break; } catch { /* wait for the closing fragment */ }
    }
    if (fragments.size === 0 || !validArguments(argumentsText, schema)) return "invalid";
    for (const id of ids) {
      if (output.filter(item => isKimiSplitRecord(item) && item.id === id).length !== 1) return "invalid";
    }
    if (output.some((item, cursor) => cursor !== index && isKimiSplitRecord(item) && item.call_id === root.call_id)) return "invalid";
    if (output.some((item, cursor) => cursor !== index && !fragments.has(cursor)
      && (anonymousSplitCall(item) || (isKimiSplitTarget(item) && typeof item.arguments === "string" && (() => {
        try { JSON.parse(item.arguments); return false; } catch { return true; }
      })())))) return "invalid";
    const references = new Set(output.flatMap(item => isKimiSplitRecord(item) && item.type === "item_reference" && typeof item.id === "string" ? [item.id] : []));
    const artifacts = new Map<number, string>();
    const lastFragment = Math.max(...fragments.keys());
    let end = lastFragment + 1;
    while (end < output.length && emptyAssistant(output[end])) end++;
    for (let cursor = index + 1; cursor < end; cursor++) {
      const item = output[cursor];
      if (bareEmptyAssistant(item, references) && isKimiSplitRecord(item) && typeof item.id === "string" && item.id.length > 0
        && output.filter(other => isKimiSplitRecord(other) && other.id === item.id).length === 1) artifacts.set(cursor, item.id);
    }
    const repaired = output.flatMap((item, cursor) => cursor === index ? [{ ...root, arguments: argumentsText }]
      : fragments.has(cursor) || artifacts.has(cursor) ? [] : [item]);
    return { value: { ...value, output: repaired }, original: output, fragments, artifacts, argumentsText, rootIndex: index, root };
  }
  return undefined;
}

function collectFailedSplitHistorySlots(input: unknown[], schemas: FunctionCallRepairSchemas, referencedIds: ReadonlySet<string>, removed: Set<number>): void {
  for (let index = 0; index < input.length; index++) {
    const root = input[index];
    if (!isKimiSplitTarget(root) || typeof root.arguments !== "string" || root.arguments.trim() !== "{") continue;
    const fallback = root.name === "wait_agent" ? WAIT_HISTORY_SCHEMA : HISTORICAL_SCHEMA;
    const schema = declaredKimiSplitSchema(schemas, root.name as string) ?? fallback;
    const items: unknown[] = [root];
    const group: number[] = [index];
    let cursor = index + 1;
    while (cursor < input.length && (emptyAssistant(input[cursor]) || anonymousSplitCall(input[cursor]))) {
      if (anonymousSplitCall(input[cursor])) { items.push(input[cursor]); group.push(cursor); }
      else if (bareEmptyAssistant(input[cursor], referencedIds)) group.push(cursor);
      cursor++;
      if (cursor - index > KIMI_SPLIT_MAX_ITEMS * 2) break;
    }
    let repaired = splitOutput({ output: items }, () => schema);
    if (repaired === "invalid" && schema !== fallback) repaired = splitOutput({ output: items }, () => fallback);
    if (!repaired || repaired === "invalid" || repaired.fragments.size !== items.length - 1) continue;
    const output = input[cursor];
    if (!isKimiSplitRecord(output) || output.type !== "function_call_output" || output.call_id !== root.call_id
      || typeof output.output !== "string" || !output.output.startsWith("failed to parse function arguments:")) continue;
    group.push(cursor++);
    let count = 0;
    while (count < repaired.fragments.size) {
      const next = input[cursor];
      if (!isKimiSplitRecord(next) || next.type !== "function_call_output" || (next.call_id !== "" && next.call_id !== undefined)
        || next.output !== "unsupported call: ") break;
      group.push(cursor++);
      count++;
    }
    if (count !== repaired.fragments.size) continue;
    if (sameTurnEmptyBefore(input, index, root, referencedIds)) group.push(index - 1);
    for (const slot of group) removed.add(slot);
    index = cursor - 1;
  }
}

function collectPairedEmptyHistorySlots(input: unknown[], schemas: FunctionCallRepairSchemas, referencedIds: ReadonlySet<string>, removed: Set<number>): void {
  for (let index = 0; index < input.length; index++) {
    const root = input[index];
    if (!isKimiSplitTarget(root) || typeof root.arguments !== "string") continue;
    const fallback = root.name === "wait_agent" ? WAIT_HISTORY_SCHEMA : PAIRED_HISTORY_SCHEMA;
    const schema = declaredKimiSplitSchema(schemas, root.name as string) ?? fallback;
    if (!validArguments(root.arguments, schema) && !validArguments(root.arguments, fallback)) continue;
    const calls = input.filter(item => isKimiSplitRecord(item) && (item.type === "function_call" || item.type === "custom_tool_call") && item.call_id === root.call_id);
    const results = input.filter(item => isKimiSplitRecord(item) && (item.type === "function_call_output" || item.type === "custom_tool_call_output") && item.call_id === root.call_id);
    if (calls.length !== 1 || results.length !== 1) continue;
    const group: number[] = [];
    let cursor = index + 1;
    while (cursor < input.length && bareEmptyAssistant(input[cursor], referencedIds)) group.push(cursor++);
    const result = input[cursor];
    if (!isKimiSplitRecord(result) || result.type !== "function_call_output" || result.call_id !== root.call_id) continue;
    if (sameTurnEmptyBefore(input, index, root, referencedIds)) group.push(index - 1);
    if (group.length === 0) continue;
    for (const slot of group) removed.add(slot);
    index = cursor;
  }
}

export function removeFailedKimiSplitHistory(body: unknown, schemas: FunctionCallRepairSchemas): unknown {
  if (!isKimiSplitRecord(body) || !Array.isArray(body.input)) return body;
  const input = body.input;
  const removed = new Set<number>();
  const referencedIds = new Set(input.flatMap(item => isKimiSplitRecord(item) && item.type === "item_reference" && typeof item.id === "string" ? [item.id] : []));
  collectFailedSplitHistorySlots(input, schemas, referencedIds, removed);
  collectPairedEmptyHistorySlots(input, schemas, referencedIds, removed);
  return removed.size ? { ...body, input: input.filter((_item, index) => !removed.has(index)) } : body;
}
