import type { SseBlockRewrite } from "../server/sse-payload-rewrite";
import { CodexPrivateCredentialProtectionError } from "./codex-passthrough-secrets";

export function observeRelayClientBytes(
  onClientChunk: ((chunk: Uint8Array) => void) | undefined,
  value: Uint8Array,
): void {
  if (!onClientChunk) return;
  try { onClientChunk(value); } catch { /* diagnostics must not break relaying */ }
}

export function formatRewrittenTailBlocks(activeRewrite: SseBlockRewrite, tail: string): string {
  const rewritten = tail.length > 0 ? activeRewrite(tail) : [];
  const flushed = activeRewrite.flush?.() ?? [];
  const delimiter = tail.includes("\r\n") ? "\r\n\r\n" : "\n\n";
  const rewrittenText = rewritten.join(delimiter);
  const flushedText = flushed.map(block => block + delimiter).join("");
  return rewrittenText + (rewrittenText && flushedText ? delimiter : "") + flushedText;
}

export function shouldForwardRawRelayError(error: unknown, synthesizeTerminalFailure: boolean): boolean {
  return !synthesizeTerminalFailure || error instanceof CodexPrivateCredentialProtectionError;
}

export function deliverRawRelayError(args: {
  controllerRef: ReadableStreamDefaultController<Uint8Array> | null;
  canDeliver: () => boolean;
  sawTerminal: () => boolean;
  error: unknown;
  finishInspection?: () => void;
}): { deliveryFallbackSent: boolean; syntheticFailed: boolean } {
  if (args.finishInspection) {
    try { args.finishInspection(); } catch { /* preserve the read failure */ }
  }
  const delivered = args.canDeliver();
  if (delivered) {
    try { args.controllerRef?.error(args.error); } catch { /* client already gone */ }
  }
  return {
    deliveryFallbackSent: delivered || args.finishInspection !== undefined,
    syntheticFailed: (delivered || args.finishInspection !== undefined) && !args.sawTerminal(),
  };
}
