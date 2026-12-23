import { openaiResponsesUrl } from "../adapters/openai-responses-url";
import { isCanonicalOpenAiForwardProvider, normalizedBaseUrl } from "./openai-forward-destination";
import { isOpenAiGptFamilyModel } from "./openai-model-identity";

export { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "./openai-forward-destination";

export interface OpenAiDestinationShape {
  readonly adapter?: string;
  readonly authMode?: string;
  readonly baseUrl?: string;
  readonly responsesPath?: string;
}

export const OPENAI_CODEX_PROVIDER_ID = "openai";
export const LEGACY_OPENAI_MULTI_PROVIDER_ID = "openai-multi";
export const OPENAI_API_PROVIDER_ID = "openai-apikey";
export const LEGACY_CHATGPT_PROVIDER_ID = "chatgpt";

export function normalizedOpenAiBaseUrl(value: string | undefined): string | undefined {
  return typeof value === "string" ? normalizedBaseUrl(value) : undefined;
}

/**
 * Response evidence is separate from Fast capability and request serialization. Preserve the
 * known Codex exception (#2558); other destinations may declare their response contract without
 * a gateway-name or URL heuristic. Absence retains the authoritative legacy default.
 */
export function responseTierAuthorityForProvider<T extends OpenAiDestinationShape & { readonly responseTierAuthoritative?: boolean }>(provider: T): boolean | undefined {
  return isCanonicalOpenAiForwardProvider(provider) ? false : provider.responseTierAuthoritative;
}

const OPENAI_API_ORIGIN = "https://api.openai.com";
const OPENAI_API_BASE_URL = `${OPENAI_API_ORIGIN}/v1`;
const OPENAI_API_RESPONSES_URL = `${OPENAI_API_BASE_URL}/responses`;

/**
 * The Responses endpoint the adapter would actually POST key-auth traffic to, normalized.
 *
 * Mirrors the adapter's own construction (`src/adapters/openai-responses.ts`): a configured
 * `responsesPath` is appended to the base verbatim, and only the default branch runs the
 * `/v1/responses` suffix normalization. Classifying on the base URL alone would call
 * `baseUrl: "https://api.openai.com"` with `responsesPath: "/other"` official even though that
 * request never reaches the official Responses endpoint.
 */
function resolvedResponsesEndpoint(provider: OpenAiDestinationShape): string | undefined {
  if (typeof provider.baseUrl !== "string") return undefined;
  try {
    return provider.responsesPath === undefined
      ? openaiResponsesUrl(provider.baseUrl)
      : `${provider.baseUrl.replace(/\/$/, "")}${provider.responsesPath}`;
  } catch {
    return undefined;
  }
}

export function isOfficialOpenAiResponsesDestination(provider: OpenAiDestinationShape): boolean {
  // Exact normalized URL keeps lookalike/suffix hosts out of this set: `api.openai.com.evil.test`
  // resolves to its own origin, never to the official one.
  return normalizedOpenAiBaseUrl(resolvedResponsesEndpoint(provider)) === OPENAI_API_RESPONSES_URL;
}

export function isOfficialOpenAiResponsesUrl(url: string | undefined): boolean {
  return url === OPENAI_API_RESPONSES_URL;
}

export function isOfficialOpenAiKeyResponsesDestination(provider: OpenAiDestinationShape): boolean {
  return provider.adapter === "openai-responses" && (provider.authMode ?? "key") === "key"
    && isOfficialOpenAiResponsesUrl(resolvedResponsesEndpoint(provider));
}

export function isOfficialOpenAiApiBaseUrl(baseUrl: string | undefined): boolean {
  return normalizedOpenAiBaseUrl(baseUrl) === OPENAI_API_BASE_URL;
}

export function isRawOfficialOpenAiApiBaseUrl(baseUrl: string | undefined): boolean {
  return typeof baseUrl === "string"
    && baseUrl.replace(/\/+$/, "") === OPENAI_API_BASE_URL;
}

export function isOpenAiOrChatGptHost(baseUrl: string | undefined): boolean {
  try {
    const hostname = new URL(baseUrl ?? "").hostname.toLowerCase();
    return hostname === "openai.com"
      || hostname.endsWith(".openai.com")
      || hostname === "chatgpt.com"
      || hostname.endsWith(".chatgpt.com");
  } catch {
    return false;
  }
}

/**
 * Whether this provider can serve `POST /responses/compact`. The canonical ChatGPT
 * backend can, and so can the official OpenAI API — but an arbitrary gateway that
 * merely speaks the Responses wire cannot without an explicit capability opt-in (#422).
 * This is a protocol claim, not OpenAI identity or permission to forward caller credentials.
 */
export function supportsNativeResponsesCompactEndpoint<T extends OpenAiDestinationShape & { readonly supportsNativeCompactEndpoint?: boolean }>(
  providerName: string,
  provider: T,
): boolean {
  if (isCanonicalOpenAiForwardProvider(provider)) return true;
  // Generic OAuth selection/refresh belongs to the routed Responses path, not this direct transport.
  if (provider.adapter === "openai-responses" && provider.supportsNativeCompactEndpoint === true
    && provider.authMode !== "oauth") return true;
  return providerName === OPENAI_API_PROVIDER_ID
    && provider.adapter === "openai-responses"
    && isOfficialOpenAiApiBaseUrl(provider.baseUrl);
}

/** Native v2 is independent of the v1 endpoint and ciphertext replay capabilities. */
export function supportsNativeResponsesCompactionTrigger<T extends OpenAiDestinationShape & { readonly supportsNativeCompactionTrigger?: boolean }>(provider: T): boolean {
  return isCanonicalOpenAiForwardProvider(provider)
    || (provider.adapter === "openai-responses" && provider.supportsNativeCompactionTrigger === true);
}

/**
 * Whether this destination is an OpenAI-operated Responses backend — the canonical ChatGPT Codex
 * surface or the official OpenAI API.
 *
 * Deliberately not keyed on `authMode === "forward"`: a noncanonical forward provider does not
 * receive the caller's credentials (see the forward-header gate in the Responses adapter), so
 * forward auth says nothing about which backend is on the other end.
 */
export function isOpenAiOperatedResponsesDestination<T extends OpenAiDestinationShape>(provider: T): boolean {
  if (isCanonicalOpenAiForwardProvider(provider)) return true;
  return provider.adapter === "openai-responses"
    && isOfficialOpenAiResponsesDestination(provider);
}

/** Opt-in V2 message compilation; independent of forwarding caller credentials. */
export function supportsPlaintextV2AgentMessages<T extends OpenAiDestinationShape>(provider: T): boolean {
  const experimentalPlaintext = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.OPENCODEX_EXPERIMENTAL_API_V2_PLAINTEXT === "1";
  return isCanonicalOpenAiForwardProvider(provider)
    || (experimentalPlaintext
      && (provider.authMode ?? "key") === "key" && isOpenAiOperatedResponsesDestination(provider));
}

/**
 * Whether this destination can decode a native (non-`ocx1:`) compaction blob.
 *
 * Only the backend that minted a blob can decode it. `authMode: "forward"` alone is not a signal:
 * the adapter forwards caller credentials only to the canonical ChatGPT Codex surface, while a
 * noncanonical forward provider receives no caller credentials and may point at any backend.
 *
 * Relay only to an OpenAI-operated destination or a destination whose operator explicitly opts in.
 * Keyed by destination rather than provider id: a blob's issuer is the URL that produced it, not the
 * local config key a replay travels under.
 */
export function destinationDecodesNativeCompactionBlob<T extends OpenAiDestinationShape & { readonly decodesNativeCompactionBlobs?: boolean }>(provider: T): boolean {
  return isOpenAiOperatedResponsesDestination(provider)
    || provider.decodesNativeCompactionBlobs === true;
}

export function isThirdPartyNonGptResponsesRoute<T extends OpenAiDestinationShape>(
  provider: T,
  resolvedModelId: string,
): boolean {
  return provider.adapter === "openai-responses"
    && !isOpenAiOperatedResponsesDestination(provider)
    && !isOpenAiGptFamilyModel(resolvedModelId);
}
