import type { OcxConfig, OcxParsedRequest } from "../types";
import type { RouteResult } from "../router";
import { markLocalRequestLogRefusal, type RequestLogContext } from "../server/request-log";
import type { PersistedUsageAttempt } from "../usage/log";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { CodexPassthroughPermissions } from "./codex-passthrough-contract";
import { materializeCodexRequestSource, bindCodexRequestHistory, bindCodexRequestSourceItems, captureParsedCodexRequest, replayCodexSourceRecovery, CodexRecoveredInputUnavailableError, type CodexRequestSource } from "./codex-passthrough-source";
import { codexPassthroughRequestSource, codexPassthroughSourceRequired, retainCodexPassthroughTurnSource, type CodexPassthroughTurn } from "./codex-passthrough-turn";
import { expandPreviousResponseInput, previousResponseReplayFailure, markBodyNonPersistable } from "../responses/state";
import { parseRequest } from "../responses/parser";
import { sanitizeEncryptedContentInPlace, strictBackendEncryptedAgentTaskContentPart } from "../server/responses/encrypted-payload";
import { snapshotSkillsCatalogInBody } from "../server/responses/skills-snapshot";
import { rewriteAnnotationInstructionsInPlace } from "./annotation-instructions";
import { redactHostedImageDisplayPaths } from "../server/responses-hosted-image-display";
import { parseSyntheticRowId } from "../server/fast-row";
import { shouldPreparePlaintextV2AgentMessages } from "../responses/plaintext-v2-agent-messages";
import { isPlaintextV2AgentMessagesEnabledForModel } from "../config/multi-agent-surface";
import { applyRoutedMultiAgentGuidance } from "../server/responses/core-normalize";

export interface CanonicalRequestPreparationContext {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  route: RouteResult;
  translatorBudget: TranslatorBudget;
  replayThreadId: string | undefined;
  replayOwnerKey: string | null | undefined;
  skillsScopeKey: string | undefined;
  previousParsed: OcxParsedRequest;
  modelOverride?: string;
  deferredGuidanceReasoning?: { value: OcxParsedRequest["options"]["reasoning"] };
  adoptParsedRequest(next: OcxParsedRequest): void;
}

export class CodexContinuationUnavailableError extends Error {
  constructor() { super("Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id."); }
}

export function captureParsedCodexSource(
  turn: CodexPassthroughTurn | undefined,
  body: unknown,
  budget: TranslatorBudget,
  req: Request,
): void {
  if (!codexPassthroughSourceRequired(turn)) return;
  const source = codexPassthroughRequestSource(turn);
  if (source) {
    bindCodexRequestSourceItems(source, body, req);
    return;
  }
  const capture = captureParsedCodexRequest(body, budget);
  try { retainCodexPassthroughTurnSource(turn, capture, budget, req); }
  finally { capture.release(); }
}

export function rewriteCodexAnnotationInstructions(body: unknown): void {
  const instructions = rewriteAnnotationInstructionsInPlace(
    (body as { input?: unknown } | undefined)?.input,
  );
  if (instructions.rewritten > 0) {
    console.warn(
      `[opencodex] rewrote ${instructions.rewritten} annotation instruction block(s) to require a bare directive`,
    );
  } else if (instructions.unrecognized > 0) {
    console.warn("[opencodex] annotation instruction block does not match the known client template; left unchanged");
  }
}

export function sanitizeCanonicalCodexInput(body: unknown, currentTask: object | null): void {
  const rewritten = sanitizeEncryptedContentInPlace(
    (body as { input?: unknown } | undefined)?.input,
    // Preserve only the validated current-task ciphertext until the native transient path
    // decides whether it needs one bounded plaintext recovery. Older unknown slots still
    // receive the official canonical sanitization.
    currentTask ? { preserveEncryptedContentParts: new Set([currentTask]) } : undefined,
  );
  if (rewritten > 0) {
    console.warn(
      `[opencodex] rewrote ${rewritten} non-Fernet encrypted_content part(s) before canonical native replay`,
    );
  }
}

