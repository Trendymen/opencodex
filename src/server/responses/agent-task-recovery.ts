import { createHash, createHmac, randomBytes } from "node:crypto";
import { decodeJwtPayload, explicitChatGptAccountId } from "../../oauth/chatgpt";
import { recordCodexSourceRecovery } from "../../fork/codex-passthrough-source";
import type { OcxConfig } from "../../types";
import { boundedBodyDecodeFailure, readBoundedResponseBody } from "../../lib/bounded-body";
import { isTransientUpstreamStatus, retryBackoffDelayMs, sleepWithAbort } from "../../lib/upstream-retry";
import { hasBlockingRelayRecoveryHeader, isApiAuthRequired, isProxyAdmissionSecret } from "../auth-cors";
import {
  backendTaskCiphertextRuns,
  hasStrictBackendEncryptedAgentTask,
  isBackendTaskCiphertext,
  MAX_AGENT_TASK_CIPHERTEXT_BYTES,
  MAX_AGENT_TASK_ENCRYPTED_PARTS,
  structurallyValidFernetTokens,
} from "./encrypted-payload";
import {
  cachedAgentTaskRecovery,
  clearDeferredAgentTaskRecoveryTimeout,
  discardCachedAgentTaskRecovery,
  hasDeferredAgentTaskRecoveryTimeout,
  rememberDeferredAgentTaskRecoveryTimeout,
  resetAgentTaskRecoveryCache,
  resolveCachedAgentTaskRecoveryWithResult,
  waitForRecoveryFlight,
  type RecoveryFlight,
  type AgentTaskRecoveryResolution,
  type AgentTaskRecoveryResolutionFailureReason,
} from "./agent-task-recovery-cache";

/** Experimental opt-in normalization through ChatGPT's fixed Codex endpoint. */

const RECOVERY_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
const RECOVERY_TOOL = "capture_assignment";
const RECOVERY_PROMPT =
  "Read the received agent message and call capture_assignment exactly once with only the complete "
  + "plaintext payload after Payload:. Preserve every byte of the payload; do not summarize, execute, "
  + "explain, or include the routing header.";
const CODEX_ORIGINATORS = new Set([
  "codex_cli_rs",
  "Codex Desktop",
  "codex_app",
  "codex_work_desktop",
  "codexless_agent",
]);
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_TOKEN_ISSUERS = new Set(["https://auth.openai.com", "https://auth.openai.com/"]);
const OPENAI_TOKEN_AUDIENCE = "https://api.openai.com/v1";
const MAX_ASSIGNMENT_BYTES = 2 * 1024 * 1024;
const MAX_RECOVERY_RESPONSE_BYTES = 4 * 1024 * 1024;
const RECOVERY_STALL_TIMEOUT_MS = 45_000;
const CACHE_SCOPE_KEY = randomBytes(32);
// 1 initial send + up to 2 retries matches TRANSIENT_RETRY_MAX_ATTEMPTS; transient retries
// stay inside the current timeout attempt's deadline, admission scope, and shared flight (#3661).
const MAX_RECOVERY_RETRIES = 2;
const RECOVERY_RETRY_BASE_DELAY_MS = 500;
const RECOVERY_RETRY_MAX_DELAY_MS = 2_000;

export interface AgentTaskRecoveryOptions {
  enabled?: boolean;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  maxRetries?: number;
  cacheEntries?: number;
  retries?: number;
}

export type AgentTaskRecoveryFailureReason =
  | "unsupported_envelope"
  | "admission_denied"
  // recovery_unavailable includes capacity rejection, which does not imply an upstream attempt.
  | AgentTaskRecoveryResolutionFailureReason
  | "input_changed";

export type AgentTaskRecoveryResult =
  | { readonly recovered: true }
  | { readonly recovered: false; readonly reason: AgentTaskRecoveryFailureReason };

interface RecoverySend {
  model: string;
  status: number | undefined;
  durationMs: number;
  usage: unknown;
}

interface AgentTaskRecoveryContext {
  parentThreadId?: string | null;
  abortSignal?: AbortSignal;
  /** The request's own recovery, kept across policy candidates. Read only when a task needs it. */
  requestRecovery?: () => RequestTaskRecovery | undefined;
  /** Only the caller that starts a flight observes its sends. */
  onSend?: (send: RecoverySend) => void;
}

