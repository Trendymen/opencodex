export function forkBaseVersion(value: unknown): string | null;
export function forkUpdateDecision(
  latest: unknown,
  current: unknown,
  channel?: "latest" | "preview",
): "same" | "proceed" | "unresolved" | "older";
