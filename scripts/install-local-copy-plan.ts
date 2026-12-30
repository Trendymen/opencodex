import {
  chmodSync, constants as fsConstants, lstatSync, mkdirSync, readdirSync, realpathSync,
} from "node:fs";
import { chmod, copyFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";

const COPY_CONCURRENCY = 32;
const SENSITIVE_ARCHIVE_SEGMENTS = new Set([".env", ".npmrc", ".git", ".gitconfig"]);
const IGNORED_OS_NOISE_FILES = new Set([".ds_store", "thumbs.db"]);
const COW_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);

type CopyFileTask = Readonly<{
  source: string;
  destination: string;
  mode: number;
}>;

export type CopyPlan = {
  dirs: Map<string, number>;
  files: Map<string, CopyFileTask>;
};

export function assertRegularDirectory(path: string, label: string): void {
  if (!isAbsolute(path)) throw new Error(`${label} must be an absolute path`);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error(`${label} does not exist`);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
}

export function pathContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === ""
    || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

function isSensitiveSegment(name: string): boolean {
  return SENSITIVE_ARCHIVE_SEGMENTS.has(name.toLowerCase());
}

export function isIgnoredOsNoiseFile(name: string): boolean {
  return IGNORED_OS_NOISE_FILES.has(name.toLowerCase());
}

export function hasSensitivePathSegment(relPath: string): boolean {
  if (!relPath) return false;
  return relPath.replaceAll("\\", "/").split("/").some(isSensitiveSegment);
}

export function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) {
    throw new Error("package files entries must be non-empty relative paths");
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new Error("package files entry escapes the package root");
  }
  return value;
}

export function normalizeRelativePackagePath(relPath: string): string {
  return relPath.replaceAll("\\", "/");
}

export function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

export function assertOptionalSourceParentsSafe(
  root: string,
  normalizedRel: string,
  relPath: string,
): void {
  let current = root;
  for (const segment of normalizedRel.split("/").slice(0, -1)) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return;
      throw error;
    }
    let canonical: string;
    try {
      canonical = realpathSync(current);
    } catch (error) {
      const code = errnoCode(error);
      if (stat.isSymbolicLink() && (code === "ENOENT" || code === "ENOTDIR")) {
        throw new Error(`declared package file must not be a link: ${relPath}`);
      }
      throw error;
    }
    if (!pathContained(root, canonical)) {
      throw new Error(`declared package file escapes root: ${relPath}`);
    }
    if (hasSensitivePathSegment(relative(root, canonical))) {
      throw new Error("package source contains a sensitive path");
    }
    const targetStat = stat.isSymbolicLink() ? lstatSync(canonical) : stat;
    if (!targetStat.isDirectory()) {
      throw new Error(`declared package file parent must be a directory: ${relPath}`);
    }
  }
}

export function verifyStagedParentDirectories(
  canonicalPackageDir: string,
  normalizedRel: string,
  relPath: string,
  allowMissing: boolean,
): boolean {
  let current = canonicalPackageDir;
  for (const segment of normalizedRel.split("/").slice(0, -1)) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        if (allowMissing) return false;
        throw new Error("installed package omits a declared files entry");
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`installed package declared file parent must be a regular directory: ${relPath}`);
    }
    if (!pathContained(canonicalPackageDir, realpathSync(current))) {
      throw new Error("installed package declared files entry escapes package root");
    }
  }
  return true;
}

