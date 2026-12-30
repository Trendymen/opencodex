import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getConfigDir } from "../config/paths";
import { recordOwnedConfigPath } from "../lib/config-ownership";

export const PROVIDER_DEBUG_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const PROVIDER_DEBUG_MAX_TOTAL_BYTES = 20 * 1024 * 1024 * 1024;
const PROVIDER_DEBUG_MAX_FILES = Number.POSITIVE_INFINITY;
export const PROVIDER_DEBUG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const GROUP_DIRECTORY = "groups";

const DEBUG_ROOTS = new Set(["provider-debug", "provider-debug-artifacts"]);

export type DebugFile = { path: string; bytes: number; mtimeMs: number };

export type ProviderDebugPersistenceOptions = {
  append?: boolean;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  maxAgeMs?: number;
  now?: number;
  removeFile?: (path: string) => void;
};

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function safeSegments(relativePath: string): string[] | null {
  if (!relativePath || isAbsolute(relativePath) || relativePath.includes("\\")) return null;
  const segments = relativePath.split("/");
  if (!DEBUG_ROOTS.has(segments[0] ?? "")
    || segments.some(segment => !segment || segment === "." || segment === "..")) return null;
  return segments;
}

export function validateRoot(configDir: string): string | null {
  try {
    const stat = lstatSync(configDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return realpathSync.native(configDir);
  } catch {
    return null;
  }
}

/** Register an owned path as best-effort bookkeeping so manifest issues never block logging. */
function registerOwnedConfigPathQuietly(configDir: string, path: string): void {
  try {
    recordOwnedConfigPath(configDir, path);
  } catch {
    /* bookkeeping only */
  }
}

export function ensureDirectories(configDir: string, rootReal: string, segments: string[]): string | null {
  let current = configDir;
  for (const segment of segments) {
    current = join(current, segment);
    registerOwnedConfigPathQuietly(configDir, current);
    if (!existsSync(current)) {
      try { mkdirSync(current, { mode: 0o700 }); } catch { return null; }
    }
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      if (!inside(rootReal, realpathSync.native(current))) return null;
    } catch {
      return null;
    }
  }
  return current;
}

export function collectFiles(rootReal: string, directory: string, files: DebugFile[]): boolean {
  if (!existsSync(directory)) return true;
  let entries;
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()
      || !inside(rootReal, realpathSync.native(directory))) return false;
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        if (entry.name === GROUP_DIRECTORY) continue;
        if (!collectFiles(rootReal, path, files)) return false;
        continue;
      }
      if (!stat.isFile() || !inside(rootReal, realpathSync.native(path))) return false;
      files.push({ path, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      return false;
    }
  }
  return true;
}

export function validatedExistingFile(rootReal: string, path: string): DebugFile | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (!inside(rootReal, realpathSync.native(path))) return null;
    return { path, bytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function rotationPath(relativePath: string, now: number): string {
  const parent = dirname(relativePath).replaceAll("\\", "/");
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  return `${parent}/provider-debug-${stamp}-${randomUUID()}.jsonl`;
}

function latestWritableRotation(
  rootReal: string,
  parent: string,
  maxFileBytes: number,
  appendedBytes: number,
): DebugFile | null {
  try {
    const candidates = readdirSync(parent)
      .filter(name => /^provider-debug-[A-Za-z0-9-]+\.jsonl$/.test(name))
      .map(name => validatedExistingFile(rootReal, join(parent, name)))
      .filter((file): file is DebugFile => !!file && file.bytes + appendedBytes <= maxFileBytes)
      .sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));
    return candidates[0] ?? null;
  } catch {
    return null;
  }
}

function resolveWritableDebugTarget(args: {
  configDir: string;
  rootReal: string;
  relativePath: string;
  inputSegments: string[];
  bytes: number;
  maxFileBytes: number;
  append: boolean;
  now: number;
}): { parent: string; target: string } | null {
  const { configDir, rootReal, relativePath, inputSegments, bytes, maxFileBytes, append, now } = args;
  let segments = inputSegments;
  let parent = ensureDirectories(configDir, rootReal, segments.slice(0, -1));
  if (!parent) return null;
  let target = join(parent, segments.at(-1)!);
  const existing = existsSync(target) ? validatedExistingFile(rootReal, target) : null;
  if (existsSync(target) && !existing) return null;
  if (append && existing && existing.bytes + bytes > maxFileBytes) {
    const rotation = latestWritableRotation(rootReal, parent, maxFileBytes, bytes);
    if (rotation) {
      target = rotation.path;
    } else {
      segments = safeSegments(rotationPath(relativePath, now))!;
      parent = ensureDirectories(configDir, rootReal, segments.slice(0, -1));
      if (!parent) return null;
      target = join(parent, segments.at(-1)!);
    }
  }
  registerOwnedConfigPathQuietly(configDir, target);
  if (existsSync(target) && !validatedExistingFile(rootReal, target)) return null;
  return { parent, target };
}