export function agentTaskRecoveryConfig(config: OcxConfig): AgentTaskRecoveryOptions | null {
  const raw = config.agentTaskRecovery;
  if (!raw || raw.enabled !== true) return null;
  return {
    enabled: true,
    model: typeof raw.model === "string" && raw.model.trim().length > 0
      ? raw.model.trim()
      : "gpt-5.6-luna",
    reasoningEffort: typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim().length > 0
      ? raw.reasoningEffort.trim()
      : "medium",
    timeoutMs: Number.isFinite(raw.timeoutMs) && (raw.timeoutMs ?? 0) >= 1_000
      ? Math.min(120_000, Math.floor(raw.timeoutMs!))
      : undefined,
    maxRetries: Number.isFinite(raw.maxRetries) && (raw.maxRetries ?? -1) >= 0
      ? Math.min(2, Math.floor(raw.maxRetries!))
      : 2,
    cacheEntries: Number.isFinite(raw.cacheEntries) && (raw.cacheEntries ?? 0) >= 1
      ? Math.min(512, Math.floor(raw.cacheEntries!))
      : 200,
    retries: Number.isFinite(raw.retries) && (raw.retries ?? 0) >= 0
      ? Math.min(MAX_RECOVERY_RETRIES, Math.floor(raw.retries!))
      : 0,
  };
}

interface AgentEnvelope {
  itemIndex: number;
  encryptedStartIndex: number;
  inputSnapshot: string;
  headerText: string;
  messageType: "NEW_TASK" | "MESSAGE" | "FOLLOWUP_TASK" | "FINAL_ANSWER";
  taskName: string | null;
  sender: string;
  ciphertexts: readonly string[];
  strictBackendCiphertext: boolean;
  author: string;
  recipient: string;
}

const ROUTING_HEADER = /(?:^|\n)Message Type\s*:\s*(NEW_TASK|MESSAGE|FOLLOWUP_TASK)\s*\nTask name\s*:\s*(\S+)\s*\nSender\s*:\s*(\S+)\s*\nPayload\s*:\s*(?:\n|$)/;
// FINAL_ANSWER omits the Task name line when the sender declares no recipient.
const FINAL_ANSWER_HEADER = /(?:^|\n)Message Type\s*:\s*FINAL_ANSWER\s*\n(?:Task name\s*:\s*(\S+)\s*\n)?Sender\s*:\s*(\S+)\s*\nPayload\s*:\s*(?:\n|$)/;

function findEnvelope(input: unknown): AgentEnvelope | null {
  if (!Array.isArray(input)) return null;
  let itemIndex = input.length - 1;
  while (itemIndex >= 0) {
    const type = input[itemIndex] && typeof input[itemIndex] === "object"
      ? (input[itemIndex] as { type?: unknown }).type
      : undefined;
    if (type !== "compaction_trigger" && type !== "additional_tools" && type !== "configuration_update") break;
    itemIndex -= 1;
  }

  const item = input[itemIndex];
  if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "agent_message") {
    return null;
  }
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;

  let headerText: string | null = null;
  let messageType: "NEW_TASK" | "MESSAGE" | "FOLLOWUP_TASK" | "FINAL_ANSWER" | null = null;
  let taskName: string | null = null;
  let sender: string | null = null;
  let encryptedStartIndex = -1;
  const ciphertexts: string[] = [];
  let ciphertextBytes = 0;
  const strictBackendCiphertext = hasStrictBackendEncryptedAgentTask(input);

  for (let index = 0; index < content.length; index += 1) {
    const part = content[index] as { type?: unknown; text?: unknown; encrypted_content?: unknown } | null;
    if (!part) continue;
    if (
      (part.type === "input_text" || part.type === "text")
      && typeof part.text === "string"
    ) {
      const match = ROUTING_HEADER.exec(part.text);
      const finalMatch = match ? null : FINAL_ANSWER_HEADER.exec(part.text);
      if (match || finalMatch) {
        if (headerText !== null) return null;
        const m = match ?? finalMatch!;
        if (
          part.text.slice(0, m.index).trim().length > 0
          || part.text.slice(m.index + m[0].length).trim().length > 0
        ) return null;
        headerText = m[0].startsWith("\n") ? m[0].slice(1) : m[0];
        if (match) {
          messageType = match[1] as "NEW_TASK" | "MESSAGE" | "FOLLOWUP_TASK";
          taskName = match[2]!;
          sender = match[3]!;
        } else {
          messageType = "FINAL_ANSWER";
          taskName = finalMatch![1] ?? null;
          sender = finalMatch![2]!;
        }
      }
    }
    if (part.type !== "encrypted_content") continue;
    if (typeof part.encrypted_content !== "string") return null;
    ciphertextBytes += Buffer.byteLength(part.encrypted_content);
    if (ciphertexts.length >= MAX_AGENT_TASK_ENCRYPTED_PARTS || ciphertextBytes > MAX_AGENT_TASK_CIPHERTEXT_BYTES) return null;
    const tokens = structurallyValidFernetTokens(part.encrypted_content);
    const backendCiphertext = strictBackendCiphertext
      && tokens.length === 0
      && isBackendTaskCiphertext(part.encrypted_content);
    if (!backendCiphertext && (tokens.length !== 1 || tokens[0] !== part.encrypted_content)) return null;
    if (backendCiphertext && ciphertexts.length > 0) return null;
    if (encryptedStartIndex < 0) encryptedStartIndex = index;
    if (index !== encryptedStartIndex + ciphertexts.length) return null;
    ciphertexts.push(part.encrypted_content);
  }

  if (
    !headerText
    || !messageType
    || !sender
    || encryptedStartIndex < 0
    || ciphertexts.length === 0
    || (strictBackendCiphertext && ciphertexts.length !== 1)
  ) return null;

  const itemRecord = item as { author?: unknown; recipient?: unknown };
  if (typeof itemRecord.author !== "string" || typeof itemRecord.recipient !== "string") return null;
  // A FINAL_ANSWER without a Task name line declares no recipient, so the structured
  // recipient is only cross-checked when a task name is present; admission is the
  // trust boundary either way.
  if (
    itemRecord.author !== sender
    || (taskName !== null && itemRecord.recipient !== taskName)
  ) return null;

  return {
    itemIndex,
    encryptedStartIndex,
    inputSnapshot: JSON.stringify(item),
    headerText,
    messageType,
    taskName,
    sender,
    ciphertexts,
    strictBackendCiphertext,
    author: itemRecord.author,
    recipient: itemRecord.recipient,
  };
}

