import type { RequestLogContext } from "../server/request-log";
import { upstreamErrorIsLocal } from "../server/request-log-failure-detail";
import { snapshotTerminalClassifierState } from "../server/request-log-terminal-status";

const RAW_TERMINAL_LOG_FIELDS = [
  "observedTerminalStatus", "terminalHttpStatus", "terminalErrorCode", "terminalIncompleteReason",
  "committedIncompleteReason", "terminalResetAt", "upstreamError", "upstreamErrorCode", "upstreamErrorType", "failureDetail",
] as const;

export function createRawTerminalRollbackTracker(logCtx: RequestLogContext): {
  onBeforeLog(rawTransition?: "terminal" | "successor"): () => void;
} {
  const context = logCtx as unknown as Record<string, unknown>;
  let resetRawTerminal: (() => void) | undefined;
  return {
    onBeforeLog(rawTransition?: "terminal" | "successor"): () => void {
      if (rawTransition === "successor") {
        if (!upstreamErrorIsLocal(logCtx) && logCtx.terminalSource !== "synthetic" && logCtx.localTerminalReason === undefined) {
          resetRawTerminal?.();
        }
        resetRawTerminal = undefined;
      }
      if (rawTransition !== "terminal") return () => {};
      const before = RAW_TERMINAL_LOG_FIELDS.map(field => context[field]);
      const classifier = snapshotTerminalClassifierState(logCtx);
      return () => {
        const after = RAW_TERMINAL_LOG_FIELDS.map(field => context[field]);
        const resetClassifier = classifier();
        resetRawTerminal = () => {
          RAW_TERMINAL_LOG_FIELDS.forEach((field, index) => {
            if (Object.is(before[index], after[index]) || !Object.is(context[field], after[index])) return;
            if (before[index] === undefined) delete context[field];
            else context[field] = before[index];
          });
          resetClassifier();
        };
      };
    },
  };
}
