import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN } from "../lib/redact";
import { CREDENTIAL_SUBSTRING_MIN_LENGTH, SecretIndex, credentialComponents, maskSecretSpans } from "../lib/outbound-credential-registry";
import { readBoundedResponseBody, readBoundedResponseBytes, boundedBodyDecodeFailure, BOUNDED_BODY_MAX_BYTES, BOUNDED_BODY_TIMEOUT_MS, type BoundedBodyOptions } from "../lib/bounded-body";
import { TranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { ExplicitBodyStallError, guardResponseBodyInactivity } from "../lib/response-body-inactivity";
import { isLocalUpstream } from "../lib/local-upstream";
import { resolveStallTimeoutMs } from "../stall-timeout";
import type { AdapterRequest } from "../adapters/base";
import type { CodexAuthContext } from "../codex/auth-context";
import { createSseBlockBuffer, sseDataPayload, replaceSseDataPayload, type SseBlockRewrite } from "../server/sse-payload-rewrite";

export type PrivateCredentialSource = "caller" | "pool" | "stored-main" | "configuration";
export type CodexPrivateProtectionCode = "private-sse-read-timeout" | "private-body-timeout" | "private-invalid-json"
  | "private-invalid-utf8" | "private-oversized" | "private-budget" | "private-header-name" | "private-body-unreadable";
const protectionMessages: Record<CodexPrivateProtectionCode, string> = {
  "private-sse-read-timeout": "Private SSE read deadline exceeded (5 seconds).",
  "private-body-timeout": "Private response body read deadline exceeded.",
  "private-invalid-json": "Private response protection could not parse JSON.",
  "private-invalid-utf8": "Private response protection could not decode UTF-8.",
  "private-oversized": "Private response protection exceeded the body size limit.",
  "private-budget": "Private response protection exceeded the translator budget.",
  "private-header-name": "Private response protection rejected a credential in a header name.",
  "private-body-unreadable": "Private response protection could not verify the bounded body.",
};
export class CodexPrivateCredentialProtectionError extends Error {
  constructor(readonly code: CodexPrivateProtectionCode) { super(protectionMessages[code]); }
}
export interface CodexPrivateCredentialGuard {
  mask(text: string): string;
  protectHeaders(headers: Headers): Headers;
  protectJson(text: string, allowInvalidError?: boolean): { changed: boolean; text: string };
  blockRewrite: SseBlockRewrite;
}

function maskPrivateReadError(error: unknown, guard: CodexPrivateCredentialGuard): unknown {
  if (typeof error === "string") return guard.mask(error);
  const message = error instanceof Error ? error.message : String(error);
  const fields = error as { name?: unknown; code?: unknown } | null | undefined;
  const name = typeof fields?.name === "string" ? fields.name : "Error";
  const code = typeof fields?.code === "string" ? fields.code : undefined;
  const safeMessage = guard.mask(message); const safeName = guard.mask(name);
  const safeCode = code === undefined ? undefined : guard.mask(code);
  if (message === safeMessage && name === safeName && code === safeCode) return error;
  const safe = new Error(safeMessage) as Error & { code?: string }; safe.name = safeName;
  if (safeCode !== undefined) safe.code = safeCode;
  return safe;
}

const BRACED_ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BARE_ENV_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const CREDENTIAL_HEADER_SEGMENT = /(?:^|[-_])(?:api[-_]?key|key|secret|passwd|password|credentials?|auth|token)(?:$|[-_])/i;
const PROTOCOL_WORD = /^[A-Za-z._]+$/;

function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(name) || CREDENTIAL_HEADER_SEGMENT.test(name);
}

function resolveConfiguredHeaderValue(rawValue: string): { isEnvRef: boolean; value: string | undefined } {
  const name = BRACED_ENV_REF.exec(rawValue)?.[1] ?? BARE_ENV_REF.exec(rawValue)?.[1];
  if (name === undefined) return { isEnvRef: false, value: rawValue };
  const resolved = Object.hasOwn(process.env, name) ? process.env[name] : undefined;
  return { isEnvRef: true, value: typeof resolved === "string" ? resolved : undefined };
}

function withEscapedSpelling(part: string): string[] {
  const escaped = JSON.stringify(part).slice(1, -1);
  return escaped === part ? [part] : [part, escaped];
}