function stripMatchingEnvelope(assignment: string, envelope: AgentEnvelope): string | null {
  const header = envelope.messageType === "FINAL_ANSWER" ? FINAL_ANSWER_HEADER : ROUTING_HEADER;
  const foreign = header === FINAL_ANSWER_HEADER ? ROUTING_HEADER : FINAL_ANSWER_HEADER;
  if (foreign.test(assignment)) return null;
  const match = header.exec(assignment);
  if (!match) return assignment;
  if (match.index !== 0) return null;
  if (envelope.messageType === "FINAL_ANSWER") {
    if ((match[1] ?? null) !== envelope.taskName || match[2] !== envelope.sender) return null;
  } else if (
    match[1] !== envelope.messageType
    || match[2] !== envelope.taskName
    || match[3] !== envelope.sender
  ) return null;
  return assignment.slice(match[0].length);
}

function validateAssignment(assignment: unknown, envelope: AgentEnvelope): string | null {
  if (typeof assignment !== "string") return null;
  const payload = stripMatchingEnvelope(assignment, envelope);
  if (payload === null || payload.trim().length === 0) return null;
  if (Buffer.byteLength(payload) > MAX_ASSIGNMENT_BYTES) return null;
  if (structurallyValidFernetTokens(payload).length > 0) return null;
  if (backendTaskCiphertextRuns(payload).length > 0) return null;
  return payload;
}

function makeRecoveryReplacement(author: string, recipient: string, headerText: string, ciphertexts: readonly string[], text: string) {
  const tokens = [...ciphertexts];
  return {
    retainedBytes: [author, recipient, headerText, text, ...tokens].reduce((bytes, value) => bytes + Buffer.byteLength(value), 0),
    apply(item: unknown): boolean {
      const target = findEnvelope([item]);
      if (!target || target.author !== author || target.recipient !== recipient || target.headerText !== headerText
        || target.ciphertexts.length !== tokens.length || target.ciphertexts.some((value, index) => value !== tokens[index])) return false;
      const message = item as Record<string, unknown>;
      (message.content as unknown[]).splice(target.encryptedStartIndex, tokens.length, { type: "input_text", text });
      message.type = "message"; message.role = "user";
      delete message.id; delete message.author; delete message.recipient;
      return true;
    },
  };
}

function injectUserMessage(input: unknown, envelope: AgentEnvelope, text: string): boolean {
  if (!Array.isArray(input)) return false;
  const item = input[envelope.itemIndex];
  if (!item || typeof item !== "object") return false;
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  if (JSON.stringify(item) !== envelope.inputSnapshot) return false;
  const replacement = makeRecoveryReplacement(envelope.author, envelope.recipient, envelope.headerText, envelope.ciphertexts, text);
  if (!replacement.apply(item)) return false;
  recordCodexSourceRecovery(item, replacement);
  return true;
}

function injectAssignment(input: unknown, envelope: AgentEnvelope, assignment: string): boolean {
  return injectUserMessage(input, envelope, assignment);
}

interface RecoveryAdmission {
  headers: Headers;
  cacheScope: string;
  /** Asked again before every send: the login can expire while a retry waits. */
  live: () => boolean;
}

function isNativeChatGptAccessToken(token: string): boolean {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) return false;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(segments[0], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (header.alg !== "RS256" || header.typ !== "JWT" || typeof header.kid !== "string" || !header.kid) {
    return false;
  }
  const payload = decodeJwtPayload(token);
  if (!payload || !OPENAI_TOKEN_ISSUERS.has(payload.iss as string)) return false;
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(OPENAI_TOKEN_AUDIENCE)) return false;
  if (payload.client_id !== CODEX_OAUTH_CLIENT_ID && payload.azp !== CODEX_OAUTH_CLIENT_ID) return false;
  const now = Math.floor(Date.now() / 1_000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now) return false;
  if (
    payload.nbf !== undefined
    && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > now + 60)
  ) return false;
  const auth = payload["https://api.openai.com/auth"];
  return !!auth && typeof auth === "object" && !Array.isArray(auth);
}