export function collectDirectoryPlan(
  sourceReal: string,
  destDir: string,
  canonicalContainmentRoot: string,
  plan: CopyPlan,
  active: Set<string>,
  skipTopLevelNodeModules: boolean,
): void {
  if (!pathContained(canonicalContainmentRoot, sourceReal)) {
    throw new Error("package source escapes its contained source root");
  }
  if (hasSensitivePathSegment(relative(canonicalContainmentRoot, sourceReal))) {
    throw new Error("package source contains a sensitive path");
  }
  if (active.has(sourceReal)) {
    throw new Error("package source contains a link cycle");
  }
  const dirStat = lstatSync(sourceReal);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("package source contains a non-file entry");
  }
  active.add(sourceReal);
  if (!plan.dirs.has(destDir)) {
    plan.dirs.set(destDir, dirStat.mode & 0o777);
  }
  for (const entry of readdirSync(sourceReal, { withFileTypes: true })) {
    const name = entry.name;
    if (isSensitiveSegment(name)) {
      throw new Error("package source contains a sensitive path");
    }
    if (skipTopLevelNodeModules && name === "node_modules") continue;
    const childSource = join(sourceReal, name);
    const childDest = join(destDir, name);
    let isLink = entry.isSymbolicLink();
    let isDir = !isLink && entry.isDirectory();
    let isFile = !isLink && !isDir && entry.isFile();
    // On Windows, readdir reports NTFS junctions as directories; on some filesystems d_type is unknown.
    if ((!isLink && isDir && process.platform === "win32") || (!isLink && !isDir && !isFile)) {
      const childStat = lstatSync(childSource);
      isLink = childStat.isSymbolicLink();
      isDir = !isLink && childStat.isDirectory();
      isFile = !isLink && !isDir && childStat.isFile();
    }
    if (isLink) {
      const target = realpathSync(childSource);
      if (!pathContained(canonicalContainmentRoot, target)) {
        throw new Error("package link escapes its contained source root");
      }
      if (hasSensitivePathSegment(relative(canonicalContainmentRoot, target))) {
        throw new Error("package source contains a sensitive path");
      }
      const targetStat = lstatSync(target);
      if (targetStat.isDirectory()) {
        collectDirectoryPlan(target, childDest, canonicalContainmentRoot, plan, active, false);
      } else if (targetStat.isFile()) {
        if (isIgnoredOsNoiseFile(name)) continue;
        plan.files.set(childDest, { source: target, destination: childDest, mode: targetStat.mode & 0o777 });
      } else {
        throw new Error("package source contains a non-file entry");
      }
      continue;
    }
    if (isDir) {
      collectDirectoryPlan(childSource, childDest, canonicalContainmentRoot, plan, active, false);
      continue;
    }
    if (isFile) {
      if (isIgnoredOsNoiseFile(name)) continue;
      const fileStat = lstatSync(childSource);
      plan.files.set(childDest, { source: childSource, destination: childDest, mode: fileStat.mode & 0o777 });
      continue;
    }
    throw new Error("package source contains a non-file entry");
  }
  active.delete(sourceReal);
}

async function copyFileWithCow(task: CopyFileTask): Promise<void> {
  if (process.platform === "win32") {
    await copyFile(task.source, task.destination);
    return;
  }
  try {
    await copyFile(task.source, task.destination, fsConstants.COPYFILE_FICLONE);
  } catch (error) {
    const code = errnoCode(error);
    if (!code || !COW_UNSUPPORTED_CODES.has(code)) throw error;
    await copyFile(task.source, task.destination);
  }
  try {
    await chmod(task.destination, task.mode);
  } catch {
    // Best-effort mode projection on filesystems without POSIX mode bits.
  }
}

export async function executeCopyPlan(plan: CopyPlan): Promise<void> {
  const sortedDirs = [...plan.dirs.entries()].sort(([left], [right]) => left.length - right.length);
  const createdDirs = new Set<string>();
  for (const [dir, mode] of sortedDirs) {
    mkdirSync(dir, { recursive: true, mode: (mode | 0o700) & 0o777 });
    createdDirs.add(dir);
  }
  const tasks = [...plan.files.values()];
  for (const task of tasks) {
    const parent = dirname(task.destination);
    if (!createdDirs.has(parent)) {
      mkdirSync(parent, { recursive: true });
      createdDirs.add(parent);
    }
  }

  let cursor = 0;
  let firstError: unknown;
  const workerCount = Math.min(COPY_CONCURRENCY, tasks.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (firstError === undefined) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      try {
        await copyFileWithCow(tasks[index]!);
      } catch (error) {
        if (firstError === undefined) firstError = error;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;

  if (process.platform !== "win32") {
    for (let index = sortedDirs.length - 1; index >= 0; index -= 1) {
      const [dir, mode] = sortedDirs[index]!;
      try { chmodSync(dir, mode); } catch { /* best-effort mode projection */ }
    }
  }
}