function credential(name: string, value: string): string {
  return /^(?:authorization|proxy-authorization)$/i.test(name) ? value.replace(/^\S+\s+/, "") : value;
}

export function codexPrivateCredentialSources(auth: CodexAuthContext | undefined, substituteMain: boolean,
  configuredHeaders: Record<string, string> | undefined): ReadonlyMap<string, PrivateCredentialSource> {
  const sources = new Map<string, PrivateCredentialSource>();
  for (const name of Object.keys(configuredHeaders ?? {})) sources.set(name.toLowerCase(), "configuration");
  if (auth?.kind === "pool") sources.set("authorization", "pool");
  else if (auth?.kind === "main-pool" || auth?.kind === "main" && substituteMain) sources.set("authorization", "stored-main");
  return sources;
}

export function codexPrivateProtectionFailure(): Response {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code: "upstream_error_protection_failed",
    message: "Upstream error could not be delivered safely." } }), { status: 502, headers: { "content-type": "application/json" } });
}

export function createCodexPrivateCredentialGuard(input: {
  outboundHeaders: Headers | Readonly<Record<string, string>>; callerHeaders: Headers; sources: ReadonlyMap<string, PrivateCredentialSource>;
  configuredHeaders?: Readonly<Record<string, string>>; translatorBudget: TranslatorBudget;
}): CodexPrivateCredentialGuard | undefined {
  const normalize = (name: string, value: string | null): string | null => value === null ? null : new Headers([[name, value]]).get(name);
  const tryNormalize = (name: string, value: string | null): string | null => {
    try { return normalize(name, value); }
    catch (error) { if (error instanceof TypeError) return null; throw error; }
  };
  const privateHeaders: Record<string, string> = {};
  const wireHeaders = input.outboundHeaders instanceof Headers ? input.outboundHeaders : new Headers(input.outboundHeaders);
  const configuredGroups = new Map<string, Array<[string, string, boolean]>>();
  const envRefKeys = new Set<string>();
  const envRefSecretsByKey = new Map<string, Set<string>>();
  const requestEnvSecrets = new Set<string>();
  for (const [name, rawConfigValue] of Object.entries(input.configuredHeaders ?? {})) {
    const key = name.toLowerCase();
    if (input.sources.get(key) !== "configuration") continue;
    const { isEnvRef, value: resolvedValue } = resolveConfiguredHeaderValue(rawConfigValue);
    if (resolvedValue === undefined) continue;
    const group = configuredGroups.get(key) ?? []; group.push([name, resolvedValue, isEnvRef]); configuredGroups.set(key, group);
    if (isEnvRef) {
      const normalizedVal = tryNormalize(name, resolvedValue);
      const cred = normalizedVal ? credential(name, normalizedVal) : "";
      if (cred) {
        envRefKeys.add(key);
        const set = envRefSecretsByKey.get(key) ?? new Set<string>();
        set.add(cred);
        envRefSecretsByKey.set(key, set);
        requestEnvSecrets.add(cred);
        if (normalizedVal) requestEnvSecrets.add(normalizedVal);
      }
    }
  }
  const held = new Set<string>();
  for (const [name, rawVal] of input.callerHeaders) {
    const value = tryNormalize(name, rawVal);
    if (!value) continue;
    if (isSensitiveHeaderName(name)) held.add(credential(name, value));
    if (requestEnvSecrets.has(value)) held.add(value);
  }
  const matchedGroups = new Set<string>();
  for (const [name, group] of configuredGroups) {
    if (!group.some(([memberName, , isEnvRef]) => isSensitiveHeaderName(memberName) || isEnvRef)) continue;
    const wire = normalize(name, wireHeaders.get(name));
    if (wire === null) continue;
    let configured: string | null;
    try { configured = normalize(name, new Headers(Object.fromEntries(group.map(([k, v]) => [k, v]))).get(name)); }
    catch (error) { if (!(error instanceof TypeError)) throw error; continue; }
    if (wire !== configured) continue;
    matchedGroups.add(name);
    if (wire === normalize(name, input.callerHeaders.get(name))) continue;
    for (const [key, resolvedVal, isEnvRef] of group) {
      if (!isSensitiveHeaderName(key) && !isEnvRef) continue;
      const value = tryNormalize(key, resolvedVal);
      const cred = value ? credential(key, value) : "";
      if (value && cred && !held.has(cred)) privateHeaders[key] = value;
    }
  }
  const outbound = input.outboundHeaders instanceof Headers ? [...input.outboundHeaders] : Object.entries(input.outboundHeaders);
  let embeddedIndex = 0;
  for (const [name, rawValue] of outbound) {
    const lower = name.toLowerCase();
    const source = input.sources.get(lower) ?? input.sources.get(name);
    if (!source || source === "caller" || matchedGroups.has(lower)
      || normalize(name, wireHeaders.get(name)) === normalize(name, input.callerHeaders.get(name))) continue;
    const value = normalize(name, rawValue)!;
    if (!value) continue;
    const wholeProtected = isSensitiveHeaderName(name);
    const wholeCred = wholeProtected ? credential(name, value) : undefined;
    if (wholeProtected && wholeCred && !held.has(wholeCred)) privateHeaders[name] = value;
    if (source === "configuration" && envRefKeys.has(lower)) {
      for (const secret of envRefSecretsByKey.get(lower) ?? []) {
        if (value.includes(secret) && secret !== wholeCred && !held.has(secret)) {
          privateHeaders[`__resolved_env_${embeddedIndex++}`] = secret;
        }
      }
    }
  }
  const encodedParts = [...new Set(Object.entries(privateHeaders).map(([name, value]) => credential(name, value)).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (!encodedParts.length) return undefined;
  const literalSecrets = Object.entries(privateHeaders).flatMap(([name, value]) => {
    const cred = credential(name, value);
    if (!cred) return [];
    const parts = new Set([
      cred,
      ...credentialComponents(value).filter(part => part.length >= CREDENTIAL_SUBSTRING_MIN_LENGTH && !PROTOCOL_WORD.test(part)),
    ]);
    return [...parts].flatMap(withEscapedSpelling);
  });
  const secretIndex = new SecretIndex(literalSecrets);
  const literalMask = (text: string): string => maskSecretSpans(text, REDACTED_SECRET, secretIndex);
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const jsonEscapes: Record<string, string> = { '"': '\\"', "\\": "\\\\", "/": "\\/", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  const encodedSecrets = new RegExp(encodedParts.map(secret => secret.split("").map(letter => {
      const unicode = letter.charCodeAt(0).toString(16).padStart(4, "0").replace(/[a-f]/g, hex => `[${hex}${hex.toUpperCase()}]`);
      return `(?:${escaped(letter)}|\\\\u${unicode}${jsonEscapes[letter] ? `|${escaped(jsonEscapes[letter]!)}` : ""})`;
    }).join("")).join("|"), "g");
  const mask = (text: string): string => literalMask(text).replace(encodedSecrets, "[REDACTED]");
  const protectJson = (text: string, allowInvalidError = false): { changed: boolean; text: string } => {
    let changed = false;
    try {
      JSON.parse(text);
      const safe = text.replace(/"(?:\\.|[^"\\])*"/g, token => {
        const decoded = JSON.parse(token) as string; const masked = literalMask(decoded);
        if (masked === decoded) return token; changed = true; return JSON.stringify(masked);
      });
      return { changed, text: safe };
    }
    catch {
      if (!allowInvalidError) throw new CodexPrivateCredentialProtectionError("private-invalid-json");
      const safe = !text.includes("\\") && mask(text) === text ? text : "";
      return { changed: safe !== text, text: safe };
    }
  };
  const blockRewrite: SseBlockRewrite = block => {
    const payload = sseDataPayload(block);
    let safe = block;
    if (payload && payload !== "[DONE]") {
      const protectedJson = protectJson(payload);
      const record = JSON.parse(payload) as { type?: unknown; response?: { status?: unknown } } | null;
      const failed = record?.type === "error" || record?.type === "response.failed" || record?.type === "response.incomplete"
        || record?.type === "response.done" && record.response?.status !== "completed";
      if (failed && new TextEncoder().encode(block).byteLength > BOUNDED_BODY_MAX_BYTES) throw new CodexPrivateCredentialProtectionError("private-oversized");
      if (protectedJson.changed) safe = replaceSseDataPayload(block, protectedJson.text);
    }
    return [safe.split(/(\r\n|\r|\n)/).map(line => line.startsWith("data:") ? line : mask(line)).join("")];
  };
  return { mask, protectJson, blockRewrite, protectHeaders(headers) {
    const safe = new Headers(headers); for (const [name, value] of safe) {
      if (mask(name) !== name) throw new CodexPrivateCredentialProtectionError("private-header-name");
      const masked = mask(value); if (masked !== value) safe.set(name, masked);
    } return safe;
  } };
}

