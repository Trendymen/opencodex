import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN } from "../lib/redact";
import { CREDENTIAL_SUBSTRING_MIN_LENGTH, SecretIndex, credentialComponents, maskSecretSpans } from "../lib/outbound-credential-registry";
import { BOUNDED_BODY_MAX_BYTES } from "../lib/bounded-body";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { CodexAuthContext } from "../codex/auth-context";
import { sseDataPayload, replaceSseDataPayload, type SseBlockRewrite } from "../server/sse-payload-rewrite";

type PrivateCredentialSource = "caller" | "pool" | "stored-main" | "configuration";
export type CodexPrivateProtectionCode = "private-sse-read-timeout" | "private-body-timeout" | "private-invalid-json"
  | "private-invalid-utf8" | "private-oversized" | "private-budget" | "private-header-name" | "private-body-unreadable";

export interface CodexPrivateCredentialGuard {
  mask(text: string): string;
  protectHeaders(headers: Headers): Headers;
  protectJson(text: string, allowInvalidError?: boolean): { changed: boolean; text: string };
  blockRewrite: SseBlockRewrite;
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

function normalizeHeader(name: string, value: string | null): string | null {
  return value === null ? null : new Headers([[name, value]]).get(name);
}

function tryNormalizeHeader(name: string, value: string | null): string | null {
  try { return normalizeHeader(name, value); }
  catch (error) { if (error instanceof TypeError) return null; throw error; }
}

export function codexPrivateCredentialSources(
  auth: CodexAuthContext | undefined,
  substituteMain: boolean,
  configuredHeaders: Record<string, string> | undefined,
): ReadonlyMap<string, "caller" | "pool" | "stored-main" | "configuration"> {
  const sources = new Map<string, PrivateCredentialSource>();
  for (const name of Object.keys(configuredHeaders ?? {})) sources.set(name.toLowerCase(), "configuration");
  if (auth?.kind === "pool") sources.set("authorization", "pool");
  else if (auth?.kind === "main-pool" || auth?.kind === "main" && substituteMain) sources.set("authorization", "stored-main");
  return sources;
}

function collectConfiguredHeaderSecrets(
  configuredHeaders: Readonly<Record<string, string>> | undefined,
  sources: ReadonlyMap<string, PrivateCredentialSource>,
) {
  const configuredGroups = new Map<string, Array<[string, string, boolean]>>();
  const envRefKeys = new Set<string>();
  const envRefSecretsByKey = new Map<string, Set<string>>();
  const requestEnvSecrets = new Set<string>();
  for (const [name, rawConfigValue] of Object.entries(configuredHeaders ?? {})) {
    const key = name.toLowerCase();
    if (sources.get(key) !== "configuration") continue;
    const { isEnvRef, value: resolvedValue } = resolveConfiguredHeaderValue(rawConfigValue);
    if (resolvedValue === undefined) continue;
    const group = configuredGroups.get(key) ?? [];
    group.push([name, resolvedValue, isEnvRef]);
    configuredGroups.set(key, group);
    if (!isEnvRef) continue;
    const normalizedVal = tryNormalizeHeader(name, resolvedValue);
    const cred = normalizedVal ? credential(name, normalizedVal) : "";
    if (!cred) continue;
    envRefKeys.add(key);
    const set = envRefSecretsByKey.get(key) ?? new Set<string>();
    set.add(cred);
    envRefSecretsByKey.set(key, set);
    requestEnvSecrets.add(cred);
    if (normalizedVal) requestEnvSecrets.add(normalizedVal);
  }
  return { configuredGroups, envRefKeys, envRefSecretsByKey, requestEnvSecrets };
}

function collectPrivateHeaders(input: {
  outboundHeaders: Headers | Readonly<Record<string, string>>;
  callerHeaders: Headers;
  sources: ReadonlyMap<string, PrivateCredentialSource>;
  configuredHeaders?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const privateHeaders: Record<string, string> = {};
  const wireHeaders = input.outboundHeaders instanceof Headers ? input.outboundHeaders : new Headers(input.outboundHeaders);
  const { configuredGroups, envRefKeys, envRefSecretsByKey, requestEnvSecrets } = collectConfiguredHeaderSecrets(
    input.configuredHeaders,
    input.sources,
  );
  const held = new Set<string>();
  for (const [name, rawVal] of input.callerHeaders) {
    const value = tryNormalizeHeader(name, rawVal);
    if (!value) continue;
    if (isSensitiveHeaderName(name)) held.add(credential(name, value));
    if (requestEnvSecrets.has(value)) held.add(value);
  }
  const matchedGroups = new Set<string>();
  for (const [name, group] of configuredGroups) {
    if (!group.some(([memberName, , isEnvRef]) => isSensitiveHeaderName(memberName) || isEnvRef)) continue;
    const wire = normalizeHeader(name, wireHeaders.get(name));
    if (wire === null) continue;
    let configured: string | null;
    try { configured = normalizeHeader(name, new Headers(Object.fromEntries(group.map(([k, v]) => [k, v]))).get(name)); }
    catch (error) { if (!(error instanceof TypeError)) throw error; continue; }
    if (wire !== configured) continue;
    matchedGroups.add(name);
    if (wire === normalizeHeader(name, input.callerHeaders.get(name))) continue;
    for (const [key, resolvedVal, isEnvRef] of group) {
      if (!isSensitiveHeaderName(key) && !isEnvRef) continue;
      const value = tryNormalizeHeader(key, resolvedVal);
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
      || normalizeHeader(name, wireHeaders.get(name)) === normalizeHeader(name, input.callerHeaders.get(name))) continue;
    const value = normalizeHeader(name, rawValue)!;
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
  return privateHeaders;
}

export function createCodexPrivateCredentialGuard(
  input: {
    outboundHeaders: Headers | Readonly<Record<string, string>>;
    callerHeaders: Headers;
    sources: ReadonlyMap<string, "caller" | "pool" | "stored-main" | "configuration">;
    configuredHeaders?: Readonly<Record<string, string>>;
    translatorBudget: TranslatorBudget;
  },
  createProtectionError: (code: CodexPrivateProtectionCode) => Error,
): CodexPrivateCredentialGuard | undefined {
  const privateHeaders = collectPrivateHeaders(input);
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
    } catch {
      if (!allowInvalidError) throw createProtectionError("private-invalid-json");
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
      if (failed && new TextEncoder().encode(block).byteLength > BOUNDED_BODY_MAX_BYTES) throw createProtectionError("private-oversized");
      if (protectedJson.changed) safe = replaceSseDataPayload(block, protectedJson.text);
    }
    return [safe.split(/(\r\n|\r|\n)/).map(line => line.startsWith("data:") ? line : mask(line)).join("")];
  };
  return {
    mask,
    protectJson,
    blockRewrite,
    protectHeaders(headers) {
      const safe = new Headers(headers);
      for (const [name, value] of safe) {
        if (mask(name) !== name) throw createProtectionError("private-header-name");
        const masked = mask(value);
        if (masked !== value) safe.set(name, masked);
      }
      return safe;
    },
  };
}
