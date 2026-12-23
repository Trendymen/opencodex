import { nonBlankStringArrayConfigError, normalizeNonBlankStringArray } from "../config/provider-validation";
import type { OcxProviderConfig } from "../types";

export interface ProviderForkPostSample {
  readonly submittedInferResponsesMessagePhaseModels: boolean;
  readonly submittedAgentMessageFormat: boolean;
}

/** Normalize Fork-owned provider fields submitted to `POST /api/providers`. */
export function normalizeProviderForkPostFields(prov: OcxProviderConfig | undefined): void {
  if (prov?.inferResponsesMessagePhaseModels) {
    prov.inferResponsesMessagePhaseModels = normalizeNonBlankStringArray(prov.inferResponsesMessagePhaseModels);
  }
}

/** Record whether Fork-owned provider fields were explicitly sent before catalog enrichment. */
export function sampleProviderForkPostFields(prov: OcxProviderConfig): ProviderForkPostSample {
  return {
    submittedInferResponsesMessagePhaseModels: Object.hasOwn(prov, "inferResponsesMessagePhaseModels"),
    submittedAgentMessageFormat: Object.hasOwn(prov, "agentMessageFormat"),
  };
}

/** Carry omitted Fork-owned provider fields from the locked existing row on overwrite. */
export function carryProviderForkPostFields(
  prov: OcxProviderConfig,
  existing: OcxProviderConfig | undefined,
  sample: ProviderForkPostSample,
): void {
  if (!sample.submittedInferResponsesMessagePhaseModels && existing?.inferResponsesMessagePhaseModels) {
    prov.inferResponsesMessagePhaseModels = [...existing.inferResponsesMessagePhaseModels];
  }
  if (!sample.submittedAgentMessageFormat && existing?.agentMessageFormat !== undefined) {
    prov.agentMessageFormat = existing.agentMessageFormat;
  }
}

/** Validate and apply Fork-owned provider fields in `PATCH /api/providers`. */
export function applyProviderForkPatchFields(
  next: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  markTouched: () => void,
): { error: string } | undefined {
  if (Object.hasOwn(rawBody, "inferResponsesMessagePhaseModels")) {
    const value = rawBody.inferResponsesMessagePhaseModels;
    if (value === null) {
      delete next.inferResponsesMessagePhaseModels;
    } else {
      const error = nonBlankStringArrayConfigError(value, "inferResponsesMessagePhaseModels");
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next.inferResponsesMessagePhaseModels = models;
      else delete next.inferResponsesMessagePhaseModels;
    }
    markTouched();
  }
  if (Object.hasOwn(rawBody, "agentMessageFormat")) {
    const value = rawBody.agentMessageFormat;
    if (value === null) {
      delete next.agentMessageFormat;
    } else if (value === "preserve" || value === "user_message") {
      next.agentMessageFormat = value;
    } else {
      return { error: "agentMessageFormat must be preserve, user_message, or null" };
    }
    markTouched();
  }
  return undefined;
}