export function codexPrivateErrorBodyReadDeadlines(options: { privateErrorBodyReadDeadline?: boolean; stallTimeoutMs?: number } = {})
  : Pick<BoundedBodyOptions, "totalTimeoutMs" | "inactivityTimeoutMs" | "firstByteTimeoutMs"> {
  if (options.privateErrorBodyReadDeadline !== false) return {};
  const stallTimeoutMs = options.stallTimeoutMs ?? 300_000;
  const silence = stallTimeoutMs > 0 ? stallTimeoutMs : Infinity;
  return { totalTimeoutMs: Infinity, inactivityTimeoutMs: silence, firstByteTimeoutMs: silence };
}

async function readCodexPrivateRetryErrorBytes(response: Response, signal: AbortSignal | undefined,
  stallTimeoutMs: number): Promise<Uint8Array<ArrayBuffer>> {
  const { inactivityTimeoutMs } = codexPrivateErrorBodyReadDeadlines({ privateErrorBodyReadDeadline: false, stallTimeoutMs });
  const guarded = guardResponseBodyInactivity(response, signal, inactivityTimeoutMs ?? 0);
  try {
    const result = await readBoundedResponseBytes(guarded.response, { signal, maxBytes: BOUNDED_BODY_MAX_BYTES });
    return result.bytes;
  } catch (error) {
    if (guarded.timeoutError && error === guarded.timeoutError) throw new CodexPrivateCredentialProtectionError("private-body-timeout");
    throw error;
  } finally {
    guarded.dispose();
  }
}