function preserveCanonicalRequestState(
  next: OcxParsedRequest,
  previous: OcxParsedRequest,
  permissions: CodexPassthroughPermissions,
  route: RouteResult,
): void {
  Object.assign(next, {
    _plaintextV2Decision: previous._plaintextV2Decision,
    _plaintextV2EverPrepared: previous._plaintextV2EverPrepared,
    _clientThreadId: previous._clientThreadId,
    _codexOwnThreadId: previous._codexOwnThreadId,
    _cursorClientThreadId: previous._cursorClientThreadId,
    _cursorConversationId: previous._cursorConversationId,
    _reasoningReplayScope: previous._reasoningReplayScope,
    _admissionPrincipalId: previous._admissionPrincipalId,
    _promptCacheKeyIsSharedCohort: previous._promptCacheKeyIsSharedCohort,
    _nativeReasoningRetention: previous._nativeReasoningRetention,
    _cursorIsolateConversation: previous._cursorIsolateConversation,
    _memoryModelPhase: previous._memoryModelPhase,
    _stripReasoningEncryptedContent: previous._stripReasoningEncryptedContent,
    _dropForeignReasoningItemIds: previous._dropForeignReasoningItemIds,
    _reasoningReplayExplicitRejection: previous._reasoningReplayExplicitRejection,
    _providerContinuationCandidate: previous._providerContinuationCandidate,
    _providerContinuationOwner: previous._providerContinuationOwner,
    _responseModelId: previous._responseModelId,
    _wireModelOverride: previous._wireModelOverride,
    _openAiVirtualSelectedModelId: previous._openAiVirtualSelectedModelId,
    _portableCompaction: previous._portableCompaction,
  });
  next.options.tierDecision = previous.options.tierDecision;
  next.options.tierObservation = previous.options.tierObservation;
  next.options.serviceTier = previous.options.serviceTier;
  next.options.hideThinkingSummary = previous.options.hideThinkingSummary;
  next.options.hideRawReasoning = previous.options.hideRawReasoning;
  const raw = next._rawBody as Record<string, unknown>;
  const normalized = previous._rawBody as Record<string, unknown>;
  if (permissions.normalizeRequestParameters) {
    if (raw.store === undefined && normalized.store !== undefined) raw.store = normalized.store;
    if (normalized.reasoning !== undefined) raw.reasoning = normalized.reasoning;
    next.options.reasoning = previous.options.reasoning;
  }
  if (permissions.normalizeRequestParameters && route.staticPolicy.model.responsesUpstreamStreaming === false) {
    raw.stream = false;
    next.stream = false;
  }
}

