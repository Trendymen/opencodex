


import { randomUUID } from "node:crypto";











import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  modelDisplayNamesConfigError,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  providerModelCostsConfigError,
  sanitizeModelCostsForDisplay,
  saveConfigPreservingClaudeCode,
} from "../../config";








import { encodedModelIdCollides, routedSlug, slugEquals, slugEquivalenceKey } from "../../providers/slug-codec";
import { knownModelIdsForProvider } from "../../router";
import { customModelsCandidateError, knownCustomModelProjection } from "../../config/custom-models";
























import { newReasoningLevelNotices } from "../new-reasoning-level";


import type { ModelCapabilities, OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, ProviderCostOverlay } from "../../types";




import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO, corsHeaders } from "../auth-cors";




import { isPlainRecord } from "./request-input";




import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";


import { dispatchManagementRoute } from "./route-dispatcher";
import type { ModelRouteShared } from "./model-route-support";
import { arrivalState, modelIdList, readDefaultReasoningEffort, readInputModalities, readReasoningEfforts, summarizeExportedModels, MODEL_ID_LIST_ERROR, DeclaredInputModality } from "./model-route-support";

const CUSTOM_MODEL_TOOL_MODES = new Set(["code_mode_only", "shell"]);

function readPostedCustomModelToolMode(
  body: Record<string, unknown>,
): { value?: "code_mode_only" | "shell"; error?: string } {
  if (!Object.hasOwn(body, "codexToolMode")) return {};
  if (typeof body.codexToolMode !== "string" || !CUSTOM_MODEL_TOOL_MODES.has(body.codexToolMode)) {
    return { error: "codexToolMode must be code_mode_only or shell" };
  }
  return { value: body.codexToolMode as "code_mode_only" | "shell" };
}

async function handleModelRoute0(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/custom-models" && req.method === "POST") {
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "invalid JSON body" }, 400);
    const body = parsedBody;
    if (typeof body.provider !== "string" || body.provider.length === 0 || body.provider !== body.provider.trim()
      || typeof body.modelId !== "string" || body.modelId.length === 0 || body.modelId !== body.modelId.trim()) {
      return jsonResponse({ error: "provider and modelId must be non-empty trimmed strings" }, 400);
    }
    const provider = body.provider;
    const modelId = body.modelId;
    if (!isValidProviderName(provider)) return jsonResponse({ error: "invalid provider name" }, 400);
    if (!hasOwnProvider(config.providers, provider)) return jsonResponse({ error: "provider not configured" }, 404);
    let displayName: string | undefined;
    if (Object.hasOwn(body, "displayName")) {
      if (typeof body.displayName !== "string" || body.displayName.length === 0
        || body.displayName !== body.displayName.trim() || body.displayName.includes("/")) {
        return jsonResponse({ error: "displayName must be a non-empty trimmed string without /" }, 400);
      }
      displayName = body.displayName;
    }
    let contextWindow: number | undefined;
    if (Object.hasOwn(body, "contextWindow")) {
      if (typeof body.contextWindow !== "number" || !Number.isFinite(body.contextWindow)
        || !Number.isInteger(body.contextWindow) || body.contextWindow <= 0) {
        return jsonResponse({ error: "contextWindow must be a positive integer" }, 400);
      }
      contextWindow = body.contextWindow;
    }
    const modalities = readInputModalities(body.inputModalities);
    if (modalities.error) return jsonResponse({ error: modalities.error }, 400);
    const inputModalities = modalities.values;
    const reasoning = readReasoningEfforts(body.reasoningEfforts);
    if (reasoning.error) return jsonResponse({ error: reasoning.error }, 400);
    const defaultEffort = readDefaultReasoningEffort(body.defaultReasoningEffort, reasoning.values);
    if (defaultEffort.error) return jsonResponse({ error: defaultEffort.error }, 400);
    const toolMode = readPostedCustomModelToolMode(body);
    if (toolMode.error) return jsonResponse({ error: toolMode.error }, 400);
    const existing = config.customModels ?? [];
    const newSlug = routedSlug(provider, modelId);
    if (existing.some(cm => routedSlug(cm.provider, cm.modelId) === newSlug)) {
      return jsonResponse({ error: "duplicate model" }, 409);
    }
    const known = knownModelIdsForProvider(provider, config.providers[provider], config);
    if (encodedModelIdCollides(modelId, known)) {
      return jsonResponse({ error: "ambiguous model id" }, 409);
    }
    const entry: OcxCustomModel = {
      id: randomUUID(),
      provider,
      modelId,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(reasoning.values !== undefined ? { reasoningEfforts: reasoning.values } : {}),
      ...(defaultEffort.value ? { defaultReasoningEffort: defaultEffort.value } : {}),
      ...(toolMode.value ? { codexToolMode: toolMode.value } : {}),
      addedAt: new Date().toISOString(),
    };
    const entryError = customModelsCandidateError([entry]);
    if (entryError) return jsonResponse({ error: entryError }, 400);
    config.customModels = [...existing, entry];
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    const notices = newReasoningLevelNotices(config, provider, modelId, reasoning.values);
    return jsonResponse({ ...knownCustomModelProjection(entry), ...(notices.length ? { notices } : {}), catalogRefresh }, 201);
  }
  return null;
}