export function codexPrivateRetryBodyReader(input: {
  enabled: boolean;
  request: Pick<AdapterRequest, "headers" | "url">;
  callerHeaders: Headers;
  configuredHeaders?: Record<string, string>;
  stallTimeoutSec?: number;
  authCtx: CodexAuthContext | undefined;
  substituteMainCredential: boolean;
  translatorBudget: TranslatorBudget;
}): ((response: Response, signal?: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>) | undefined {
  if (!input.enabled || !createCodexPrivateCredentialGuard({
    outboundHeaders: input.request.headers, callerHeaders: input.callerHeaders,
    sources: codexPrivateCredentialSources(input.authCtx, input.substituteMainCredential, input.configuredHeaders),
    configuredHeaders: input.configuredHeaders, translatorBudget: input.translatorBudget,
  })) return undefined;
  const stallTimeoutMs = resolveStallTimeoutMs(input.stallTimeoutSec, { localUpstream: isLocalUpstream(input.request.url) });
  return (response, signal) => readCodexPrivateRetryErrorBytes(response, signal, stallTimeoutMs);
}

export async function readCodexPrivateErrorText(response: Response, guard: CodexPrivateCredentialGuard, signal?: AbortSignal,
  options: { privateErrorBodyReadDeadline?: boolean; stallTimeoutMs?: number } = {}): Promise<string> {
  try {
    const bounded = await readBoundedResponseBody(response, { signal, fatalUtf8: true, ...codexPrivateErrorBodyReadDeadlines(options) });
    if (bounded.oversized) return "";
    if (bounded.timedOut) throw new CodexPrivateCredentialProtectionError("private-body-timeout");
    if (!bounded.displaySafe || bounded.truncated) throw new CodexPrivateCredentialProtectionError("private-body-unreadable");
    return response.headers.get("content-type")?.toLowerCase().includes("json")
      ? guard.protectJson(bounded.text, true).text : guard.mask(bounded.text);
  } catch (error) {
    if (signal?.aborted) throw error;
    const decodeFailure = boundedBodyDecodeFailure(error);
    if (decodeFailure === "invalid_utf8") return "";
    if (decodeFailure === "timeout") throw new CodexPrivateCredentialProtectionError("private-body-timeout");
    throw maskPrivateReadError(error, guard);
  }
}

export async function protectCodexPrivateSse(body: ReadableStream<Uint8Array>, guard: CodexPrivateCredentialGuard,
  budget: TranslatorBudget, options: { privateSseReadDeadline?: boolean; stallTimeoutMs?: number; signal?: AbortSignal; upstreamInactivityGuarded?: boolean;
    onProtectionFailure?: (error: CodexPrivateCredentialProtectionError) => void } = {}): Promise<ReadableStream<Uint8Array>> {
  const inactivity = options.privateSseReadDeadline === false && !options.upstreamInactivityGuarded
    ? guardResponseBodyInactivity(new Response(body), options.signal, options.stallTimeoutMs ?? 0) : undefined;
  const reader = (inactivity?.response.body ?? body).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); const encoder = new TextEncoder();
  const buffer = createSseBlockBuffer(budget);
  const raw: Array<{ bytes: Uint8Array; end: number; release(): void }> = [];
  let received = 0; let verified = 0; let released = 0; let changed = false; let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const privateDeadlineEnabled = options.privateSseReadDeadline !== false;
  let deadline: number | undefined = privateDeadlineEnabled ? performance.now() + BOUNDED_BODY_TIMEOUT_MS : undefined;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; deadline = undefined; };
  const dispose = () => { clearTimer(); options.signal?.removeEventListener("abort", onAbort);
    buffer.clear(); for (const chunk of raw) chunk.release(); raw.length = 0; };
  const releaseReader = () => { try { reader.releaseLock(); } catch { /* pending read */ } };
  const fail = (error: unknown) => {
    if (stopped) return; stopped = true; dispose();
    if (error instanceof CodexPrivateCredentialProtectionError) options.onProtectionFailure?.(error);
    controller.error(error);
    void reader.cancel(error).catch(() => {}); releaseReader();
  };
  const privateTimeout = () => fail(new CodexPrivateCredentialProtectionError("private-sse-read-timeout"));
  const onAbort = () => fail(options.signal!.reason);
  const decode = (bytes?: Uint8Array, stream = false) => {
    try { return decoder.decode(bytes, { stream }); }
    catch { throw new CodexPrivateCredentialProtectionError("private-invalid-utf8"); }
  };
  const emitRaw = (end: number) => {
    while (raw.length && raw[0]!.end <= end) { const chunk = raw.shift()!; controller.enqueue(chunk.bytes); released = chunk.end; chunk.release(); }
  };
  const emitHeldPrefix = (end: number) => {
    let start = released;
    for (const chunk of raw) {
      if (start >= end) break;
      const length = Math.min(chunk.end, end) - start;
      if (length > 0) controller.enqueue(chunk.bytes.subarray(0, length));
      start = chunk.end;
    }
    for (const chunk of raw) chunk.release(); raw.length = 0;
  };
  const processBlock = (block: string, delimiter: string) => {
    const output = guard.blockRewrite(block)[0]!;
    if (!changed && output !== block) { emitHeldPrefix(verified); changed = true; }
    verified += encoder.encode(block + delimiter).byteLength;
    if (changed) { controller.enqueue(encoder.encode(output + delimiter)); released = verified; }
    else emitRaw(verified);
  };
  const protectedBody = new ReadableStream<Uint8Array>({
    start(value) { controller = value; if (privateDeadlineEnabled) timer = setTimeout(privateTimeout, BOUNDED_BODY_TIMEOUT_MS);
      if (!inactivity) { options.signal?.addEventListener("abort", onAbort, { once: true }); if (options.signal?.aborted) onAbort(); } },
    async pull() {
      try {
        for (;;) {
          if (stopped) return;
          if (deadline !== undefined && performance.now() >= deadline) { privateTimeout(); return; }
          const next = await reader.read(); if (stopped) return;
          if (next.done) {
            buffer.append(decode());
            const tail = buffer.tail(); if (tail) processBlock(tail, ""); else emitRaw(received);
            stopped = true; dispose(); controller.close(); reader.releaseLock(); return;
          }
          if (next.value.byteLength === 0) continue;
          received += next.value.byteLength;
          if (!changed) {
            const reservation = budget.reserveTransient(next.value.byteLength, { kind: "retained_collectors" }); reservation.commitRetained();
            raw.push({ bytes: next.value, end: received, release: () => budget.releaseRetained(next.value.byteLength, { kind: "retained_collectors" }) });
          }
          buffer.append(decode(next.value, true));
          const previousRelease = released;
          let block: { block: string; delimiter: string } | null;
          while ((block = buffer.next())) processBlock(block.block, block.delimiter);
          buffer.compact();
          if (released > 0 && received === verified && buffer.isEmpty()) clearTimer();
          else if (privateDeadlineEnabled && timer === undefined) { deadline = performance.now() + BOUNDED_BODY_TIMEOUT_MS; timer = setTimeout(privateTimeout, BOUNDED_BODY_TIMEOUT_MS); }
          if (released > previousRelease) return;
        }
      } catch (error) {
        fail(error instanceof TranslatorBudgetExceededError ? new CodexPrivateCredentialProtectionError("private-budget") : maskPrivateReadError(error, guard));
      }
    },
    cancel(reason) { if (stopped) return; stopped = true; dispose(); void reader.cancel(reason).catch(() => {}); releaseReader(); },
  }, { highWaterMark: 0 });
  const primed = protectedBody.getReader();
  let first: Awaited<ReturnType<typeof primed.read>>;
  try { first = await primed.read(); }
  catch (error) { void primed.cancel(error).catch(() => {}); primed.releaseLock(); throw error; }
  if (first.done) primed.releaseLock();
  return new ReadableStream<Uint8Array>({
    start(output) { if (first.done) output.close(); else output.enqueue(first.value); },
    async pull(output) { try { const next = await primed.read(); if (next.done) { output.close(); primed.releaseLock(); } else output.enqueue(next.value); }
      catch (error) { output.error(error); primed.releaseLock(); } },
    cancel(reason) { void primed.cancel(reason).catch(() => {}); try { primed.releaseLock(); } catch { /* pending read */ } },
  }, { highWaterMark: 0 });
}