function recoveryAdmission(req: Request, config: OcxConfig): RecoveryAdmission | null {
  if (isApiAuthRequired(config)) return null;
  if (!CODEX_ORIGINATORS.has(req.headers.get("originator") ?? "")) return null;
  if (hasBlockingRelayRecoveryHeader(req, config)) return null;

  const authorization = req.headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (!match) return null;
  const token = match[1]!;
  if (isProxyAdmissionSecret(token, config)) return null;
  if (!isNativeChatGptAccessToken(token)) return null;
  const accountId = explicitChatGptAccountId(token);
  const explicitAccountId = req.headers.get("chatgpt-account-id")?.trim();
  if (!accountId || !explicitAccountId || accountId !== explicitAccountId) return null;

  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "chatgpt-account-id": explicitAccountId,
    "content-type": "application/json",
    accept: "text/event-stream",
    originator: req.headers.get("originator")!,
  });
  for (const name of ["openai-beta", "user-agent"]) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  const cacheScope = createHmac("sha256", CACHE_SCOPE_KEY)
    .update(token)
    .update("\0")
    .update(explicitAccountId)
    .digest("hex");
  return { headers, cacheScope, live: () => isNativeChatGptAccessToken(token) };
}

declare const requestTaskRecoveryBrand: unique symbol;
/**
 * One request's right to have its own encrypted tasks read, kept while policy candidates change (#10082).
 * The next candidate's request carries no ChatGPT login, so it cannot prove that right itself. The
 * handle is an empty object: login, tasks and text sit in a map only this module can reach, so
 * nothing else can read, print or serialize them.
 */
export interface RequestTaskRecovery { readonly [requestTaskRecoveryBrand]: true }

interface RequestTaskRecoveryState {
  req: Request;
  /** The tasks of the original body, bound to account and parent thread. Every other task is refused. */
  tasks: ReadonlySet<string>;
  /** Tasks of the history that a candidate found in the shared cache, which may drop them before the next one. */
  texts: Map<string, string>;
  /** The one recovery of this request. Its failure is kept as well, so no candidate sends it again. */
  recovery?: { task: string; flight: RecoveryFlight };
}
const REQUEST_RECOVERIES = new WeakMap<RequestTaskRecovery, RequestTaskRecoveryState>();

/** `input` is the original one, before any recovery put readable text into it. */
export function openRequestTaskRecovery(req: Request, input: unknown, config: OcxConfig): RequestTaskRecovery {
  const tasks = new Set<string>();
  const parentThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() ?? null;
  if (Array.isArray(input)) for (const item of input) {
    const admitted = admittedRecovery(req, [item], config, parentThreadId);
    if (admitted.admitted) tasks.add(admitted.recovery.cacheKey);
  }
  const handle = Object.freeze({}) as RequestTaskRecovery;
  REQUEST_RECOVERIES.set(handle, { req, tasks, texts: new Map() });
  return handle;
}

/** The settled flight stays with the request, so its result, also a failure, answers every later candidate. */
function startRequestRecovery(resolve: (signal: AbortSignal) => Promise<AgentTaskRecoveryResolution>): RecoveryFlight {
  const controller = new AbortController();
  const flight: RecoveryFlight = { controller, promise: resolve(controller.signal), waiters: 0, settled: false };
  flight.promise = flight.promise.finally(() => { flight.settled = true; });
  return flight;
}

/** End of the request. A recovery still running is stopped and can no longer hand its text to anyone. */
export function releaseRequestTaskRecovery(handle: RequestTaskRecovery): void {
  const state = REQUEST_RECOVERIES.get(handle);
  state?.texts.clear();
  state?.recovery?.flight.controller.abort(new DOMException("Request ended", "AbortError"));
  REQUEST_RECOVERIES.delete(handle);
}

interface AdmittedRecovery {
  /** Set when the request's own recovery admitted the task. */
  requestRecovery?: RequestTaskRecovery;
  envelope: AgentEnvelope;
  admission: RecoveryAdmission;
  cacheKey: string;
  extendedTimeout: boolean;
}

type RecoveryAdmissionResult =
  | { admitted: true; recovery: AdmittedRecovery }
  | { admitted: false; reason: "unsupported_envelope" | "admission_denied" };

function admittedRecovery(
  req: Request,
  input: unknown,
  config: OcxConfig,
  parentThreadId?: string | null,
): RecoveryAdmissionResult {
  const envelope = findEnvelope(input);
  if (!envelope) return { admitted: false, reason: "unsupported_envelope" };
  const admission = recoveryAdmission(req, config);
  if (!admission) return { admitted: false, reason: "admission_denied" };
  const extendedTimeout = envelope.strictBackendCiphertext || isStrictChildMessageForParent(input, envelope);
  // A JSON-encoded fixed-order tuple, not a delimiter-joined string: a field that carries the
  // delimiter shifts every boundary after it, so two envelopes could hash to one entry and one
  // recovery would replay for the other. A FINAL_ANSWER that omits its Task name line carries no
  // addressing in the header, which leaves the structured recipient as the only field separating
  // two such envelopes and makes the boundary the whole difference.
  const cacheKey = createHash("sha256")
    .update(JSON.stringify([
      admission.cacheScope,
      parentThreadId ?? "",
      envelope.messageType,
      envelope.taskName ?? "",
      envelope.recipient,
      envelope.sender,
      envelope.ciphertexts,
      extendedTimeout,
    ]))
    .digest("hex");
  return { admitted: true, recovery: { envelope, admission, cacheKey, extendedTimeout } };
}

