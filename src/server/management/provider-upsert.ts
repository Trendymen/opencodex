import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import {
  isValidProviderName,
  modelDisplayNamesConfigError,
  normalizeAutoReviewModelOverrides,
  saveConfigPreservingClaudeCode,
  validateConfigCandidate,
  withConfigMutationLockSync,
} from "../../config";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { carryModelCapabilityProbes, mergeModelCapabilities, providerEmptyToolOutputConfigError } from "../../config/provider-validation";
import {
  carryProviderForkPostFields,
  normalizeProviderForkPostFields,
  sampleProviderForkPostFields,
} from "../../fork/provider-management-fields";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { enrichProviderFromCatalog } from "../../oauth/key-providers";
import { providerConfigSeed } from "../../providers/derive";
import { cleanupRemovedGcpCredentials, snapshotProviderGcpCredentialMarkers } from "../../providers/gcp-credential-cleanup";
import { initializeProviderModelSelection } from "../../providers/initial-model-selection";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearPassiveKeyLimits } from "../../providers/passive-key-observation";
import { getProviderRegistryEntry } from "../../providers/registry";
import { carryUserReasoningLadders } from "../../providers/user-reasoning-ladders";
import { ZAI_PROVIDER_ID } from "../../providers/zai-responses-migration";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { jsonResponse, providerManagementConfigError } from "../auth-cors";
import { readManagementJsonObject, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import { providerCatalogCapabilityConfigError } from "./provider-capability-config";
import { providerGcpCredentialInputResponse } from "./provider-gcp-credential-routes";
import { anthropicInstancePublicationError, preserveAnthropicInstanceMarker } from "./provider-instance-ownership";
import { preserveOmittedLiveProviderFields } from "./provider-omitted-fields";
import {
  carryProviderCompatFields,
  providerCompatFieldConfigError,
  providerOverwriteKeepsDestination,
  sampleProviderOverwrite,
} from "./provider-overwrite-carry";
import { commitProviderPatch } from "./provider-patch-transaction";
import { applyProviderPinFields } from "./provider-pin-fields";
import { providerAliasOverlayOwnershipError, providerTransportValidationCandidate, restorePersistedAliasOverlays } from "./provider-routes-support";
import { isPlainRecord, stripRegistryOnlyStaticHeaders } from "./request-input";

function validateProviderInput(config: OcxConfig, name: string, rawProvider: Record<string, unknown>, isReplay = false) {
  const credentialResponse = providerGcpCredentialInputResponse(rawProvider);
  if (credentialResponse) return credentialResponse;
  // Reject canonical-row clears before normalization hides their ownership.
  if (name === "openai" && (Object.hasOwn(rawProvider, "autoReviewModel") || Object.hasOwn(rawProvider, "autoReviewModelOverrides"))) {
    return jsonResponse({ error: "provider openai must not include autoReviewModel or autoReviewModelOverrides" }, 400);
  }
  const existing = config.providers[name];
  const aliasOwnershipError = providerAliasOverlayOwnershipError(rawProvider, existing);
  if (aliasOwnershipError) return jsonResponse({ error: aliasOwnershipError }, isReplay ? 409 : 400);
  const transportCandidate = providerTransportValidationCandidate(rawProvider);
  const transport = transportCandidate as unknown as OcxProviderConfig;
  preserveAnthropicInstanceMarker(name, transport, existing);
  const markerCollision = anthropicInstancePublicationError(name, transport, existing);
  if (markerCollision) return jsonResponse({ error: markerCollision }, 409);
  const pinError = applyProviderPinFields(transport, rawProvider, existing);
  if (pinError) return jsonResponse({ error: pinError }, 400);
  const providerError = providerManagementConfigError(name, transportCandidate)
    ?? providerEmptyToolOutputConfigError(name, transportCandidate)
    ?? providerCompatFieldConfigError(rawProvider);
  if (providerError) return jsonResponse({ error: providerError }, 400);
  if (rawProvider.upstreamWebsocket !== undefined && typeof rawProvider.upstreamWebsocket !== "boolean") {
    return jsonResponse({ error: "upstreamWebsocket must be a boolean" }, 400);
  }
  if (rawProvider.upstreamWebsocketCooldown !== undefined && typeof rawProvider.upstreamWebsocketCooldown !== "boolean") {
    return jsonResponse({ error: "upstreamWebsocketCooldown must be a boolean" }, 400);
  }
  const catalogCapabilityError = providerCatalogCapabilityConfigError(name, transportCandidate);
  if (catalogCapabilityError) return jsonResponse({ error: catalogCapabilityError }, 400);
  const prov = stripCodexRuntimeProviderFields(transport);
  if (prov && prov.upstreamHttpVersion === null) delete prov.upstreamHttpVersion;
  normalizeProviderForkPostFields(prov);
  if (!name || !prov?.adapter || !prov?.baseUrl) {
    return jsonResponse({ error: "name, provider.adapter and provider.baseUrl are required" }, 400);
  }
  const displayNamesError = modelDisplayNamesConfigError(prov.modelDisplayNames);
  if (displayNamesError) return jsonResponse({ error: displayNamesError }, 400);
  if (!isValidProviderName(name)) {
    return jsonResponse({ error: "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key" }, 400);
  }
  const namespaceCollision = codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, name);
  if (namespaceCollision) {
    return jsonResponse({ error: namespaceCollision }, 409);
  }
  return { existing, prov };
}