// 封装直通响应路径的私有凭据保护与失败处理。
export function createCodexPassthroughPrivateDelivery(input: {
  enabled: boolean;
  outboundHeaders?: Headers | Readonly<Record<string, string>>;
  callerHeaders: Headers;
  authCtx: CodexAuthContext | undefined;
  substituteMainCredential?: boolean;
  configuredHeaders?: Record<string, string>;
  translatorBudget: TranslatorBudget;
  privateErrorBodyReadDeadline?: boolean;
  privateSseReadDeadline?: boolean;
  stallTimeoutMs: number;
  upstream: AbortController;
  clientSignal: AbortSignal;
  logCtx: {
    errorCode?: string;
    causeHint?: string;
    terminalSource?: string;
    terminalHttpStatus?: number;
    upstreamError?: string;
  };
  onNativePassthroughTerminal?: (status: "failed") => void;
  onAbortCleanup: () => void;
  markNonReplayable: (response: Response) => void;
}) {
  const guard = input.enabled && input.outboundHeaders ? createCodexPrivateCredentialGuard({
    outboundHeaders: input.outboundHeaders,
    callerHeaders: input.callerHeaders,
    sources: codexPrivateCredentialSources(input.authCtx, input.substituteMainCredential === true, input.configuredHeaders),
    configuredHeaders: input.configuredHeaders,
    translatorBudget: input.translatorBudget,
  }) : undefined;
  const errorReadOptions = {
    privateErrorBodyReadDeadline: input.privateErrorBodyReadDeadline,
    stallTimeoutMs: input.stallTimeoutMs,
  };
  let failureNoted = false;
  const noteFailure = (error: CodexPrivateCredentialProtectionError): void => {
    if (failureNoted) return;
    failureNoted = true;
    input.logCtx.errorCode = error.code;
    input.logCtx.causeHint = "local-refusal";
    input.logCtx.terminalSource = "synthetic";
    input.logCtx.terminalHttpStatus = 502;
    input.logCtx.upstreamError = error.message;
    input.onNativePassthroughTerminal?.("failed");
  };
  const failure = (error: CodexPrivateCredentialProtectionError): Response => {
    noteFailure(error);
    input.upstream.abort(error);
    input.onAbortCleanup();
    const response = codexPrivateProtectionFailure();
    input.markNonReplayable(response);
    return response;
  };
  const protectSse = async (body: ReadableStream<Uint8Array>, upstreamInactivityGuarded = false) =>
    guard ? protectCodexPrivateSse(body, guard, input.translatorBudget, {
      privateSseReadDeadline: input.privateSseReadDeadline,
      stallTimeoutMs: input.stallTimeoutMs,
      upstreamInactivityGuarded,
      signal: AbortSignal.any([input.upstream.signal, input.clientSignal]),
      onProtectionFailure: noteFailure,
    }) : body;
  const protectNativeSse = async (
    body: ReadableStream<Uint8Array>,
    options: { canonicalBufferedJson: boolean; upstreamInactivityGuarded: boolean },
  ): Promise<{ body: ReadableStream<Uint8Array> } | { failed: Response }> => {
    if (!guard) return { body };
    try {
      return { body: await protectSse(body, !options.canonicalBufferedJson && options.upstreamInactivityGuarded) };
    } catch (error) {
      if (error instanceof CodexPrivateCredentialProtectionError) return { failed: failure(error) };
      if (!(error instanceof ExplicitBodyStallError) || options.canonicalBufferedJson) throw error;
      return { body: new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } }) };
    }
  };
  const comboArgs = (contentType: string | null, headers: Headers) => guard ? {
    protect: (text: string, safe: boolean) => {
      if (!safe) throw new CodexPrivateCredentialProtectionError("private-body-unreadable");
      return contentType?.includes("json") ? guard.protectJson(text, true).text : guard.mask(text);
    },
    headers,
    deadlines: codexPrivateErrorBodyReadDeadlines(errorReadOptions),
  } : undefined;
  const readErrorBody = (response: Response, fallback: () => BodyInit | null): Promise<BodyInit | null> =>
    guard ? readCodexPrivateErrorText(response, guard, input.upstream.signal, errorReadOptions) : Promise.resolve(fallback());
  const readErrorText = (response: Response, fallback: () => Promise<string>): Promise<string> =>
    guard ? readCodexPrivateErrorText(response, guard, input.upstream.signal, errorReadOptions) : fallback();
  const resolveBody = (bodyOrGetter?: ReadableStream<Uint8Array> | null | (() => ReadableStream<Uint8Array> | null)) =>
    typeof bodyOrGetter === "function" ? bodyOrGetter() : bodyOrGetter;
  const protectHeadersResult = (
    headers: Headers,
    bodyOrGetter?: ReadableStream<Uint8Array> | null | (() => ReadableStream<Uint8Array> | null),
  ): { ok: true; headers: Headers } | { ok: false; failed: Response } => {
    if (!guard) return { ok: true, headers };
    try { return { ok: true, headers: guard.protectHeaders(headers) }; }
    catch (error) {
      if (error instanceof CodexPrivateCredentialProtectionError) {
        void resolveBody(bodyOrGetter)?.cancel(error).catch(() => {});
        return { ok: false, failed: failure(error) };
      }
      throw error;
    }
  };
  const protectJsonResult = (text: string): { ok: true; text: string } | { ok: false; failed: Response } => {
    if (!guard) return { ok: true, text };
    try { return { ok: true, text: guard.protectJson(text).text }; }
    catch (error) {
      if (error instanceof CodexPrivateCredentialProtectionError) return { ok: false, failed: failure(error) };
      throw error;
    }
  };
  const runProtected = async <T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; failed: Response }> => {
    try { return { ok: true, value: await fn() }; }
    catch (error) {
      if (error instanceof CodexPrivateCredentialProtectionError) return { ok: false, failed: failure(error) };
      throw error;
    }
  };
  const failUnclassifiedBody = (
    bodyOrGetter: ReadableStream<Uint8Array> | null | (() => ReadableStream<Uint8Array> | null),
  ): Response | undefined => {
    if (!guard) return undefined;
    const body = resolveBody(bodyOrGetter);
    if (!body) return undefined;
    const error = new CodexPrivateCredentialProtectionError("private-body-unreadable");
    void body.cancel(error).catch(() => {});
    return failure(error);
  };
  const buildProtectedResponse = async (
    response: Response,
    headers: Headers,
    fallback: () => BodyInit | null,
  ): Promise<Response> => {
    try {
      return new Response(await readErrorBody(response, fallback), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (error) {
      if (error instanceof CodexPrivateCredentialProtectionError) return failure(error);
      throw error;
    }
  };
  return {
    guard,
    errorReadOptions,
    failure,
    protectSse,
    protectNativeSse,
    comboArgs,
    readErrorBody,
    readErrorText,
    protectHeadersResult,
    protectJsonResult,
    runProtected,
    failUnclassifiedBody,
    buildProtectedResponse,
  };
}