function pruneDebugFilesForWrite(args: {
  configDir: string;
  rootReal: string;
  targetRoot: string;
  target: string;
  bytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  maxAgeMs: number;
  now: number;
  removeFile: (path: string) => void;
}): boolean {
  const { configDir, rootReal, targetRoot, target, bytes, maxTotalBytes, maxFiles, maxAgeMs, now, removeFile } = args;
  const files: DebugFile[] = [];
  for (const debugRoot of DEBUG_ROOTS) {
    const rootFiles: DebugFile[] = [];
    if (!collectFiles(rootReal, join(configDir, debugRoot), rootFiles)) {
      if (join(configDir, debugRoot) === targetRoot) return false;
      continue;
    }
    files.push(...rootFiles);
  }
  files.sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path));
  const targetExisting = files.find(file => file.path === target);
  let totalBytes = files.reduce((total, file) => total + file.bytes, 0);
  let fileCount = files.length;
  const droppedFromBudget = new Set<string>();
  const dropFromBudget = (file: DebugFile): void => {
    if (droppedFromBudget.has(file.path)) return;
    droppedFromBudget.add(file.path);
    totalBytes -= file.bytes;
    fileCount -= 1;
  };
  const prune = (file: DebugFile): "removed" | "skipped" | "refused" => {
    try {
      const current = validatedExistingFile(rootReal, file.path);
      if (current && current.bytes === file.bytes && statSync(file.path).mtimeMs === file.mtimeMs) {
        removeFile(file.path);
        totalBytes -= file.bytes;
        fileCount -= 1;
        return "removed";
      }
    } catch { /* fall through to root containment policy */ }
    return inside(targetRoot, file.path) ? "refused" : "skipped";
  };

  for (const file of files) {
    if (file.path === target || now - file.mtimeMs <= maxAgeMs) continue;
    const outcome = prune(file);
    if (outcome === "refused") return false;
    if (outcome === "skipped") dropFromBudget(file);
  }
  const activeFiles = files.filter(file => existsSync(file.path));
  let index = 0;
  while (totalBytes + bytes > maxTotalBytes || fileCount + (targetExisting ? 0 : 1) > maxFiles) {
    const candidate = activeFiles.slice(index).find(file => file.path !== target && existsSync(file.path));
    if (!candidate) return false;
    index = activeFiles.indexOf(candidate) + 1;
    const outcome = prune(candidate);
    if (outcome === "refused") return false;
    if (outcome === "skipped") dropFromBudget(candidate);
  }
  return true;
}

function writeCheckedDebugTarget(args: {
  rootReal: string;
  parent: string;
  target: string;
  content: string;
  bytes: number;
  maxFileBytes: number;
  append: boolean;
}): boolean {
  const { rootReal, parent, target, content, bytes, maxFileBytes, append } = args;
  const parentReal = validateRoot(parent);
  if (!parentReal || !inside(rootReal, parentReal)) return false;
  // O_NOFOLLOW blocks symlink swap races when opening the debug log file.
  const noFollow = (constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const targetExists = existsSync(target);
  if (targetExists && (!append || !validatedExistingFile(rootReal, target))) return false;
  const flags = constants.O_WRONLY
    | noFollow
    | (append ? constants.O_APPEND : 0)
    | (targetExists ? 0 : constants.O_CREAT | constants.O_EXCL);
  let fd: number | undefined;
  const created = !targetExists;
  try {
    fd = openSync(target, flags, 0o600);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size + bytes > maxFileBytes) throw new Error("unsafe debug file");
    fchmodSync(fd, 0o600);
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
    return true;
  } catch {
    if (created) {
      try { unlinkSync(target); } catch { /* best-effort cleanup */ }
    }
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best-effort close */ }
    }
  }
}

/** Persist one JSONL payload under the two provider-debug roots, failing closed on unsafe path state. */
export function writeProviderDebugFile(
  relativePath: string,
  content: string,
  options: ProviderDebugPersistenceOptions = {},
): boolean {
  const inputSegments = safeSegments(relativePath);
  if (!inputSegments) return false;
  const bytes = Buffer.byteLength(content, "utf8");
  const maxFileBytes = options.maxFileBytes ?? PROVIDER_DEBUG_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? PROVIDER_DEBUG_MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? PROVIDER_DEBUG_MAX_FILES;
  const maxAgeMs = options.maxAgeMs ?? PROVIDER_DEBUG_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const removeFile = options.removeFile ?? unlinkSync;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxFileBytes || bytes > maxTotalBytes
    || maxFiles < 1 || maxAgeMs < 0) return false;

  const configDir = resolve(getConfigDir());
  const rootReal = validateRoot(configDir);
  if (!rootReal) return false;
  registerOwnedConfigPathQuietly(configDir, join(configDir, inputSegments[0]!));

  const append = options.append === true;
  const resolved = resolveWritableDebugTarget({
    configDir, rootReal, relativePath, inputSegments, bytes, maxFileBytes, append, now,
  });
  if (!resolved) return false;

  const targetRoot = join(configDir, inputSegments[0]!);
  if (!pruneDebugFilesForWrite({
    configDir, rootReal, targetRoot, target: resolved.target, bytes, maxTotalBytes, maxFiles, maxAgeMs, now, removeFile,
  })) return false;

  return writeCheckedDebugTarget({
    rootReal, parent: resolved.parent, target: resolved.target, content, bytes, maxFileBytes, append,
  });
}