export async function prepareCanonicalCodexRequest(source: CodexRequestSource, permissions: CodexPassthroughPermissions,
  context: CanonicalRequestPreparationContext): Promise<{ body: unknown; parsed: OcxParsedRequest; commitPreparedEffects(): void; release(): void }> {
  const copy = materializeCodexRequestSource(source, context.translatorBudget);
  try {
    let body = copy.body;
    if (permissions.normalizeHostedImages) redactHostedImageDisplayPaths(body);
    const original = body;
    if (permissions.expandRequestHistory) {
      body = expandPreviousResponseInput(body, context.replayThreadId, context.replayOwnerKey);
      if (previousResponseReplayFailure(body)) throw new CodexContinuationUnavailableError();
      bindCodexRequestHistory(source, body);
    }
    if (replayCodexSourceRecovery(source, body, permissions.expandRequestHistory)) markBodyNonPersistable(body);
    const raw = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
    if (strictBackendEncryptedAgentTaskContentPart(raw?.input)) markBodyNonPersistable(body);
    if (permissions.normalizeEncryptedContent) sanitizeEncryptedContentInPlace(raw?.input, { preserveUnknownOpaqueSlots: true });
    const commitSkills = permissions.snapshotSkillsCatalog ? snapshotSkillsCatalogInBody(body, context.skillsScopeKey ?? null, context.config) : undefined;
    if (permissions.rewriteAnnotationInstructions) rewriteAnnotationInstructionsInPlace(raw?.input);
    if (permissions.normalizeEncryptedContent) {
      const task = strictBackendEncryptedAgentTaskContentPart(raw?.input);
      sanitizeEncryptedContentInPlace(raw?.input, task ? { preserveEncryptedContentParts: new Set([task]) } : undefined);
    }
    const parsed = parseRequest(body);
    const requestedModel = context.logCtx.requestedModel ?? parsed.modelId;
    if (body !== original && typeof raw?.previous_response_id === "string") parsed._previousResponseInputExpanded = true;
    const { fastRow, effortRow } = parseSyntheticRowId(parsed.modelId, context.config);
    if (raw && fastRow) { raw.model = fastRow.baseId; raw.service_tier = "priority"; parsed.options.serviceTier = "priority"; }
    if (raw && effortRow) {
      raw.model = effortRow.baseId;
      raw.reasoning = { ...(raw.reasoning && typeof raw.reasoning === "object" && !Array.isArray(raw.reasoning) ? raw.reasoning : {}), effort: effortRow.effort };
      parsed.options.reasoning = effortRow.effort;
    }
    if (raw && context.modelOverride !== undefined) { raw.model = context.modelOverride; parsed.modelId = context.modelOverride; }
    preserveCanonicalRequestState(parsed, context.previousParsed, permissions, context.route);
    context.adoptParsedRequest(parsed);
    parsed._plaintextV2AgentMessages = shouldPreparePlaintextV2AgentMessages({
      enabled: parsed._plaintextV2Decision === true && isPlaintextV2AgentMessagesEnabledForModel(context.config, requestedModel),
      inboundWire: "responses", canonicalChatGpt: true, requestBody: parsed._rawBody,
    });
    if (parsed._plaintextV2AgentMessages) parsed._plaintextV2EverPrepared = true;
    if (permissions.normalizeRequestParameters) await applyRoutedMultiAgentGuidance(parsed, context.route, context.config, context.deferredGuidanceReasoning);
    let committed = false;
    return { body, parsed, release: copy.release, commitPreparedEffects() {
      if (committed) return;
      committed = true;
      commitSkills?.();
    } };
  } catch (error) { copy.release(); throw error; }
}

export type CanonicalCodexTurnAttemptResult =
  | { kind: "ready"; commitPreparedEffects(): void; hasUnexpandedPreviousResponse: boolean }
  | { kind: "cancelled" }
  | { kind: "source_unavailable" }
  | { kind: "continuation_unavailable"; message: string }
  | { kind: "recovered_input_unavailable" };

export function recordCodexContinuationRefusal(
  logCtx: RequestLogContext,
  route: Pick<RouteResult, "providerName" | "modelId">,
  recoveryAttempts: PersistedUsageAttempt[] | undefined,
  code: string,
): void {
  logCtx.provider = route.providerName;
  logCtx.model = route.modelId;
  logCtx.errorCode = code;
  if (recoveryAttempts) (logCtx.attempts ??= []).push(...recoveryAttempts);
  if (logCtx.attempts?.some(attempt => attempt.sendCount > 0)) logCtx.terminalSource = "synthetic";
  else markLocalRequestLogRefusal(logCtx, code);
}

export async function prepareCanonicalCodexTurnAttempt(
  turn: CodexPassthroughTurn,
  permissions: CodexPassthroughPermissions | undefined,
  abortSignal: AbortSignal | undefined,
  context: CanonicalRequestPreparationContext,
): Promise<CanonicalCodexTurnAttemptResult> {
  if (abortSignal?.aborted || context.req.signal.aborted) return { kind: "cancelled" };
  const source = codexPassthroughRequestSource(turn);
  if (!source || !permissions) return { kind: "source_unavailable" };
  try {
    const prepared = await prepareCanonicalCodexRequest(source, permissions, context);
    return {
      kind: "ready",
      commitPreparedEffects: prepared.commitPreparedEffects,
      hasUnexpandedPreviousResponse: permissions.expandRequestHistory
        && !!prepared.parsed.previousResponseId && prepared.parsed._previousResponseInputExpanded !== true,
    };
  } catch (error) {
    if (error instanceof CodexContinuationUnavailableError) return { kind: "continuation_unavailable", message: error.message };
    if (error instanceof CodexRecoveredInputUnavailableError) return { kind: "recovered_input_unavailable" };
    throw error;
  }
}