function carryAutoReview(
  prov: OcxProviderConfig,
  rawProvider: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
) {
  const submittedAutoReviewModel = Object.hasOwn(rawProvider, "autoReviewModel");
  const submittedAutoReviewOverrides = Object.hasOwn(rawProvider, "autoReviewModelOverrides");
  const existingAutoReviewModel = live?.autoReviewModel;
  if (!submittedAutoReviewModel && existingAutoReviewModel && !prov.autoReviewModel) prov.autoReviewModel = existingAutoReviewModel;
  const existingAutoReviewOverrides = live?.autoReviewModelOverrides;
  if (!submittedAutoReviewOverrides && existingAutoReviewOverrides && !prov.autoReviewModelOverrides) {
    prov.autoReviewModelOverrides = { ...existingAutoReviewOverrides };
  }
  if (prov.autoReviewModel !== undefined) {
    if (typeof prov.autoReviewModel === "string" && prov.autoReviewModel.trim()) {
      prov.autoReviewModel = prov.autoReviewModel.trim();
    } else {
      delete prov.autoReviewModel;
    }
  }
  if (prov.autoReviewModelOverrides !== undefined) {
    const normalizedOverrides = normalizeAutoReviewModelOverrides(prov.autoReviewModelOverrides);
    if (normalizedOverrides) prov.autoReviewModelOverrides = normalizedOverrides;
    else delete prov.autoReviewModelOverrides;
  }
}

function carryProviderSettings(
  prov: OcxProviderConfig,
  rawProvider: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
  overwriteSample: ReturnType<typeof sampleProviderOverwrite>,
) {
  // Overwriting an existing provider must not drop its multi-key pool: carry it over, then
  // let the (possibly new) apiKey join the pool as the active entry. Only while the provider
  // keeps its destination: those keys were issued for the previous upstream.
  const existingPool = live?.apiKeyPool;
  if (existingPool && !prov.apiKeyPool
    && providerOverwriteKeepsDestination(prov, live, overwriteSample)) prov.apiKeyPool = existingPool;
  const existingCosts = live?.modelCosts;
  if (existingCosts && !prov.modelCosts) prov.modelCosts = existingCosts;
  const existingPriceRefs = live?.modelPriceReferences;
  if (existingPriceRefs && !prov.modelPriceReferences) prov.modelPriceReferences = existingPriceRefs;
  if (prov.priceMultiplier === undefined && live?.priceMultiplier !== undefined) prov.priceMultiplier = live.priceMultiplier;
  carryAutoReview(prov, rawProvider, live);
  // Losing the form's omitted opt-out would enable rotation onto another subscription.
  const existingFailover = live?.oauthAccountFailover;
  if (existingFailover && !prov.oauthAccountFailover) prov.oauthAccountFailover = existingFailover;

  if (!Object.hasOwn(rawProvider, "cacheAffinity") && live?.cacheAffinity !== undefined) {
    prov.cacheAffinity = live.cacheAffinity;
  }
}

