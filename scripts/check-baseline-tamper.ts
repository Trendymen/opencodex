import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseFiles, git, resolveCommit, workingPaths } from "./lib/repo-snapshot";

export const RATCHETS_FILE = "scripts/ratchets.json";
export const RATCHET_POLICY = {
  "test-files-total": "advisory",
  "test-lines-total": "advisory",
  "test-files-over-800": "hard",
  "test-files-over-1000": "hard",
  "prod-files-over-500-sloc": "hard",
  "prod-comment-lines-total": "advisory",
  "repo-comment-lines-total": "advisory",
  "prod-comment-blocks-over-4-lines": "hard",
  "bare-issue-ref-comments": "hard",
  "wave-archaeology-and-permission-slip-comments": "hard",
  "ascii-divider-comments": "hard",
  "prod-as-any": "hard",
  "suppression-without-reason": "hard",
  "arch-exceptions-total": "hard",
} as const satisfies Record<string, "advisory" | "hard">;
type RatchetName = keyof typeof RATCHET_POLICY;
export const RATCHET_NAMES = Object.keys(RATCHET_POLICY) as readonly RatchetName[];

const FILE_SIZE_BASELINE = "tests/fixtures/file-size-baseline.json";
const FUNCTION_BUDGET_BASELINE = "tests/fixtures/function-budget-baseline.json";
const FORK_HOOK_DELTAS = "scripts/fork-hook-deltas.json";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FUNCTION_LIMITS = { lines: 200, branches: 40 };
const SURFACES = ["prod", "scripts", "tests", "rust", "css", "other"] as const;
type Surface = (typeof SURFACES)[number];
const ENFORCED_SURFACE_CAPS: Record<Surface, number> = {
  prod: 500,
  scripts: 600,
  tests: 800,
  rust: 1000,
  css: 800,
  other: 2000,
};
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".mts", ".cts"]);

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function surfaceFor(rawPath: string): Surface {
  const path = normalizePath(rawPath);
  const ext = extname(path);
  if (ext === ".rs") return "rust";
  if ((path.startsWith("src/") || path.startsWith("gui/src/")) && CODE_EXTENSIONS.has(ext)) return "prod";
  if (path.startsWith("gui/src/") && ext === ".css") return "css";
  if ((path.startsWith("scripts/") || path.startsWith(".github/scripts/")) && CODE_EXTENSIONS.has(ext)) return "scripts";
  if ((path.startsWith("tests/") || path.startsWith("gui/tests/")) && CODE_EXTENSIONS.has(ext)) return "tests";
  return "other";
}

function isBaseline(path: string): boolean {
  return path === "scripts/arch/exceptions.json" || path === "scripts/arch/source-oracle-allowlist.json" ||
    path === FORK_HOOK_DELTAS ||
    (!path.startsWith("devlog/") && /(?:^|[/_.-])(?:baselines?|ratchets?)(?:[/._-].*)?\.json$/i.test(path));
}

type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

function parse(text: string, path: string): Value {
  let value: Value;
  try {
    value = JSON.parse(text, (_, item) => {
      if (typeof item === "number" && (!Number.isFinite(item) || Math.abs(item) > Number.MAX_SAFE_INTEGER)) {
        throw new Error("Invalid numeric limit");
      }
      return item;
    });
  } catch {
    throw new Error("Invalid baseline JSON in " + path);
  }
  if (value === null || typeof value !== "object") throw new Error("Expected an object or array in " + path);
  return value;
}

