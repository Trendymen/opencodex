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
  const fileSize = Object.create(null) as Record<string, number>;
  for (const [path, delta] of Object.entries(raw.fileSize)) {
    if (!isPositiveInt(delta)) throw new Error(`invalid fileSize delta for ${path}`);
    fileSize[path] = delta;
  }
  const functionBudgets = Object.create(null) as Record<string, FunctionBudgetDelta>;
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

function parseUpstreamFileSizeCaps(text: string): Record<string, number> {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !isRecord(raw.files)) throw new Error(`invalid ${UPSTREAM_FILE_SIZE_BASELINE}`);
  const files = Object.create(null) as Record<string, number>;
  for (const [path, cap] of Object.entries(raw.files)) {
    if (!isNonNegativeInt(cap)) throw new Error(`invalid fileSize cap in ${UPSTREAM_FILE_SIZE_BASELINE}: ${path}`);
    files[path] = cap;
  }
  return files;
}

function parseUpstreamFunctionCaps(text: string): FunctionBudgets {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error(`invalid ${UPSTREAM_FUNCTION_BUDGET_BASELINE}`);
  const caps = Object.create(null) as FunctionBudgets;
  for (const [id, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || !isNonNegativeInt(entry.lines) || !isNonNegativeInt(entry.branches)) {
      throw new Error(`invalid function cap in ${UPSTREAM_FUNCTION_BUDGET_BASELINE}: ${id}`);
    }
    caps[id] = { lines: entry.lines, branches: entry.branches };
  }
  return caps;
}

function buildEffectiveFileSizeCaps(
  upstreamFiles: Record<string, number>,
  deltas: Record<string, number>,
): Record<string, number> {
  const files = Object.create(null) as Record<string, number>;
  for (const [path, cap] of Object.entries(upstreamFiles)) files[path] = cap;
  for (const [path, delta] of Object.entries(deltas)) {
    if (!Object.hasOwn(upstreamFiles, path)) {
      throw new Error(`${FORK_HOOK_DELTAS_REL} fileSize entry is not in upstream baseline: ${path}`);
    }
    files[path] = upstreamFiles[path]! + delta;
  }
  return files;
}