function carryEditorFields(
  prov: OcxProviderConfig,
  submitted: ReadonlySet<string>,
  existing: OcxProviderConfig | undefined,
  live: OcxProviderConfig | undefined,
  overwriteSample: ReturnType<typeof sampleProviderOverwrite>,
) {
  if (!submitted.has("modelDisplayNames") && existing?.modelDisplayNames) {
    prov.modelDisplayNames = { ...existing.modelDisplayNames };
  }
  if (!submitted.has("requestPacing") && existing?.requestPacing) {
    prov.requestPacing = structuredClone(existing.requestPacing);
  }
  if (!submitted.has("contextWindow") && existing?.contextWindow !== undefined) {
    prov.contextWindow = existing.contextWindow;
  }
  if (!submitted.has("annotateEmptyToolOutputs") && existing?.annotateEmptyToolOutputs !== undefined) {
    prov.annotateEmptyToolOutputs = existing.annotateEmptyToolOutputs;
  }
  if (!submitted.has("upstreamWebsocket") && existing?.upstreamWebsocket !== undefined) {
    prov.upstreamWebsocket = existing.upstreamWebsocket;
  }
  const liveFastEnabled = live?.fastEnabled;
  if (!submitted.has("fastEnabled") && liveFastEnabled !== undefined) prov.fastEnabled = liveFastEnabled;
  carryProviderCompatFields(prov, live, overwriteSample);
  if (existing?.modelContextWindows) {
    prov.modelContextWindows = submitted.has("modelContextWindows")
      ? { ...existing.modelContextWindows, ...(prov.modelContextWindows ?? {}) }
      : { ...existing.modelContextWindows };
  }
  if (existing?.modelAutoCompactTokenLimits) {
    prov.modelAutoCompactTokenLimits = submitted.has("modelAutoCompactTokenLimits")
      ? { ...existing.modelAutoCompactTokenLimits, ...(prov.modelAutoCompactTokenLimits ?? {}) }
      : { ...existing.modelAutoCompactTokenLimits };
  }
}

function restoreProviderMetadata(
  name: string,
  prov: OcxProviderConfig,
  rawProvider: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
  overwriteSample: ReturnType<typeof sampleProviderOverwrite>,
) {
  const lateMarkerCollision = anthropicInstancePublicationError(name, prov, live);
  if (lateMarkerCollision) return jsonResponse({ error: lateMarkerCollision }, 409);
  preserveAnthropicInstanceMarker(name, prov, live);
  restorePersistedAliasOverlays(prov, live);
  const capabilities = Object.hasOwn(rawProvider, "modelCapabilities")
    ? mergeModelCapabilities(undefined, prov.modelCapabilities)
    : mergeModelCapabilities(live?.modelCapabilities, undefined);
  if (capabilities === undefined) delete prov.modelCapabilities;
  else prov.modelCapabilities = capabilities;
  carryModelCapabilityProbes(prov, rawProvider, live, providerOverwriteKeepsDestination(prov, live, overwriteSample));
  if (name === "xai") {
    if (!Object.hasOwn(rawProvider, "modelAdapters") && live?.modelAdapters) {
      prov.modelAdapters = { ...live.modelAdapters };
    }
    if (live?.xaiResponsesDefaultVersion !== undefined) {
      prov.xaiResponsesDefaultVersion = live.xaiResponsesDefaultVersion;
    }
  }
  if (name === ZAI_PROVIDER_ID && live?.zaiResponsesDefaultVersion !== undefined) {
    prov.zaiResponsesDefaultVersion = live.zaiResponsesDefaultVersion;
  }
  const pinError = applyProviderPinFields(prov, rawProvider, live);
  if (pinError) return jsonResponse({ error: pinError }, 400);
}