export function validateRatchets(value: Value): { version: 1; ratchets: Record<RatchetName, number> } {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1 ||
      Object.keys(value).length !== 2 || !value.ratchets || typeof value.ratchets !== "object" ||
      Array.isArray(value.ratchets)) {
    throw new Error(`Invalid ${RATCHETS_FILE}: expected { version: 1, ratchets: { ... } }`);
  }
  const counts = value.ratchets;
  for (const name of RATCHET_NAMES) {
    const count = counts[name];
    if (!Object.hasOwn(counts, name) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid ${RATCHETS_FILE}: missing or invalid ratchet "${name}"`);
    }
  }
  if (Object.keys(counts).length !== RATCHET_NAMES.length) throw new Error(`Unknown ratchet in ${RATCHETS_FILE}`);
  return { version: 1, ratchets: counts as Record<RatchetName, number> };
}

function checkRatchetCaps(prior: Value | undefined, after: Value): void {
  const next = validateRatchets(after).ratchets;
  if (prior === undefined) return;
  const previous = validateRatchets(prior).ratchets;
  for (const name of RATCHET_NAMES) {
    if (RATCHET_POLICY[name] !== "advisory" && next[name] > previous[name]) {
      throw new Error(`${RATCHETS_FILE}.ratchets.${name} increased from ${previous[name]} to ${next[name]}`);
    }
  }
}

function fileCaps(value: Value): Record<string, number> {
  const files = value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "files")
    ? value.files
    : undefined;
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Expected numeric file-size caps");
  const caps = Object.create(null) as Record<string, number>;
  for (const [name, cap] of Object.entries(files)) {
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw new Error("Expected numeric file-size caps");
    caps[name] = cap;
  }
  return caps;
}

function isV2(value: Value): value is { [key: string]: Value } {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.hasOwn(value, "version") && value.version === 2;
}

function v2Caps(value: Value): Record<Surface, number> | undefined {
  if (!isV2(value) || !Object.hasOwn(value, "caps")) return undefined;
  const caps = value.caps;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return undefined;
  const result = Object.create(null) as Record<Surface, number>;
  for (const surface of SURFACES) {
    if (!Object.hasOwn(caps, surface)) return undefined;
    const cap = caps[surface];
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) return undefined;
    result[surface] = cap;
  }
  return result;
}

function exemptPaths(value: Value): Set<string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "exempt")) return undefined;
  const exempt = value.exempt;
  if (!Array.isArray(exempt)) return undefined;
  const paths = new Set<string>();
  for (const entry of exempt) {
    if (typeof entry !== "string") return undefined;
    paths.add(normalizePath(entry));
  }
  return paths;
}

function canRetireFileCap(
  name: string,
  priorCap: number,
  priorCaps: Record<Surface, number> | undefined,
  afterCaps: Record<Surface, number> | undefined,
  afterExempt: Set<string> | undefined,
): boolean {
  if (!priorCaps || !afterCaps || !afterExempt) return false;
  const normalized = normalizePath(name);
  if (afterExempt.has(normalized)) return false;
  const surface = surfaceFor(normalized);
  return priorCap > Math.max(ENFORCED_SURFACE_CAPS[surface], priorCaps[surface], afterCaps[surface]);
}

function checkFileSizeRetirements(prior: Value | undefined, after: Value, inventory: Set<string>): void {
  const files = fileCaps(after);
  if (prior === undefined) return;
  const priorFiles = fileCaps(prior);
  const priorCaps = v2Caps(prior);
  const afterCaps = v2Caps(after);
  const afterExempt = exemptPaths(after);
  for (const [name, priorCap] of Object.entries(priorFiles)) {
    if (Object.hasOwn(files, name)) continue;
    if (!inventory.has(name) && !inventory.has(normalizePath(name))) continue;
    if (!canRetireFileCap(name, priorCap, priorCaps, afterCaps, afterExempt)) {
      throw new Error("Removed live file-size cap: " + name);
    }
  }
}

type ForkFnDelta =
  | { retired: true }
  | { inheritedFrom: string; lines: number; branches: number }
  | { linesDelta?: number; branchesDelta?: number };
type ForkDeltasDoc = {
  upstreamBaselines: { fileSize: string; functionBudgets: string };
  fileSize: Record<string, number>;
  functionBudgets: Record<string, ForkFnDelta>;
};

function isObjectValue(value: Value | undefined): value is { [key: string]: Value } {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
}

function parseForkFnDelta(id: string, entry: Value): ForkFnDelta {
  if (!isObjectValue(entry)) throw new Error(`${FORK_HOOK_DELTAS}: invalid function delta for ${id}`);
  const keys = Object.keys(entry);
  if (entry.retired === true) {
    if (keys.length !== 1) throw new Error(`${FORK_HOOK_DELTAS}: invalid retired delta for ${id}`);
    return { retired: true };
  }
  if (typeof entry.inheritedFrom === "string") {
    const { inheritedFrom, lines, branches } = entry;
    const validNums = typeof lines === "number" && Number.isSafeInteger(lines) && lines >= 0
      && typeof branches === "number" && Number.isSafeInteger(branches) && branches >= 0;
    if (keys.length !== 3 || !inheritedFrom || !validNums
      || (lines <= FUNCTION_LIMITS.lines && branches <= FUNCTION_LIMITS.branches)) {
      throw new Error(`${FORK_HOOK_DELTAS}: invalid inherited delta for ${id}`);
    }
    return { inheritedFrom, lines, branches };
  }
  const hasLines = Object.hasOwn(entry, "linesDelta");
  const hasBranches = Object.hasOwn(entry, "branchesDelta");
  if ((!hasLines && !hasBranches) || keys.some(k => k !== "linesDelta" && k !== "branchesDelta")) {
    throw new Error(`${FORK_HOOK_DELTAS}: invalid delta fields for ${id}`);
  }
  if (hasLines && (typeof entry.linesDelta !== "number" || !Number.isSafeInteger(entry.linesDelta))) {
    throw new Error(`${FORK_HOOK_DELTAS}: invalid linesDelta for ${id}`);
  }
  if (hasBranches && (typeof entry.branchesDelta !== "number" || !Number.isSafeInteger(entry.branchesDelta))) {
    throw new Error(`${FORK_HOOK_DELTAS}: invalid branchesDelta for ${id}`);
  }
  return {
    ...(hasLines ? { linesDelta: entry.linesDelta as number } : {}),
    ...(hasBranches ? { branchesDelta: entry.branchesDelta as number } : {}),
  };
}

function parseForkDeltasDoc(value: Value): ForkDeltasDoc {
  if (!isObjectValue(value) || value.version !== 1 || !isObjectValue(value.upstreamBaselines)
    || !isObjectValue(value.fileSize) || !isObjectValue(value.functionBudgets)) {
    throw new Error(`Invalid ${FORK_HOOK_DELTAS} schema`);
  }
  const { fileSize: fsHash, functionBudgets: fnHash } = value.upstreamBaselines;
  if (typeof fsHash !== "string" || !SHA256_HEX.test(fsHash)
    || typeof fnHash !== "string" || !SHA256_HEX.test(fnHash)) {
    throw new Error(`Invalid upstreamBaselines hashes in ${FORK_HOOK_DELTAS}`);
  }
  const fileSize = Object.create(null) as Record<string, number>;
  for (const [name, delta] of Object.entries(value.fileSize)) {
    if (typeof delta !== "number" || !Number.isSafeInteger(delta) || delta <= 0) {
      throw new Error(`${FORK_HOOK_DELTAS}: invalid fileSize delta for ${name}`);
    }
    fileSize[name] = delta;
  }
  const functionBudgets = Object.create(null) as Record<string, ForkFnDelta>;
  for (const [id, entry] of Object.entries(value.functionBudgets)) {
    functionBudgets[id] = parseForkFnDelta(id, entry);
  }
  return { upstreamBaselines: { fileSize: fsHash, functionBudgets: fnHash }, fileSize, functionBudgets };
}

type FnCap = { lines: number; branches: number };

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseUpstreamFnCaps(text: string): Record<string, FnCap> {
  const raw = parse(text, FUNCTION_BUDGET_BASELINE);
  if (!isObjectValue(raw)) throw new Error(`Invalid ${FUNCTION_BUDGET_BASELINE}`);
  const caps = Object.create(null) as Record<string, FnCap>;
  for (const [id, entry] of Object.entries(raw)) {
    if (!isObjectValue(entry)
      || typeof entry.lines !== "number" || !Number.isSafeInteger(entry.lines) || entry.lines < 0
      || typeof entry.branches !== "number" || !Number.isSafeInteger(entry.branches) || entry.branches < 0) {
      throw new Error(`Invalid function cap in ${FUNCTION_BUDGET_BASELINE}: ${id}`);
    }
    caps[id] = { lines: entry.lines, branches: entry.branches };
  }
  return caps;
}

function buildEffectiveForkFiles(doc: ForkDeltasDoc, fsText: string): Record<string, number> {
  if (doc.upstreamBaselines.fileSize !== sha256Text(fsText)) {
    throw new Error(`${FORK_HOOK_DELTAS}: fileSize hash mismatch against ${FILE_SIZE_BASELINE}`);
  }
  const upstreamFiles = fileCaps(parse(fsText, FILE_SIZE_BASELINE));
  const effective = Object.create(null) as Record<string, number>;
  for (const [name, cap] of Object.entries(upstreamFiles)) effective[name] = cap;
  for (const [name, delta] of Object.entries(doc.fileSize)) {
    if (!Object.hasOwn(upstreamFiles, name)) {
      throw new Error(`${FORK_HOOK_DELTAS}: fileSize entry missing from upstream baseline: ${name}`);
    }
    effective[name] = upstreamFiles[name]! + delta;
  }
  return effective;
}

function buildEffectiveForkFns(doc: ForkDeltasDoc, fnText: string): Record<string, FnCap> {
  if (doc.upstreamBaselines.functionBudgets !== sha256Text(fnText)) {
    throw new Error(`${FORK_HOOK_DELTAS}: functionBudgets hash mismatch against ${FUNCTION_BUDGET_BASELINE}`);
  }
  const upstreamFns = parseUpstreamFnCaps(fnText);
  const effective = Object.create(null) as Record<string, FnCap>;
  for (const [id, cap] of Object.entries(upstreamFns)) effective[id] = cap;
  const inheritedSources = new Set<string>();
  for (const [id, entry] of Object.entries(doc.functionBudgets)) {
    if ("retired" in entry) {
      if (!Object.hasOwn(upstreamFns, id)) throw new Error(`${FORK_HOOK_DELTAS}: retired entry not in upstream: ${id}`);
      delete effective[id];
      continue;
    }
    if ("inheritedFrom" in entry) {
      if (Object.hasOwn(upstreamFns, id) || id.split("::", 1)[0] !== entry.inheritedFrom.split("::", 1)[0]
        || inheritedSources.has(entry.inheritedFrom) || !Object.hasOwn(upstreamFns, entry.inheritedFrom)) {
        throw new Error(`${FORK_HOOK_DELTAS}: invalid inheritedFrom target for ${id}`);
      }
      const source = upstreamFns[entry.inheritedFrom]!;
      if (entry.lines > source.lines || entry.branches > source.branches) {
        throw new Error(`${FORK_HOOK_DELTAS}: inheritedFrom exceeds source cap: ${id}`);
      }
      inheritedSources.add(entry.inheritedFrom);
      effective[id] = { lines: entry.lines, branches: entry.branches };
      continue;
    }
    if (!Object.hasOwn(upstreamFns, id)) {
      throw new Error(`${FORK_HOOK_DELTAS}: function delta missing from upstream baseline: ${id}`);
    }
    const base = upstreamFns[id]!;
    const lines = base.lines + (entry.linesDelta ?? 0);
    const branches = base.branches + (entry.branchesDelta ?? 0);
    if (lines < 0 || branches < 0 || (lines <= FUNCTION_LIMITS.lines && branches <= FUNCTION_LIMITS.branches)) {
      throw new Error(`${FORK_HOOK_DELTAS}: invalid effective budget for ${id}`);
    }
    effective[id] = { lines, branches };
  }
  return effective;
}

function isForkFnRegression(prev: ForkFnDelta | undefined, next: ForkFnDelta): boolean {
  if (!prev) return !("retired" in next);
  if ("retired" in next) return false;
  if ("retired" in prev) return true;
  if ("inheritedFrom" in next || "inheritedFrom" in prev) {
    if (!("inheritedFrom" in next) || !("inheritedFrom" in prev)) return true;
    return next.inheritedFrom !== prev.inheritedFrom || next.lines > prev.lines || next.branches > prev.branches;
  }
  return (next.linesDelta ?? 0) > (prev.linesDelta ?? 0) || (next.branchesDelta ?? 0) > (prev.branchesDelta ?? 0);
}

function checkForkHookDeltasTamper(
  prior: Value | undefined,
  after: Value,
  root: string,
  before: Map<string, string>,
): void {
  const next = parseForkDeltasDoc(after);
  const fsPath = join(root, FILE_SIZE_BASELINE);
  const fnPath = join(root, FUNCTION_BUDGET_BASELINE);
  const afterEffFiles = existsSync(fsPath) ? buildEffectiveForkFiles(next, readFileSync(fsPath, "utf8")) : undefined;
  const afterEffFns = existsSync(fnPath) ? buildEffectiveForkFns(next, readFileSync(fnPath, "utf8")) : undefined;
  if (prior === undefined) return;
  const previous = parseForkDeltasDoc(prior);
  const baseFsText = before.get(FILE_SIZE_BASELINE);
  if (afterEffFiles && baseFsText !== undefined && sha256Text(baseFsText) === previous.upstreamBaselines.fileSize) {
    const priorEffFiles = buildEffectiveForkFiles(previous, baseFsText);
    for (const [name, cap] of Object.entries(afterEffFiles)) {
      if (!Object.hasOwn(priorEffFiles, name) || cap > priorEffFiles[name]!) {
        throw new Error(`${FORK_HOOK_DELTAS}.fileSize.${name} effective cap added or increased`);
      }
    }
  } else if (baseFsText === undefined && previous.upstreamBaselines.fileSize === next.upstreamBaselines.fileSize) {
    for (const [name, delta] of Object.entries(next.fileSize)) {
      if (!Object.hasOwn(previous.fileSize, name) || delta > previous.fileSize[name]!) {
        throw new Error(`${FORK_HOOK_DELTAS}.fileSize.${name} added or increased`);
      }
    }
  }
  const baseFnText = before.get(FUNCTION_BUDGET_BASELINE);
  if (afterEffFns && baseFnText !== undefined && sha256Text(baseFnText) === previous.upstreamBaselines.functionBudgets) {
    const priorEffFns = buildEffectiveForkFns(previous, baseFnText);
    for (const [id, cap] of Object.entries(afterEffFns)) {
      if (!Object.hasOwn(priorEffFns, id) || cap.lines > priorEffFns[id]!.lines || cap.branches > priorEffFns[id]!.branches) {
        throw new Error(`${FORK_HOOK_DELTAS}.functionBudgets.${id} effective cap added or increased`);
      }
    }
  } else if (baseFnText === undefined && previous.upstreamBaselines.functionBudgets === next.upstreamBaselines.functionBudgets) {
    for (const [id, entry] of Object.entries(next.functionBudgets)) {
      if (isForkFnRegression(previous.functionBudgets[id], entry)) {
        throw new Error(`${FORK_HOOK_DELTAS}.functionBudgets.${id} added or increased`);
      }
    }
    for (const [id, prev] of Object.entries(previous.functionBudgets)) {
      const tightening = "retired" in prev
        || (!("inheritedFrom" in prev) && ((prev.linesDelta ?? 0) < 0 || (prev.branchesDelta ?? 0) < 0));
      if (!Object.hasOwn(next.functionBudgets, id) && tightening) {
        throw new Error(`${FORK_HOOK_DELTAS}.functionBudgets.${id} removed tightening delta`);
      }
    }
  }
}

/** Named entries may disappear or tighten. Numeric arrays hold positional limits. */
function violation(before: Value, after: Value, key: string): string | undefined {
  if (before === after) return;
  if (typeof before === "number" && typeof after === "number" && after < before) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    if (after.length > before.length) return key + " grew from " + before.length + " to " + after.length;
    const remaining = [...before];
    for (const [index, entry] of after.entries()) {
      if (typeof entry === "number") {
        const error = violation(before[index], entry, key + "[" + index + "]");
        if (error) return error;
        continue;
      }
      let match = remaining.indexOf(entry);
      if (match < 0 && typeof entry === "object" && entry !== null) {
        match = remaining.findIndex(prior => !violation(prior, entry, key));
      }
      if (match < 0) return key + "[" + index + "] added or widened an entry";
      remaining.splice(match, 1);
    }
    return;
  }
  if (before && after && typeof before === "object" && typeof after === "object" &&
      !Array.isArray(before) && !Array.isArray(after)) {
    for (const name of ["version", "schemaVersion", "caps", "exceptions", "files", "exempt", "cyclic"]) {
      if (Object.hasOwn(before, name) && !Object.hasOwn(after, name)) return key + "." + name + " is missing";
    }
    for (const [name, value] of Object.entries(after)) {
      const field = key + "." + name;
      if (!Object.hasOwn(before, name)) return field + " is a new entry";
      if ((name === "version" || name === "schemaVersion") && before[name] !== value) return field + " changed";
      const error = violation(before[name], value, field);
      if (error) return error;
    }
    return;
  }
  return key + " increased or changed type or identity";
}

function resolveBase(root: string, ref: string | undefined, remote: string | undefined, allowNew: boolean): string | undefined {
  if (ref !== undefined) {
    const base = resolveCommit(root, ref);
    if (!base) throw new Error("Cannot resolve --base");
    return base;
  }
  const parent = resolveCommit(root, "HEAD^1");
  if (parent) return parent;
  if (remote) {
    git(root, "check-ref-format", "refs/heads/" + remote);
    const base = resolveCommit(root, "refs/remotes/origin/" + remote);
    if (base && base !== resolveCommit(root, "HEAD")) return base;
  }
  // A shallow boundary looks like a root to rev-list. Check the commit object itself.
  if (allowNew && (!resolveCommit(root, "HEAD") ||
      !/^parent /m.test(git(root, "cat-file", "commit", "HEAD").split("\n\n", 1)[0]))) return;
  throw new Error("Baseline comparison requires HEAD^1 or a fetched origin base branch. Fetch the base and retry.");
}

export function checkBaselines(root: string, args: string[], remote = process.env.GITHUB_BASE_REF): void {
  const { values } = parseArgs({ args, options: { base: { type: "string" }, "allow-new-baseline": { type: "boolean" } } });
  const allowNew = values["allow-new-baseline"] === true;
  const ref = resolveBase(root, values.base, remote, allowNew);
  const commit = ref ?? resolveCommit(root, "HEAD");
  const before = commit ? baseFiles(root, commit, isBaseline) : new Map<string, string>();
  const inventory = new Set(workingPaths(root));
  const paths = new Set([...before.keys(), ...[...inventory].filter(isBaseline)]);
  let created = ref ? 0 : before.size;
  for (const path of paths) {
    const file = join(root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing or irregular baseline: " + path);
    const after = parse(readFileSync(file, "utf8"), path);
    const previous = before.get(path);
    const prior = previous === undefined ? undefined : parse(previous, path);
    if (path === RATCHETS_FILE) {
      checkRatchetCaps(prior, after);
      if (prior !== undefined) continue;
    }
    if (path === FORK_HOOK_DELTAS) {
      checkForkHookDeltasTamper(prior, after, root, before);
      if (prior !== undefined) continue;
    }
    if (path === FILE_SIZE_BASELINE) checkFileSizeRetirements(prior, after, inventory);
    if (prior === undefined) {
      if (path === FILE_SIZE_BASELINE && isV2(after) && !v2Caps(after)) {
        throw new Error("Incomplete or invalid v2 file-size caps");
      }
      if (!allowNew) throw new Error("Initial creation requires --allow-new-baseline: " + path);
      created++;
      continue;
    }
    const error = violation(prior, after, path);
    if (error) throw new Error(error);
    if (path === FILE_SIZE_BASELINE && (v2Caps(prior) || isV2(after)) && !v2Caps(after)) {
      throw new Error("Incomplete or invalid v2 file-size caps");
    }
  }
  if (allowNew && !created) throw new Error("--allow-new-baseline requires an initial baseline creation");
  console.log("check:baseline-tamper passed for " + paths.size + " baselines");
}

if (import.meta.main) {
  try {
    checkBaselines(resolve(import.meta.dir, ".."), process.argv.slice(2));
  } catch (error) {
    console.error("check:baseline-tamper:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
