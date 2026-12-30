import { isBackendTaskCiphertext } from "../lib/agent-task-ciphertext";
import { structurallyValidFernetTokens, textWithoutCiphertext } from "../server/responses/encrypted-payload";

const STRICT_NEW_TASK_HEADER = /^Message Type[ \t]*:[ \t]*NEW_TASK[ \t]*\r?\nTask name[ \t]*:[ \t]*(\S+)[ \t]*\r?\nSender[ \t]*:[ \t]*(\S+)[ \t]*\r?\nPayload[ \t]*:[ \t]*(?:\r?\n)?$/;

function currentAgentMessage(input: unknown): Record<string, unknown> | null {
  if (!Array.isArray(input)) return null;
  let index = input.length - 1;
  while (index >= 0) {
    const item = input[index];
    const type = item && typeof item === "object" ? (item as { type?: unknown }).type : undefined;
    if (type !== "compaction_trigger" && type !== "additional_tools" && type !== "configuration_update") break;
    index -= 1;
  }
  const item = input[index];
  return item && typeof item === "object" && (item as { type?: unknown }).type === "agent_message"
    ? item as Record<string, unknown>
    : null;
}

/** Accept only the strict codex-rs NEW_TASK shape eligible for opt-in backend recovery. */
export function strictBackendEncryptedAgentTaskContentPart(input: unknown): object | null {
  const item = currentAgentMessage(input);
  if (!item || typeof item.author !== "string" || typeof item.recipient !== "string") return null;
  const content = item.content;
  if (!Array.isArray(content) || content.length !== 2) return null;

  const header = content[0] as { type?: unknown; text?: unknown } | null;
  const encrypted = content[1] as { type?: unknown; encrypted_content?: unknown } | null;
  if (
    !header
    || (header.type !== "input_text" && header.type !== "text")
    || typeof header.text !== "string"
    || !encrypted
    || encrypted.type !== "encrypted_content"
    || typeof encrypted.encrypted_content !== "string"
    || !isBackendTaskCiphertext(encrypted.encrypted_content)
    || structurallyValidFernetTokens(encrypted.encrypted_content).length > 0
  ) return null;

  const match = STRICT_NEW_TASK_HEADER.exec(header.text);
  return match && match[1] === item.recipient && match[2] === item.author ? encrypted : null;
}

export function hasStrictBackendEncryptedAgentTask(input: unknown): boolean {
  return strictBackendEncryptedAgentTaskContentPart(input) !== null;
}

/** Rewrite function_call argument strings containing undecryptable backend task ciphertext. */
export function stripToolCallCiphertextArgumentsInPlace(input: unknown): number {
  if (!Array.isArray(input)) return 0;
  let repaired = 0;
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.type !== "function_call") continue;
    const args: unknown = record.arguments;
    if (typeof args === "string") {
      const replaced = textWithoutCiphertext(args);
      if (replaced === args) continue;
      input[index] = { ...record, arguments: replaced };
      repaired += 1;
      continue;
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) continue;
    const argsRecord = args as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(argsRecord)) {
      if (typeof value === "string") {
        const replaced = textWithoutCiphertext(value);
        if (replaced !== value) {
          next[key] = replaced;
          changed = true;
          continue;
        }
      }
      next[key] = value;
    }
    if (!changed) continue;
    input[index] = { ...record, arguments: next };
    repaired += 1;
  }
  return repaired;
}