function persistProvider(
  config: OcxConfig,
  name: string,
  rawProvider: Record<string, unknown>,
  setDefault: unknown,
  save: (config: OcxConfig) => void,
): Response | { removedCredentials: string[]; savedProvider: OcxProviderConfig } {
  return withConfigMutationLockSync(() => {
    const replayed = validateProviderInput(config, name, rawProvider, true);
    if (replayed instanceof Response) return replayed;
    const { existing: live, prov: replayProv } = replayed;
    if (setDefault !== undefined && typeof setDefault !== "boolean") {
      return jsonResponse({ error: "setDefault must be a boolean" }, 400);
    }
    if (setDefault === true && replayProv.disabled) {
      return jsonResponse({ error: "cannot set a disabled provider as default", code: "default_provider_disabled" }, 400);
    }
    const submitted = new Set(Object.keys(replayProv));
    const submittedModelContextTiers = submitted.has("modelContextTiers");
    const forkPostSample = sampleProviderForkPostFields(replayProv);
    const overwriteSample = sampleProviderOverwrite(replayProv);
    enrichProviderFromCatalog(name, replayProv);
    carryProviderSettings(replayProv, rawProvider, live, overwriteSample);
    carryEditorFields(replayProv, submitted, live, live, overwriteSample);
    if (providerOverwriteKeepsDestination(replayProv, live, overwriteSample)) {
      carryProviderForkPostFields(replayProv, live, forkPostSample);
    }
    const metadataError = restoreProviderMetadata(name, replayProv, rawProvider, live, overwriteSample);
    if (metadataError) return metadataError;
    // Stage new-registration discovery state in a draft until validation passes.
    const registrationDraft = !live ? {
      ...config,
      ...(config.modelDiscovery === undefined ? {} : { modelDiscovery: structuredClone(config.modelDiscovery) }),
    } : undefined;
    initializeProviderModelSelection(name, replayProv, live, registrationDraft ?? config);
    const candidate = stripRegistryOnlyStaticHeaders(name, replayProv);
    const markerError = anthropicInstancePublicationError(name, candidate, live);
    if (markerError) return jsonResponse({ error: markerError }, 409);
    const liveTiers = live?.modelContextTiers;
    if (submittedModelContextTiers && liveTiers) {
      candidate.modelContextTiers = Object.assign(Object.create(null), liveTiers, candidate.modelContextTiers ?? {});
    } else if (!submittedModelContextTiers && liveTiers) {
      candidate.modelContextTiers = { ...liveTiers };
    } else if (!submittedModelContextTiers) {
      delete candidate.modelContextTiers;
    }
    preserveOmittedLiveProviderFields(candidate, rawProvider, live);
    const preset = getProviderRegistryEntry(name);
    const ladderError = carryUserReasoningLadders(candidate, rawProvider,
      providerOverwriteKeepsDestination(replayProv, live, overwriteSample) ? live : undefined,
      preset && providerConfigSeed(preset).modelReasoningEfforts);
    if (ladderError) return jsonResponse({ error: ladderError }, 400);
    const draft = {
      ...(registrationDraft ?? config),
      providers: { ...config.providers, [name]: candidate },
      ...(setDefault === true ? { defaultProvider: name } : {}),
    };
    const validation = validateConfigCandidate(draft);
    if (!validation.ok) return jsonResponse({ error: validation.error }, 400);

    let removedCredentials: string[] = [];
    try {
      commitProviderPatch(config, () => {
        if (registrationDraft) {
          for (const key of ["modelDiscovery", "disabledModels"] as const) {
            if (Object.hasOwn(registrationDraft, key)) Object.defineProperty(config, key, {
              value: registrationDraft[key], writable: true, enumerable: true, configurable: true,
            });
          }
        }
        removedCredentials = snapshotProviderGcpCredentialMarkers(name, config.providers[name]);
        config.providers[name] = candidate;
        if (setDefault === true) config.defaultProvider = name;
      }, save);
    } catch (error) {
      if (error instanceof ConfigWritePublishedError) clearPassiveKeyLimits(name);
      throw error;
    }
    return { removedCredentials, savedProvider: candidate };
  });
}

export async function upsertProvider(ctx: ManagementContext): Promise<Response> {
  const { req, config, deps, convergeCodexCatalog } = ctx;
  let body: { name?: unknown; provider?: unknown; setDefault?: boolean };
  try {
    body = await readManagementJsonObject(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!isPlainRecord(body.provider)) return jsonResponse({ error: "provider must be a plain object" }, 400);
  const rawProvider = body.provider;
  const parsed = validateProviderInput(config, name, rawProvider);
  if (parsed instanceof Response) return parsed;
  const { prov } = parsed;
  if (body.setDefault !== undefined && typeof body.setDefault !== "boolean") {
    return jsonResponse({ error: "setDefault must be a boolean" }, 400);
  }
  if (body.setDefault === true && prov.disabled) {
    return jsonResponse({ error: "cannot set a disabled provider as default", code: "default_provider_disabled" }, 400);
  }

  // Canonical openai still runs the resolver: only Clash fake-IP (198.18.0.0/15)
  // answers are ignored; loopback/RFC1918/metadata/mixed sets still fail.
  const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(prov);
  const resolvedError = await providerDestinationResolvedError(name, prov, { allowBenchmarkAddresses });
  if (resolvedError) return jsonResponse({ error: resolvedError }, 400);

  const result = persistProvider(config, name, rawProvider, body.setDefault, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
  if (result instanceof Response) return result;
  const savedProv = result.savedProvider;
  clearPassiveKeyLimits(name);
  cleanupRemovedGcpCredentials(result.removedCredentials);
  reconcileLiveStateStores();
  if (savedProv.apiKey && savedProv.apiKeyPool) {
    const { addProviderApiKey } = await import("../../providers/api-keys");
    addProviderApiKey(config, name, savedProv.apiKey);
  }
  const { clearModelCache } = await import("../../codex/model-cache");
  clearModelCache(name);
  const catalogRefresh = await convergeCodexCatalog();
  return jsonResponse({ success: true, name, catalogRefresh });
}
