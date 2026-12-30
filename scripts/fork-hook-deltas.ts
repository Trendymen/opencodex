import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Baseline } from "./file-size-ratchet";
import { git } from "./lib/quality-sources";

export const FORK_HOOK_DELTAS_REL = "scripts/fork-hook-deltas.json";
const UPSTREAM_FILE_SIZE_BASELINE = "tests/fixtures/file-size-baseline.json";
const UPSTREAM_FUNCTION_BUDGET_BASELINE = "tests/fixtures/function-budget-baseline.json";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FUNCTION_LIMITS = { lines: 200, branches: 40 };

type FunctionMetrics = { lines: number; branches: number };
type FunctionBudgets = Record<string, FunctionMetrics>;

type RetiredFunctionDelta = { retired: true };
type InheritedFunctionDelta = { inheritedFrom: string; lines: number; branches: number };
type AdjustedFunctionDelta = { linesDelta?: number; branchesDelta?: number };
type FunctionBudgetDelta = RetiredFunctionDelta | InheritedFunctionDelta | AdjustedFunctionDelta;

type ForkHookDeltas = {
  version: 1;
  upstreamBaselines: {
    fileSize: string;
    functionBudgets: string;
  };
  fileSize: Record<string, number>;
  functionBudgets: Record<string, FunctionBudgetDelta>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOversizedFunction(metrics: FunctionMetrics): boolean {
  return metrics.lines > FUNCTION_LIMITS.lines || metrics.branches > FUNCTION_LIMITS.branches;
}

function sha256OfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function validateFunctionDeltaEntry(id: string, entry: unknown): FunctionBudgetDelta {
  if (!isRecord(entry)) throw new Error(`invalid fork function delta for ${id}`);
  const keys = Object.keys(entry);
  if (entry.retired === true) {
    if (keys.length !== 1) throw new Error(`invalid retired fork function delta for ${id}`);
    return { retired: true };
  }
  if (typeof entry.inheritedFrom === "string") {
    if (keys.length !== 3 || !entry.inheritedFrom || !isNonNegativeInt(entry.lines) || !isNonNegativeInt(entry.branches)) {
      throw new Error(`invalid inherited fork function delta for ${id}`);
    }
    if (!isOversizedFunction({ lines: entry.lines, branches: entry.branches })) {
      throw new Error(`inherited fork function delta must be oversized: ${id}`);
    }
    return { inheritedFrom: entry.inheritedFrom, lines: entry.lines, branches: entry.branches };
  }
  const hasLines = Object.hasOwn(entry, "linesDelta");
  const hasBranches = Object.hasOwn(entry, "branchesDelta");
  if ((!hasLines && !hasBranches) || keys.some(key => key !== "linesDelta" && key !== "branchesDelta")) {
    throw new Error(`invalid fork function delta fields for ${id}`);
  }
  if (hasLines && (typeof entry.linesDelta !== "number" || !Number.isSafeInteger(entry.linesDelta))) {
    throw new Error(`invalid linesDelta for ${id}`);
  }
  if (hasBranches && (typeof entry.branchesDelta !== "number" || !Number.isSafeInteger(entry.branchesDelta))) {
    throw new Error(`invalid branchesDelta for ${id}`);
  }
  return {
    ...(hasLines ? { linesDelta: entry.linesDelta as number } : {}),
    ...(hasBranches ? { branchesDelta: entry.branchesDelta as number } : {}),
  };
}

function parseForkHookDeltas(text: string): ForkHookDeltas {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.upstreamBaselines)
    || !isRecord(raw.fileSize) || !isRecord(raw.functionBudgets)) {
    throw new Error(`invalid ${FORK_HOOK_DELTAS_REL} schema`);
  }
  const fileSizeHash = raw.upstreamBaselines.fileSize;
  const fnHash = raw.upstreamBaselines.functionBudgets;
  if (typeof fileSizeHash !== "string" || !SHA256_HEX.test(fileSizeHash)
    || typeof fnHash !== "string" || !SHA256_HEX.test(fnHash)) {
    throw new Error(`invalid upstreamBaselines hashes in ${FORK_HOOK_DELTAS_REL}`);
  }
  const fileSize: Record<string, number> = {};
  for (const [path, delta] of Object.entries(raw.fileSize)) {
    if (!isPositiveInt(delta)) throw new Error(`invalid fileSize delta for ${path}`);
    fileSize[path] = delta;
  }
  const functionBudgets: Record<string, FunctionBudgetDelta> = {};
  for (const [id, entry] of Object.entries(raw.functionBudgets)) {
    functionBudgets[id] = validateFunctionDeltaEntry(id, entry);
  }
  return {
    version: 1,
    upstreamBaselines: { fileSize: fileSizeHash, functionBudgets: fnHash },
    fileSize,
    functionBudgets,
  };
}