/**
 * Admission through the request's own recovery first, then through the caller's headers. The headers
 * alone still admit a task that history expansion added, which only the first candidate can carry.
 */
function admittedCandidateRecovery(
  req: Request,
  input: unknown,
  config: OcxConfig,
  context: Pick<AgentTaskRecoveryContext, "parentThreadId" | "requestRecovery">,
): RecoveryAdmissionResult {
  const own = admittedRecovery(req, input, config, context.parentThreadId);
  if (!own.admitted && own.reason === "unsupported_envelope") return own;
  const requestRecovery = context.requestRecovery?.();
  const state = requestRecovery && REQUEST_RECOVERIES.get(requestRecovery);
  if (!state) return own;
  // The login, its account and its expiry are checked again on the original request.
  const kept = admittedRecovery(state.req, input, config, context.parentThreadId);
  return kept.admitted && state.tasks.has(kept.recovery.cacheKey)
    ? { admitted: true, recovery: { ...kept.recovery, requestRecovery } } : own;
}

function recoveryPayload(envelope: AgentEnvelope, model: string, reasoningEffort: string): string {
  return JSON.stringify({
    model,
    reasoning: { effort: reasoningEffort },
    stream: true,
    store: false,
    instructions: RECOVERY_PROMPT,
    tools: [{
      type: "function",
      name: RECOVERY_TOOL,
      description: "Return only the exact decrypted agent task payload.",
      parameters: {
        type: "object",
        properties: { assignment: { type: "string" } },
        required: ["assignment"],
        additionalProperties: false,
      },
      strict: true,
    }],
    tool_choice: { type: "function", name: RECOVERY_TOOL },
    input: [{
      type: "agent_message",
      author: envelope.author,
      recipient: envelope.recipient,
      content: [
        { type: "input_text", text: envelope.headerText },
        ...envelope.ciphertexts.map(encrypted_content => ({ type: "encrypted_content", encrypted_content })),
      ],
    }],
  });
}

function sseDataPayloads(raw: string): string[] {
  const payloads: string[] = [];
  let data: string[] = [];
  const dispatch = (): void => {
    if (data.length > 0) payloads.push(data.join("\n"));
    data = [];
  };
  for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line === "data") {
      data.push("");
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  dispatch();
  return payloads;
}

function parseRecoverySse(raw: string, envelope: AgentEnvelope): { assignment: string | null; usage: unknown } {
  let assignment: string | null = null;
  let usage: unknown;
  let completed = false;
  let terminalFailure = false;
  let conflictingAssignments = false;
  let malformedEvent = false;
  let invalidAssignment = false;
  for (const data of sseDataPayloads(raw)) {
    if (!data || data === "[DONE]") continue;
    let event: any;
    try { event = JSON.parse(data); } catch {
      malformedEvent = true;
      continue;
    }
    if (
      event?.type === "response.failed"
      || event?.type === "response.incomplete"
      || event?.type === "error"
    ) terminalFailure = true;
    if (event?.type === "response.completed" || event?.type === "response.failed" || event?.type === "response.incomplete") {
      usage = event.response?.usage ?? usage;
    }
    if (event?.type === "response.completed" && event.response?.status === "completed") {
      completed = true;
    }
    const items = event?.type === "response.output_item.done"
      ? [event.item]
      : event?.type === "response.function_call_arguments.done"
        ? [{ type: "function_call", name: event.name, arguments: event.arguments }]
      : event?.type === "response.completed"
        ? (Array.isArray(event.response?.output) ? event.response.output : []).filter((candidate: any) => (
          candidate?.type === "function_call" && candidate?.name === RECOVERY_TOOL
        ))
        : [];
    for (const item of items) {
      if (item?.type !== "function_call" || item.name !== RECOVERY_TOOL) continue;
      let args: unknown = item.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch {
          invalidAssignment = true;
          continue;
        }
      }
      if (!args || typeof args !== "object") {
        invalidAssignment = true;
        continue;
      }
      const candidate = validateAssignment((args as { assignment?: unknown }).assignment, envelope);
      if (candidate === null) {
        invalidAssignment = true;
        continue;
      }
      if (assignment === null) assignment = candidate;
      else if (assignment !== candidate) conflictingAssignments = true;
    }
  }
  return {
    assignment: completed && !terminalFailure && !conflictingAssignments && !malformedEvent && !invalidAssignment
      ? assignment
      : null,
    usage,
  };
}