async function handleModelRoute1(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
const customPutMatch = url.pathname.match(/^\/api\/custom-models\/([^/]+)$/);
if (customPutMatch && req.method === "PUT") {
    let id: string;
    try { id = decodeURIComponent(customPutMatch[1]); } catch { return jsonResponse({ error: "invalid id encoding" }, 400); }
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "invalid JSON body" }, 400);
    const body = parsedBody;
    const list = config.customModels ?? [];
    const idx = list.findIndex(cm => cm.id === id);
    if (idx === -1) return jsonResponse({ error: "not found" }, 404);
    const cm = { ...list[idx] };
    if (Object.hasOwn(body, "modelId")) {
      if (typeof body.modelId !== "string" || body.modelId.length === 0 || body.modelId !== body.modelId.trim()) {
        return jsonResponse({ error: "modelId must be a non-empty trimmed string" }, 400);
      }
      cm.modelId = body.modelId;
    }
    if (Object.hasOwn(body, "displayName")) {
      if (body.displayName === "") {
        cm.displayName = undefined;
      } else if (typeof body.displayName !== "string" || body.displayName !== body.displayName.trim()
        || body.displayName.includes("/")) {
        return jsonResponse({ error: "displayName must be a trimmed string without /, or empty to clear" }, 400);
      } else {
        cm.displayName = body.displayName;
      }
    }
    if (Object.hasOwn(body, "contextWindow")) {
      if (body.contextWindow === null) {
        cm.contextWindow = undefined;
      } else if (typeof body.contextWindow !== "number" || !Number.isFinite(body.contextWindow)
        || !Number.isInteger(body.contextWindow) || body.contextWindow <= 0) {
        return jsonResponse({ error: "contextWindow must be a positive integer, or null to clear" }, 400);
      } else {
        cm.contextWindow = body.contextWindow;
      }
    }
    if (body.inputModalities !== undefined) {
      const edited = readInputModalities(body.inputModalities);
      if (edited.error) return jsonResponse({ error: edited.error }, 400);
      cm.inputModalities = edited.values && edited.values.length > 0 ? edited.values : undefined;
    }
    // `null` clears the stored ladder back to "inherit from the provider row"; `[]` stays
    // stored as an explicit "no reasoning" override. The default effort rides along and is
    // validated against the ladder the row ends up with.
    if (body.reasoningEfforts !== undefined) {
      if (body.reasoningEfforts === null) {
        cm.reasoningEfforts = undefined;
      } else {
        const edited = readReasoningEfforts(body.reasoningEfforts);
        if (edited.error) return jsonResponse({ error: edited.error }, 400);
        cm.reasoningEfforts = edited.values;
      }
    }
    if (body.defaultReasoningEffort !== undefined) {
      const edited = readDefaultReasoningEffort(body.defaultReasoningEffort, cm.reasoningEfforts, true);
      if (edited.error) return jsonResponse({ error: edited.error }, 400);
      cm.defaultReasoningEffort = edited.value;
    }
    if (Object.hasOwn(body, "codexToolMode")) {
      if (body.codexToolMode === null) {
        delete cm.codexToolMode;
      } else if (typeof body.codexToolMode === "string" && CUSTOM_MODEL_TOOL_MODES.has(body.codexToolMode)) {
        cm.codexToolMode = body.codexToolMode as "code_mode_only" | "shell";
      } else {
        return jsonResponse({ error: "codexToolMode must be code_mode_only, shell, or null" }, 400);
      }
    }
    // Mirror of the POST invariant: a default only survives as a member of the final ladder.
    // Without this, a ladder shrink/clear on a row that was created with a default leaves a
    // stale default that re-applies itself onto the inherited ladder in the generated catalog
    // (the GUI toggle-off path sends only reasoningEfforts, never the default).
    if (cm.defaultReasoningEffort !== undefined) {
      const ladder = cm.reasoningEfforts;
      if (!ladder || ladder.length === 0 || !ladder.includes(cm.defaultReasoningEffort)) {
        cm.defaultReasoningEffort = undefined;
      }
    }
    const rowError = customModelsCandidateError([cm]);
    if (rowError) return jsonResponse({ error: rowError }, 400);
    const identityChanged = cm.modelId !== list[idx]!.modelId;
    if (identityChanged) {
      const updatedSlug = routedSlug(cm.provider, cm.modelId);
      if (list.some((other, i) => i !== idx && routedSlug(other.provider, other.modelId) === updatedSlug)) {
        return jsonResponse({ error: "duplicate model" }, 409);
      }
      const known = knownModelIdsForProvider(cm.provider, config.providers[cm.provider], {
        customModels: list.filter((_, i) => i !== idx),
      });
      if (encodedModelIdCollides(cm.modelId, known)) {
        return jsonResponse({ error: "ambiguous model id" }, 409);
      }
    }
    list[idx] = cm;
    config.customModels = list;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    const notices = body.reasoningEfforts === undefined ? [] : newReasoningLevelNotices(config, cm.provider, cm.modelId, cm.reasoningEfforts);
    return jsonResponse({ ...knownCustomModelProjection(cm), ...(notices.length ? { notices } : {}), catalogRefresh });
  }
  return null;
}