function loadForkHookDeltas(repoRoot: string): ForkHookDeltas | null {
  const path = join(repoRoot, FORK_HOOK_DELTAS_REL);
  if (!existsSync(path)) return null;
  return parseForkHookDeltas(readFileSync(path, "utf8"));
}

export function applyForkFileSizeDeltas(baseline: Baseline, repoRoot: string): Baseline {
  const deltas = loadForkHookDeltas(repoRoot);
  if (!deltas) return baseline;
  const expectedHash = sha256OfText(readFileSync(join(repoRoot, UPSTREAM_FILE_SIZE_BASELINE), "utf8"));
  if (deltas.upstreamBaselines.fileSize !== expectedHash) {
    throw new Error(`${FORK_HOOK_DELTAS_REL} fileSize hash does not match ${UPSTREAM_FILE_SIZE_BASELINE}`);
  }
  const files = { ...baseline.files };
  for (const [path, delta] of Object.entries(deltas.fileSize)) {
    if (!Object.hasOwn(baseline.files, path)) {
      throw new Error(`${FORK_HOOK_DELTAS_REL} fileSize entry is not in upstream baseline: ${path}`);
    }
    files[path] = baseline.files[path]! + delta;
  }
  return { ...baseline, files };
}

export function applyForkFunctionBudgetDeltas(upstreamCaps: FunctionBudgets, repoRoot: string): FunctionBudgets {
  const deltas = loadForkHookDeltas(repoRoot);
  if (!deltas) return upstreamCaps;
  const expectedHash = sha256OfText(readFileSync(join(repoRoot, UPSTREAM_FUNCTION_BUDGET_BASELINE), "utf8"));
  if (deltas.upstreamBaselines.functionBudgets !== expectedHash) {
    throw new Error(`${FORK_HOOK_DELTAS_REL} functionBudgets hash does not match ${UPSTREAM_FUNCTION_BUDGET_BASELINE}`);
  }
  const effective: FunctionBudgets = { ...upstreamCaps };
  const inheritedSources = new Set<string>();
  for (const [id, entry] of Object.entries(deltas.functionBudgets)) {
    if ("retired" in entry) {
      if (!Object.hasOwn(upstreamCaps, id)) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} retired function is not in upstream baseline: ${id}`);
      }
      delete effective[id];
      continue;
    }
    if ("inheritedFrom" in entry) {
      if (Object.hasOwn(upstreamCaps, id)) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inherited function already exists in upstream baseline: ${id}`);
      }
      const sourceCap = upstreamCaps[entry.inheritedFrom];
      if (!sourceCap) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom target is not in upstream baseline: ${entry.inheritedFrom}`);
      }
      if (id.split("::", 1)[0] !== entry.inheritedFrom.split("::", 1)[0]) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom must be in the same file: ${id}`);
      }
      if (inheritedSources.has(entry.inheritedFrom)) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom source reused more than once: ${entry.inheritedFrom}`);
      }
      if (entry.lines > sourceCap.lines || entry.branches > sourceCap.branches) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inherited budget exceeds source cap: ${id}`);
      }
      inheritedSources.add(entry.inheritedFrom);
      effective[id] = { lines: entry.lines, branches: entry.branches };
      continue;
    }
    if (!Object.hasOwn(upstreamCaps, id)) {
      throw new Error(`${FORK_HOOK_DELTAS_REL} function delta is not in upstream baseline: ${id}`);
    }
    const base = upstreamCaps[id]!;
    const lines = base.lines + (entry.linesDelta ?? 0);
    const branches = base.branches + (entry.branchesDelta ?? 0);
    if (lines < 0 || branches < 0 || !isOversizedFunction({ lines, branches })) {
      throw new Error(`${FORK_HOOK_DELTAS_REL} produced invalid budget for ${id}`);
    }
    effective[id] = { lines, branches };
  }
  return effective;
}