interface RecoveryAttempt {
  resolution: AgentTaskRecoveryResolution;
  retryKind: "timeout" | "transient" | null;
  retryHeaders?: Headers;
}

/** A backend rejection of these bytes is terminal even when other output is malformed. */
function upstreamRejectedCiphertextSse(raw: string): boolean {
  for (const data of sseDataPayloads(raw)) {
    if (!data || data === "[DONE]") continue;
    let event: any;
    try { event = JSON.parse(data); } catch { continue; }
    if (event?.type !== "error" && event?.type !== "response.failed") continue;
    const error = event.type === "error" ? event.error : event.response?.error;
    if (error?.code === "invalid_encrypted_content") return true;
  }
  return false;
}

async function attemptRecovery(
  admission: RecoveryAdmission,
  envelope: AgentEnvelope,
  options: AgentTaskRecoveryOptions,
  signal: AbortSignal,
  abortSignal: AbortSignal | undefined,
  deadlineSignal: AbortSignal,
  remainingMs: number,
  extendedTimeout: boolean,
  onSend: AgentTaskRecoveryContext["onSend"],
): Promise<RecoveryAttempt> {
  const terminal = (resolution: AgentTaskRecoveryResolution): RecoveryAttempt => ({
    resolution,
    retryKind: null,
  });
  const model = options.model ?? "gpt-5.6-luna";
  const bodyPayload = recoveryPayload(envelope, model, options.reasoningEffort ?? "medium");
  const startedAt = Date.now();
  let status: number | undefined;
  let usage: unknown;
  let response: Response | undefined;
  let succeeded = false;
  try {
    response = await fetch(RECOVERY_ENDPOINT, {
      method: "POST",
      headers: admission.headers,
      body: bodyPayload,
      signal,
      redirect: "error",
    });
    status = response.status;
    if (!response.ok) {
      if (abortSignal?.aborted) return terminal({ recovered: false, reason: "recovery_aborted" });
      if (deadlineSignal.aborted) {
        return { resolution: { recovered: false, reason: "recovery_timeout" }, retryKind: "timeout" };
      }
      return {
        resolution: { recovered: false, reason: "recovery_http_rejected" },
        retryKind: isTransientUpstreamStatus(response.status) ? "transient" : null,
        retryHeaders: response.headers,
      };
    }
    const bodyTimeoutMs = extendedTimeout ? remainingMs : options.timeoutMs ?? 45_000;
    const stallTimeoutMs = extendedTimeout ? Math.min(remainingMs, RECOVERY_STALL_TIMEOUT_MS) : bodyTimeoutMs;
    const body = await readBoundedResponseBody(response, {
      signal,
      fatalUtf8: true,
      maxBytes: MAX_RECOVERY_RESPONSE_BYTES,
      totalTimeoutMs: bodyTimeoutMs,
      inactivityTimeoutMs: stallTimeoutMs,
      firstByteTimeoutMs: stallTimeoutMs,
    });
    if (abortSignal?.aborted) return terminal({ recovered: false, reason: "recovery_aborted" });
    if (deadlineSignal.aborted || body.timedOut) {
      return { resolution: { recovered: false, reason: "recovery_timeout" }, retryKind: "timeout" };
    }
    if (body.truncated || body.oversized || !body.displaySafe) return terminal({ recovered: false, reason: "recovery_invalid_output" });
    const result = parseRecoverySse(body.text, envelope);
    usage = result.usage;
    const { assignment } = result;
    if (assignment === null && upstreamRejectedCiphertextSse(body.text)) {
      return terminal({ recovered: false, reason: "recovery_unreadable" });
    }
    if (assignment === null) return terminal({ recovered: false, reason: "recovery_invalid_output" });
    succeeded = true;
    return terminal({ recovered: true, assignment });
  } catch (error) {
    if (abortSignal?.aborted) return terminal({ recovered: false, reason: "recovery_aborted" });
    const decodeFailure = boundedBodyDecodeFailure(error);
    if (deadlineSignal.aborted || decodeFailure === "timeout") {
      return { resolution: { recovered: false, reason: "recovery_timeout" }, retryKind: "timeout" };
    }
    return decodeFailure === "invalid_utf8"
      ? terminal({ recovered: false, reason: "recovery_invalid_output" })
      : { resolution: { recovered: false, reason: "recovery_transport_error" }, retryKind: "transient" };
  } finally {
    if (!succeeded) {
      // A rejected or never-settling cancellation must not extend the recovery deadline.
      try { void response?.body?.cancel().catch(() => undefined); } catch { /* already closed */ }
    }
    onSend?.({ model, status, durationMs: Date.now() - startedAt, usage });
  }
}