function buildEffectiveFunctionCaps(
  upstreamCaps: FunctionBudgets,
  deltas: Record<string, FunctionBudgetDelta>,
): FunctionBudgets {
  const effective = Object.create(null) as FunctionBudgets;
  for (const [id, cap] of Object.entries(upstreamCaps)) effective[id] = cap;
  const inheritedSources = new Set<string>();
  for (const [id, entry] of Object.entries(deltas)) {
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
      if (!Object.hasOwn(upstreamCaps, entry.inheritedFrom)) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom target is not in upstream baseline: ${entry.inheritedFrom}`);
      }
      const sourceCap = upstreamCaps[entry.inheritedFrom]!;
      if (id.split("::", 1)[0] !== entry.inheritedFrom.split("::", 1)[0]) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom must be in the same file: ${id}`);
      }
      if (inheritedSources.has(entry.inheritedFrom)) {
        throw new Error(`${FORK_HOOK_DELTAS_REL} inheritedFrom source reused more than once: ${entry.inheritedFrom}`);
      }
      if (!isNonNegativeInt(sourceCap.lines) || !isNonNegativeInt(sourceCap.branches)
        || entry.lines > sourceCap.lines || entry.branches > sourceCap.branches) {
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

export function applyForkFileSizeDeltas(baseline: Baseline, repoRoot: string): Baseline {
  const deltas = loadForkHookDeltas(repoRoot);
  if (!deltas) return baseline;
  const expectedHash = sha256OfText(readFileSync(join(repoRoot, UPSTREAM_FILE_SIZE_BASELINE), "utf8"));
  if (deltas.upstreamBaselines.fileSize !== expectedHash) {
    throw new Error(`${FORK_HOOK_DELTAS_REL} fileSize hash does not match ${UPSTREAM_FILE_SIZE_BASELINE}`);
  }
  return { ...baseline, files: buildEffectiveFileSizeCaps(baseline.files, deltas.fileSize) };
}

export function applyForkFunctionBudgetDeltas(upstreamCaps: FunctionBudgets, repoRoot: string): FunctionBudgets {
  const deltas = loadForkHookDeltas(repoRoot);
  if (!deltas) return upstreamCaps;
  const expectedHash = sha256OfText(readFileSync(join(repoRoot, UPSTREAM_FUNCTION_BUDGET_BASELINE), "utf8"));
  if (deltas.upstreamBaselines.functionBudgets !== expectedHash) {
    throw new Error(`${FORK_HOOK_DELTAS_REL} functionBudgets hash does not match ${UPSTREAM_FUNCTION_BUDGET_BASELINE}`);
  }
  return buildEffectiveFunctionCaps(upstreamCaps, deltas.functionBudgets);
}

function defaultHistoryRevisions(repoRoot: string): Set<string> {
  return new Set(git(repoRoot, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").filter(Boolean).slice(0, 2));
}

function readGitFileIfPresent(repoRoot: string, ref: string, relPath: string): string | undefined {
  if (!git(repoRoot, "ls-tree", "--name-only", ref, "--", relPath)) return undefined;
  return git(repoRoot, "show", `${ref}:${relPath}`);
}

function readDiskFileIfPresent(repoRoot: string, relPath: string): string | undefined {
  const fullPath = join(repoRoot, relPath);
  return existsSync(fullPath) ? readFileSync(fullPath, "utf8") : undefined;
}

function diffEffectiveFileSize(
  priorEffective: Record<string, number>,
  currentEffective: Record<string, number>,
  ref: string,
): string[] {
  const errors: string[] = [];
  for (const [path, cap] of Object.entries(currentEffective)) {
    if (!Object.hasOwn(priorEffective, path) || cap > priorEffective[path]!) {
      errors.push(`${path} effective fileSize cap added or raised since ${ref.slice(0, 12)}`);
    }
  }
  return errors;
}

function diffEffectiveFunctionBudgets(
  priorEffective: FunctionBudgets,
  currentEffective: FunctionBudgets,
  ref: string,
): string[] {
  const errors: string[] = [];
  for (const [id, cap] of Object.entries(currentEffective)) {
    if (!Object.hasOwn(priorEffective, id)
      || cap.lines > priorEffective[id]!.lines
      || cap.branches > priorEffective[id]!.branches) {
      errors.push(`${id} effective functionBudget cap added or raised since ${ref.slice(0, 12)}`);
    }
  }
  return errors;
}

export function checkForkHookDeltasHistory(repoRoot: string, revisions?: Iterable<string>): string[] {
  const current = loadForkHookDeltas(repoRoot);
  const targetRevisions = revisions ?? defaultHistoryRevisions(repoRoot);
  const currentFsText = readDiskFileIfPresent(repoRoot, UPSTREAM_FILE_SIZE_BASELINE);
  const currentFnText = readDiskFileIfPresent(repoRoot, UPSTREAM_FUNCTION_BUDGET_BASELINE);
  const errors: string[] = [];
  let currentEffFs: Record<string, number> | undefined;
  let currentEffFn: FunctionBudgets | undefined;
  if (currentFsText !== undefined) {
    const baseFs = parseUpstreamFileSizeCaps(currentFsText);
    if (current && current.upstreamBaselines.fileSize !== sha256OfText(currentFsText)) {
      errors.push(`${FORK_HOOK_DELTAS_REL} fileSize hash does not match ${UPSTREAM_FILE_SIZE_BASELINE}`);
    } else {
      currentEffFs = current ? buildEffectiveFileSizeCaps(baseFs, current.fileSize) : baseFs;
    }
  }
  if (currentFnText !== undefined) {
    const baseFn = parseUpstreamFunctionCaps(currentFnText);
    if (current && current.upstreamBaselines.functionBudgets !== sha256OfText(currentFnText)) {
      errors.push(`${FORK_HOOK_DELTAS_REL} functionBudgets hash does not match ${UPSTREAM_FUNCTION_BUDGET_BASELINE}`);
    } else {
      currentEffFn = current ? buildEffectiveFunctionCaps(baseFn, current.functionBudgets) : baseFn;
    }
  }
  for (const ref of targetRevisions) {
    const priorText = readGitFileIfPresent(repoRoot, ref, FORK_HOOK_DELTAS_REL);
    if (priorText === undefined) continue;
    const prior = parseForkHookDeltas(priorText);
    const refFsText = readGitFileIfPresent(repoRoot, ref, UPSTREAM_FILE_SIZE_BASELINE);
    const refFnText = readGitFileIfPresent(repoRoot, ref, UPSTREAM_FUNCTION_BUDGET_BASELINE);
    const refFsSynced = refFsText !== undefined && sha256OfText(refFsText) === prior.upstreamBaselines.fileSize;
    const refFnSynced = refFnText !== undefined && sha256OfText(refFnText) === prior.upstreamBaselines.functionBudgets;
    if (!current && (refFsSynced || refFnSynced)) {
      errors.push(`${FORK_HOOK_DELTAS_REL} removed after synced baseline ${ref.slice(0, 12)}`);
    }
    if (refFsSynced && currentEffFs) {
      const priorEffFs = buildEffectiveFileSizeCaps(parseUpstreamFileSizeCaps(refFsText), prior.fileSize);
      errors.push(...diffEffectiveFileSize(priorEffFs, currentEffFs, ref));
    }
    if (refFnSynced && currentEffFn) {
      const priorEffFn = buildEffectiveFunctionCaps(parseUpstreamFunctionCaps(refFnText), prior.functionBudgets);
      errors.push(...diffEffectiveFunctionBudgets(priorEffFn, currentEffFn, ref));
    }
  }
  return errors;
}