function isTighteningFunctionDelta(entry: FunctionBudgetDelta): boolean {
  return "retired" in entry || (!("inheritedFrom" in entry) && ((entry.linesDelta ?? 0) < 0 || (entry.branchesDelta ?? 0) < 0));
}

function compareFunctionDeltaRegression(
  prev: FunctionBudgetDelta | undefined,
  next: FunctionBudgetDelta,
): boolean {
  if (!prev) return !("retired" in next);
  if ("retired" in next) return false;
  if ("retired" in prev) return true;
  if ("inheritedFrom" in next || "inheritedFrom" in prev) {
    if (!("inheritedFrom" in next) || !("inheritedFrom" in prev)) return true;
    return next.inheritedFrom !== prev.inheritedFrom || next.lines > prev.lines || next.branches > prev.branches;
  }
  return (next.linesDelta ?? 0) > (prev.linesDelta ?? 0) || (next.branchesDelta ?? 0) > (prev.branchesDelta ?? 0);
}

function defaultHistoryRevisions(repoRoot: string): Set<string> {
  return new Set(git(repoRoot, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").filter(Boolean).slice(0, 2));
}

function currentUpstreamHash(repoRoot: string, relPath: string): string | undefined {
  const fullPath = join(repoRoot, relPath);
  return existsSync(fullPath) ? sha256OfText(readFileSync(fullPath, "utf8")) : undefined;
}

export function checkForkHookDeltasHistory(repoRoot: string, revisions?: Iterable<string>): string[] {
  const current = loadForkHookDeltas(repoRoot);
  const targetRevisions = revisions ?? defaultHistoryRevisions(repoRoot);
  const fileSizeHash = currentUpstreamHash(repoRoot, UPSTREAM_FILE_SIZE_BASELINE);
  const fnHash = currentUpstreamHash(repoRoot, UPSTREAM_FUNCTION_BUDGET_BASELINE);
  const errors: string[] = [];
  for (const ref of targetRevisions) {
    if (!git(repoRoot, "ls-tree", "--name-only", ref, "--", FORK_HOOK_DELTAS_REL)) continue;
    const prior = parseForkHookDeltas(git(repoRoot, "show", `${ref}:${FORK_HOOK_DELTAS_REL}`));
    if (!current) {
      if ((fileSizeHash && prior.upstreamBaselines.fileSize === fileSizeHash)
        || (fnHash && prior.upstreamBaselines.functionBudgets === fnHash)) {
        errors.push(`${FORK_HOOK_DELTAS_REL} removed under unchanged upstream baseline since ${ref.slice(0, 12)}`);
      }
      continue;
    }
    if (prior.upstreamBaselines.fileSize === current.upstreamBaselines.fileSize) {
      for (const [path, delta] of Object.entries(current.fileSize)) {
        const old = prior.fileSize[path];
        if (old === undefined || delta > old) {
          errors.push(`${path} fork fileSize delta added or raised since ${ref.slice(0, 12)}`);
        }
      }
    }
    if (prior.upstreamBaselines.functionBudgets === current.upstreamBaselines.functionBudgets) {
      for (const [id, entry] of Object.entries(current.functionBudgets)) {
        if (compareFunctionDeltaRegression(prior.functionBudgets[id], entry)) {
          errors.push(`${id} fork functionBudget delta added or raised since ${ref.slice(0, 12)}`);
        }
      }
      for (const [id, prev] of Object.entries(prior.functionBudgets)) {
        if (!Object.hasOwn(current.functionBudgets, id) && isTighteningFunctionDelta(prev)) {
          errors.push(`${id} fork functionBudget tightening delta removed since ${ref.slice(0, 12)}`);
        }
      }
    }
  }
  return errors;
}