async function requestRecovery(
  admission: RecoveryAdmission,
  envelope: AgentEnvelope,
  options: AgentTaskRecoveryOptions,
  extendedTimeout: boolean,
  abortSignal: AbortSignal | undefined,
  onSend: AgentTaskRecoveryContext["onSend"],
): Promise<AgentTaskRecoveryResolution> {
  const timeoutMs = extendedTimeout
    ? (Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) >= 1_000
      ? Math.min(120_000, Math.floor(options.timeoutMs!)) : 120_000)
    : options.timeoutMs ?? 45_000;
  const maxRetries = !extendedTimeout ? 0 : Number.isFinite(options.maxRetries)
    ? Math.max(0, Math.min(2, Math.floor(options.maxRetries!))) : 2;
  const retries = Number.isFinite(options.retries)
    ? Math.max(0, Math.min(MAX_RECOVERY_RETRIES, Math.floor(options.retries!))) : 0;
  let transientRetriesUsed = 0;
  for (let timeoutAttempt = 0; timeoutAttempt <= maxRetries; timeoutAttempt += 1) {
    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    const timeout = setTimeout(
      () => controller.abort(new DOMException("Agent task recovery timed out", "TimeoutError")),
      timeoutMs,
    );
    const signal = abortSignal ? AbortSignal.any([abortSignal, controller.signal]) : controller.signal;
    try {
      for (;;) {
        if (abortSignal?.aborted) return { recovered: false, reason: "recovery_aborted" };
        if (controller.signal.aborted || (extendedTimeout && Date.now() >= deadline)) {
          if (timeoutAttempt === maxRetries) return { recovered: false, reason: "recovery_timeout" };
          break;
        }
        if (!admission.live()) return { recovered: false, reason: "recovery_unavailable" };
        const { resolution, retryKind, retryHeaders } = await attemptRecovery(
          admission, envelope, options, signal, abortSignal, controller.signal, deadline - Date.now(), extendedTimeout, onSend,
        );
        if (retryKind === "timeout") {
          if (timeoutAttempt === maxRetries) return resolution;
          break;
        }
        if (retryKind !== "transient" || transientRetriesUsed >= retries) return resolution;
        const delayMs = retryBackoffDelayMs(transientRetriesUsed, {
          baseDelayMs: RECOVERY_RETRY_BASE_DELAY_MS,
          maxDelayMs: RECOVERY_RETRY_MAX_DELAY_MS,
          headers: retryHeaders,
          retryAfterIsLowerBound: true,
        });
        if (delayMs >= deadline - Date.now()) return resolution;
        transientRetriesUsed += 1;
        try {
          await sleepWithAbort(delayMs, signal);
        } catch {
          if (abortSignal?.aborted) return { recovered: false, reason: "recovery_aborted" };
          if (timeoutAttempt === maxRetries) return { recovered: false, reason: "recovery_timeout" };
          break;
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return { recovered: false, reason: "recovery_timeout" };
}

function deferredTimeoutNotice(sender: string): string {
  return [
    `来自子 agent ${sender} 的一条消息尚未恢复，不能当作已读或已审查。`,
    "如果已经收到该子 agent 的完整 FINAL_ANSWER，请直接使用它，无需重发。",
    `否则，请要求该子 agent 重新发送这条消息，最多 2 次。`,
    "如果仍失败，请使用真正返回最终正文的可用工具，例如 read_thread（若可用）；不要把 list_agents 等状态列表当作正文。没有可用的正文读取工具时，请等待 FINAL_ANSWER。未实际取得正文前，不要声称已经收到、阅读或审查通过。",
  ].join("\n");
}

function isChildMessageForParent(envelope: AgentEnvelope): boolean {
  return envelope.messageType === "MESSAGE" && envelope.sender.startsWith(`${envelope.recipient}/`);
}

function isStrictChildMessageForParent(input: unknown, envelope: AgentEnvelope): boolean {
  if (!isChildMessageForParent(envelope) || !Array.isArray(input)) return false;
  const item = input[envelope.itemIndex];
  if (!item || typeof item !== "object") return false;
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length !== 2) return false;
  const header = content[0] as { type?: unknown; text?: unknown } | undefined;
  const encrypted = content[1] as { type?: unknown; encrypted_content?: unknown } | undefined;
  return header?.type === "input_text"
    && header.text === envelope.headerText
    && encrypted?.type === "encrypted_content"
    && envelope.ciphertexts.length === 1
    && encrypted.encrypted_content === envelope.ciphertexts[0];
}

/** Replace only an admitted strict parent MESSAGE after the bounded recovery timeout is exhausted. */
export function replaceTimedOutEncryptedAgentTaskWithNotice(
  req: Request,
  input: unknown,
  options: AgentTaskRecoveryOptions,
  config: OcxConfig,
  context: Pick<AgentTaskRecoveryContext, "parentThreadId" | "requestRecovery"> = {},
): boolean {
  const admitted = admittedCandidateRecovery(req, input, config, context);
  if (!admitted.admitted || !isStrictChildMessageForParent(input, admitted.recovery.envelope)) return false;
  const { cacheKey, envelope } = admitted.recovery;
  if (!injectUserMessage(input, envelope, deferredTimeoutNotice(envelope.sender))) return false;
  rememberDeferredAgentTaskRecoveryTimeout(cacheKey, options.cacheEntries ?? 200);
  return true;
}

export async function recoverEncryptedAgentTask(
  req: Request,
  input: unknown,
  options: AgentTaskRecoveryOptions,
  config: OcxConfig,
  context: AgentTaskRecoveryContext = {},
): Promise<boolean> {
  return (await recoverEncryptedAgentTaskWithResult(req, input, options, config, context)).recovered;
}

/** Returns only bounded, caller-local diagnostics; no native error or payload content. */
export async function recoverEncryptedAgentTaskWithResult(
  req: Request,
  input: unknown,
  options: AgentTaskRecoveryOptions,
  config: OcxConfig,
  context: AgentTaskRecoveryContext = {},
): Promise<AgentTaskRecoveryResult> {
  // Admission is deliberately checked before cache access. A cache hit must not
  // turn this process into a plaintext oracle for an unauthenticated caller.
  const admitted = admittedCandidateRecovery(req, input, config, context);
  if (!admitted.admitted) return { recovered: false, reason: admitted.reason };
  const { admission, cacheKey, envelope, extendedTimeout, requestRecovery: handle } = admitted.recovery;
  const resolve = (abortSignal: AbortSignal | undefined) => resolveCachedAgentTaskRecoveryWithResult(
    cacheKey,
    options.cacheEntries ?? 200,
    signal => requestRecovery(admission, envelope, options, extendedTimeout, signal, context.onSend),
    abortSignal,
  );
  const state = handle && REQUEST_RECOVERIES.get(handle);
  // Checked before the request's one recovery is started, not only while waiting for it.
  if (context.abortSignal?.aborted) return { recovered: false, reason: "caller_cancelled" };
  if (state) state.recovery ??= { task: cacheKey, flight: startRequestRecovery(resolve) };
  if (state?.recovery && state.recovery.task !== cacheKey) return { recovered: false, reason: "recovery_unavailable" };
  const result = await (state?.recovery
    ? waitForRecoveryFlight(state.recovery.flight, context.abortSignal) : resolve(context.abortSignal));
  if (handle && !REQUEST_RECOVERIES.has(handle)) return { recovered: false, reason: "caller_cancelled" };
  if (!result.recovered) {
    return {
      recovered: false,
      reason: context.abortSignal?.aborted ? "caller_cancelled" : result.reason,
    };
  }
  if (context.abortSignal?.aborted) {
    discardCachedAgentTaskRecovery(cacheKey);
    return { recovered: false, reason: "caller_cancelled" };
  }
  if (!injectAssignment(input, envelope, result.assignment)) {
    discardCachedAgentTaskRecovery(cacheKey);
    return { recovered: false, reason: "input_changed" };
  }
  return { recovered: true };
}

export function discardEncryptedAgentTaskRecovery(
  req: Request,
  input: unknown,
  config: OcxConfig,
  context: { parentThreadId?: string | null } = {},
): void {
  const admitted = admittedRecovery(req, input, config, context.parentThreadId);
  if (admitted.admitted) {
    discardCachedAgentTaskRecovery(admitted.recovery.cacheKey);
    clearDeferredAgentTaskRecoveryTimeout(admitted.recovery.cacheKey);
  }
}

export function resetAgentTaskRecoveryState(): void {
  resetAgentTaskRecoveryCache();
}

/** Codex replays the original encrypted agent messages after tool calls. Reuse only an admitted cache hit. */
export function restoreCachedEncryptedAgentTasks(
  req: Request, input: unknown, config: OcxConfig,
  context: Pick<AgentTaskRecoveryContext, "parentThreadId" | "requestRecovery"> = {},
): number {
  if (!Array.isArray(input)) return 0;
  const currentEnvelope = findEnvelope(input);
  let restored = 0;
  for (const [itemIndex, item] of input.entries()) {
    if (!item || typeof item !== "object" || item.type !== "agent_message") continue;
    const single = [item];
    // Revalidates caller credentials and the exact supported agent envelope before cache access.
    const admitted = admittedCandidateRecovery(req, single, config, context);
    if (!admitted.admitted) continue;
    const { cacheKey, envelope, requestRecovery: handle } = admitted.recovery;
    const texts = handle && REQUEST_RECOVERIES.get(handle)?.texts;
    const assignment = texts?.get(cacheKey) ?? cachedAgentTaskRecovery(cacheKey);
    if (assignment && injectAssignment(single, envelope, assignment)) {
      texts?.set(cacheKey, assignment);
      restored += 1;
      continue;
    }
    if (
      isStrictChildMessageForParent(single, envelope)
      && currentEnvelope?.itemIndex !== itemIndex
      && hasDeferredAgentTaskRecoveryTimeout(cacheKey)
      && injectUserMessage(single, envelope, deferredTimeoutNotice(envelope.sender))
    ) restored += 1;
  }
  return restored;
}