async function handleModelRoute2(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
const customDelMatch = url.pathname.match(/^\/api\/custom-models\/([^/]+)$/);
if (customDelMatch && req.method === "DELETE") {
    let id: string;
    try { id = decodeURIComponent(customDelMatch[1]); } catch { return jsonResponse({ error: "invalid id encoding" }, 400); }
    const list = config.customModels ?? [];
    const idx = list.findIndex(cm => cm.id === id);
    if (idx === -1) return jsonResponse({ error: "not found" }, 404);
    list.splice(idx, 1);
    config.customModels = list.length > 0 ? list : undefined;
    persistConfig(config);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ ok: true, catalogRefresh });
  }
  return null;
}

const routes = [handleModelRoute0, handleModelRoute1, handleModelRoute2] as const;

export async function handleRouteFamily(shared: ModelRouteShared, _match?: RegExpMatchArray): Promise<Response | null> {
  return dispatchManagementRoute(shared.ctx, [
  { method: "*", path: /^\/api\/custom-models(?:\/[^/]+)?$/, handle: (_ctx, _match) => routes[0](shared) },
  { method: "*", path: /^\/api\/custom-models(?:\/[^/]+)?$/, handle: (_ctx, _match) => routes[1](shared) },
  { method: "*", path: /^\/api\/custom-models(?:\/[^/]+)?$/, handle: (_ctx, _match) => routes[2](shared) },
  ]);
}
