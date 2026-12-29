import {
  chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { chmod, copyFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { commandInvocation } from "../src/lib/win-exec";
import { isRealBunBinary } from "../src/lib/bun-binary-validator.mjs";
import { NATIVE_SET_MANIFEST_PATH } from "../src/lib/native-set";
import { CHILD_RELEASE_DIGESTS_PATH } from "../src/link/child-binary-cache-fill.mjs";

export const LOCAL_PREP_PREFIX = ".ocx-local-prep-";
const COPY_CONCURRENCY = 32;
const SENSITIVE_ARCHIVE_SEGMENTS = new Set([".env", ".npmrc", ".git", ".gitconfig"]);
const IGNORED_OS_NOISE_FILES = new Set([".ds_store", "thumbs.db"]);
const COW_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);
// Release-CI-injected manifests and native artifacts that are absent in source checkouts.
const RELEASE_ONLY_OPTIONAL_PACKAGE_FILES = new Set([
  CHILD_RELEASE_DIGESTS_PATH.replaceAll("\\", "/"),
  NATIVE_SET_MANIFEST_PATH.replaceAll("\\", "/"),
  "native/ocx_core.wasm",
  "native/bin/ocx-acp",
]);

export function bundledDependenciesForLocalPackage(
  dependencies: Record<string, string> | undefined,
  presentOptionalDependencies: readonly string[] = [],
): string[] {
  return [...new Set([
    ...Object.keys(dependencies ?? {}),
    ...presentOptionalDependencies,
  ])].sort();
}

export type LocalPackageRunOptions = Readonly<{ timeoutMs?: number }>;
export type LocalPackageRunResult = Readonly<{
  exitCode: number;
  stdout: string;
  timedOut: boolean;
}>;

export type LocalPackageStageOptions = Readonly<{
  makePrepRoot(targetParentDir: string): string;
  run(
    command: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    options?: LocalPackageRunOptions,
  ): LocalPackageRunResult;
  removeTree(path: string): void;
}>;

export type PreparedLocalPackage = Readonly<{
  prepRoot: string;
  packageDir: string;
  rootManifestBytes: string;
  fileCount: number;
  durationMs: number;
  cleanup(): void;
}>;

function runCommand(
  command: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: LocalPackageRunOptions = {},
): LocalPackageRunResult {
  const invocation = commandInvocation(command[0]!, command.slice(1));
  const result = Bun.spawnSync([invocation.file, ...invocation.args], {
    cwd, env, stdout: "pipe", stderr: "pipe",
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    ...(options.timeoutMs !== undefined ? { maxBuffer: 4_096 } : {}),
    ...(invocation.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    timedOut: result.exitedDueToTimeout === true,
  };
}

function assertRegularDirectory(path: string, label: string): void {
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

export function createExclusivePrepRoot(targetParentDir: string): string {
  assertRegularDirectory(targetParentDir, "target parent directory");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const prepRoot = join(targetParentDir, `${LOCAL_PREP_PREFIX}${stamp}-${randomBytes(4).toString("hex")}`);
  // Non-recursive mkdir guarantees a fresh exclusive directory that is never reused.
  mkdirSync(prepRoot, { mode: 0o700 });
  try { chmodSync(prepRoot, 0o700); } catch { /* Windows projection is best effort. */ }
  return prepRoot;
}

export const defaultLocalPackageStageOptions: LocalPackageStageOptions = {
  makePrepRoot: createExclusivePrepRoot,
  run: runCommand,
  removeTree: path => rmSync(path, { recursive: true, force: true }),
};

export function assertRootManifestUnchanged(
  packageRoot: string,
  expectedBytes: string,
  phase: string,
): void {
  if (readFileSync(join(packageRoot, "package.json"), "utf8") !== expectedBytes) {
    throw new Error(`root package.json changed during ${phase}`);
  }
}

function pathContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === ""
    || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

function isSensitiveSegment(name: string): boolean {
  return SENSITIVE_ARCHIVE_SEGMENTS.has(name.toLowerCase());
}

function isIgnoredOsNoiseFile(name: string): boolean {
  return IGNORED_OS_NOISE_FILES.has(name.toLowerCase());
}

function hasSensitivePathSegment(relPath: string): boolean {
  if (!relPath) return false;
  return relPath.replaceAll("\\", "/").split("/").some(isSensitiveSegment);
}

function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) {
    throw new Error("package files entries must be non-empty relative paths");
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new Error("package files entry escapes the package root");
  }
  return value;
}

function normalizeRelativePackagePath(relPath: string): string {
  return relPath.replaceAll("\\", "/");
}

function isReleaseOnlyOptionalPackageFile(normalizedRelPath: string): boolean {
  return RELEASE_ONLY_OPTIONAL_PACKAGE_FILES.has(normalizedRelPath);
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

function assertOptionalSourceParentsSafe(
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

function verifyStagedParentDirectories(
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

type PackageManifest = {
  name?: unknown;
  version?: unknown;
  files?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  main?: unknown;
  exports?: unknown;
  bin?: unknown;
  [key: string]: unknown;
};

type CopyFileTask = Readonly<{
  source: string;
  destination: string;
  mode: number;
}>;

type CopyPlan = {
  dirs: Map<string, number>;
  files: Map<string, CopyFileTask>;
};

function collectDirectoryPlan(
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
    const code = error && typeof error === "object" && "code" in error
      && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
    if (!code || !COW_UNSUPPORTED_CODES.has(code)) throw error;
    await copyFile(task.source, task.destination);
  }
  try {
    await chmod(task.destination, task.mode);
  } catch {
    // Best-effort mode projection on filesystems without POSIX mode bits.
  }
}

async function executeCopyPlan(plan: CopyPlan): Promise<void> {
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

function scopedPackageParts(name: string): string[] {
  return name.startsWith("@") ? name.split("/") : [name];
}

function resolveInstalledDependency(start: string, name: string, boundary: string): string | null {
  const parts = scopedPackageParts(name);
  if (parts.some(part => part.length === 0 || part === "." || part === ".." || part.includes("\\"))) {
    return null;
  }
  let directory = start;
  while (pathContained(boundary, directory)) {
    const nodeModulesDir = join(directory, "node_modules");
    const candidate = join(nodeModulesDir, ...parts);
    if (pathContained(nodeModulesDir, candidate) && existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    if (directory === boundary) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

function presentRootOptionalDependencies(
  packageRoot: string,
  manifest: PackageManifest,
): string[] {
  return Object.keys(manifest.optionalDependencies ?? {}).filter(name => (
    resolveInstalledDependency(packageRoot, name, packageRoot) !== null
  ));
}

export function collectProductionDependencyRoots(
  packageRoot: string,
  canonicalSourceModules = realpathSync(join(packageRoot, "node_modules")),
): string[] {
  const root = realpathSync(packageRoot);
  const roots = new Set<string>();
  const visited = new Set<string>();
  const activeCanonical = new Set<string>();

  const visit = (currentPkgDir: string, currentRel: string): void => {
    if (visited.has(currentRel)) return;
    const canonicalCurrent = realpathSync(currentPkgDir);
    if (activeCanonical.has(canonicalCurrent)) {
      throw new Error("package source contains a link cycle");
    }
    visited.add(currentRel);
    activeCanonical.add(canonicalCurrent);
    try {
      const manifest = JSON.parse(readFileSync(join(currentPkgDir, "package.json"), "utf8")) as PackageManifest;
      const deps = Object.keys(manifest.dependencies ?? {});
      const optDeps = manifest.optionalDependencies ?? {};
      const optDepNames = Object.keys(optDeps);

      const recordDependency = (name: string, required: boolean): void => {
        const found = resolveInstalledDependency(currentPkgDir, name, root);
        if (!found) {
          if (required) throw new Error(`required dependency is not installed: ${name}`);
          return;
        }
        const depRel = safeRelativePath(relative(root, found)).replaceAll("\\", "/");
        if (!depRel.startsWith("node_modules/")) {
          throw new Error("dependency package root escapes source node_modules");
        }
        if (hasSensitivePathSegment(depRel)) {
          throw new Error("package source contains a sensitive path");
        }
        const canonicalFound = realpathSync(found);
        if (!pathContained(canonicalSourceModules, canonicalFound)) {
          throw new Error("package link escapes its contained source root");
        }
        if (hasSensitivePathSegment(relative(canonicalSourceModules, canonicalFound))) {
          throw new Error("package source contains a sensitive path");
        }
        const foundManifest = join(found, "package.json");
        const canonicalManifest = realpathSync(foundManifest);
        if (!pathContained(canonicalSourceModules, canonicalManifest)
          || !lstatSync(canonicalManifest).isFile()) {
          throw new Error("dependency manifest escapes source node_modules");
        }
        if (hasSensitivePathSegment(relative(canonicalSourceModules, canonicalManifest))) {
          throw new Error("package source contains a sensitive path");
        }
        roots.add(depRel);
        visit(found, depRel);
      };

      for (const name of deps) {
        const alsoOptional = Object.prototype.hasOwnProperty.call(optDeps, name);
        recordDependency(name, !alsoOptional);
      }
      for (const name of optDepNames) {
        if (Object.prototype.hasOwnProperty.call(manifest.dependencies ?? {}, name)) continue;
        recordDependency(name, false);
      }
    } finally {
      activeCanonical.delete(canonicalCurrent);
    }
  };

  visit(root, "");
  return [...roots].sort();
}

function verifyDependencyClosure(packageRoot: string, boundary: string, visited = new Set<string>()): void {
  const real = realpathSync(packageRoot);
  if (visited.has(real)) return;
  visited.add(real);
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as PackageManifest;
  const optionalDeps = manifest.optionalDependencies ?? {};
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    const found = resolveInstalledDependency(packageRoot, dependency, boundary);
    if (!found) {
      if (Object.prototype.hasOwnProperty.call(optionalDeps, dependency)) continue;
      throw new Error(`bundled dependency is not runtime-resolvable: ${dependency}`);
    }
    verifyDependencyClosure(found, boundary, visited);
  }
  for (const dependency of Object.keys(optionalDeps)) {
    const found = resolveInstalledDependency(packageRoot, dependency, boundary);
    if (found) verifyDependencyClosure(found, boundary, visited);
  }
}

function collectExportTargets(value: unknown, targets: string[]): void {
  if (typeof value === "string") {
    targets.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectExportTargets(entry, targets);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) collectExportTargets(entry, targets);
  }
}

function verifyInstalledTarget(installedRoot: string, rawTarget: string, label: string): void {
  const target = rawTarget.startsWith("./") ? rawTarget.slice(2) : rawTarget;
  const safe = safeRelativePath(target);
  const path = resolve(installedRoot, safe);
  if (!pathContained(installedRoot, path) || !existsSync(path)) {
    throw new Error(`installed package ${label} target is missing`);
  }
  const real = realpathSync(path);
  if (!pathContained(realpathSync(installedRoot), real)) {
    throw new Error(`installed package ${label} target escapes package root`);
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`installed package ${label} target must be a regular file`);
  }
}

export function probeBundledBunBinary(
  binary: string,
  cwd: string,
  run: LocalPackageStageOptions["run"],
): void {
  if (!isRealBunBinary(binary)) throw new Error("bundled Bun binary missing or incomplete for the current platform");
  let result: LocalPackageRunResult;
  try {
    result = run([binary, "--version"], cwd, { ...process.env }, { timeoutMs: 5_000 });
  } catch {
    throw new Error("bundled Bun current-platform execution probe could not start");
  }
  if (result.timedOut) throw new Error("bundled Bun current-platform execution probe timed out");
  if (result.exitCode !== 0) throw new Error("bundled Bun current-platform execution probe failed");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(result.stdout.trim())) {
    throw new Error("bundled Bun current-platform execution probe returned an invalid version");
  }
}

export function verifyStagedDirectPackage(
  packageDir: string,
  rootManifest: PackageManifest,
  run: LocalPackageStageOptions["run"],
  requiredBundledDependencies: readonly string[],
  omittedOptionalFiles: ReadonlySet<string> = new Set(),
): void {
  if (typeof rootManifest.name !== "string" || typeof rootManifest.version !== "string") {
    throw new Error("package identity must be strings");
  }
  const canonicalPackageDir = realpathSync(packageDir);
  const manifestPath = join(canonicalPackageDir, "package.json");
  const manifestStat = lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error("staged package manifest must be a regular file");
  }
  const installed = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
  for (const field of ["name", "version", "main", "exports", "bin"] as const) {
    if (JSON.stringify(installed[field]) !== JSON.stringify(rootManifest[field])) {
      throw new Error(`installed package ${field} differs from source manifest`);
    }
  }
  for (const raw of Array.isArray(rootManifest.files) ? rootManifest.files : []) {
    const relPath = safeRelativePath(raw);
    const normalizedRel = normalizeRelativePackagePath(relPath);
    const optionalReleaseFile = isReleaseOnlyOptionalPackageFile(normalizedRel);
    const declared = resolve(canonicalPackageDir, normalizedRel);
    if (!pathContained(canonicalPackageDir, declared)) {
      throw new Error("installed package declared files entry escapes package root");
    }
    if (optionalReleaseFile && omittedOptionalFiles.has(normalizedRel)) {
      if (!verifyStagedParentDirectories(canonicalPackageDir, normalizedRel, relPath, true)) {
        continue;
      }
      let unexpectedEntry = false;
      try {
        lstatSync(declared);
        unexpectedEntry = true;
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw error;
      }
      if (unexpectedEntry) {
        throw new Error(`installed package unexpectedly contains omitted declared file: ${relPath}`);
      }
      continue;
    }
    verifyStagedParentDirectories(canonicalPackageDir, normalizedRel, relPath, false);
    let stat;
    try {
      stat = lstatSync(declared);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        throw new Error("installed package omits a declared files entry");
      }
      throw error;
    }
    if (stat.isSymbolicLink() || (optionalReleaseFile ? !stat.isFile() : (!stat.isFile() && !stat.isDirectory()))) {
      throw new Error(
        optionalReleaseFile
          ? "installed package declared release file must be a regular file"
          : "installed package declared files entry must be a regular file or directory",
      );
    }
    if (!pathContained(canonicalPackageDir, realpathSync(declared))) {
      throw new Error("installed package declared files entry escapes package root");
    }
  }
  if (typeof installed.main === "string") verifyInstalledTarget(canonicalPackageDir, installed.main, "main");
  if (typeof installed.bin === "string") verifyInstalledTarget(canonicalPackageDir, installed.bin, "bin");
  else if (installed.bin && typeof installed.bin === "object") {
    for (const target of Object.values(installed.bin as Record<string, unknown>)) {
      if (typeof target !== "string") throw new Error("installed package bin target must be a string");
      verifyInstalledTarget(canonicalPackageDir, target, "bin");
    }
  }
  const exportTargets: string[] = [];
  collectExportTargets(installed.exports, exportTargets);
  for (const target of exportTargets) verifyInstalledTarget(canonicalPackageDir, target, "exports");

  verifyDependencyClosure(canonicalPackageDir, canonicalPackageDir);
  for (const dependency of requiredBundledDependencies) {
    if (!resolveInstalledDependency(canonicalPackageDir, dependency, canonicalPackageDir)) {
      throw new Error(`bundled dependency is missing after package verification: ${dependency}`);
    }
  }
  if (requiredBundledDependencies.includes("bun")) {
    const bunRoot = resolveInstalledDependency(canonicalPackageDir, "bun", canonicalPackageDir);
    const binary = bunRoot && ["bun.exe", "bun"]
      .map(name => join(bunRoot, "bin", name))
      .find(isRealBunBinary);
    if (!binary) throw new Error("bundled Bun binary missing or incomplete for the current platform");
    probeBundledBunBinary(binary, canonicalPackageDir, run);
  }
}

function throwAggregate(primary: unknown, cleanup: unknown, message: string): never {
  throw new AggregateError([primary, cleanup], message);
}

export async function prepareDirectLocalPackage(
  packageRoot: string,
  targetParentDir: string,
  options: LocalPackageStageOptions = defaultLocalPackageStageOptions,
  expectedRootManifestBytes?: string,
): Promise<PreparedLocalPackage> {
  const startedAt = performance.now();
  const root = realpathSync(packageRoot);
  assertRegularDirectory(targetParentDir, "target parent directory");
  const canonicalTargetParent = realpathSync(targetParentDir);

  const rootManifestPath = join(root, "package.json");
  const observedRootManifestBytes = readFileSync(rootManifestPath, "utf8");
  const rootManifestBytes = expectedRootManifestBytes ?? observedRootManifestBytes;
  if (observedRootManifestBytes !== rootManifestBytes) {
    throw new Error("root package.json changed before local package preparation");
  }
  const rootManifest = JSON.parse(rootManifestBytes) as PackageManifest;
  if (typeof rootManifest.name !== "string" || typeof rootManifest.version !== "string") {
    throw new Error("package manifest requires string name and version");
  }
  if (!Array.isArray(rootManifest.files)) {
    throw new Error("package manifest requires a files array");
  }

  const sourceModules = join(root, "node_modules");
  if (!existsSync(sourceModules)) {
    throw new Error("installed node_modules is required for local bundling");
  }
  const sourceModulesStat = lstatSync(sourceModules);
  if (!sourceModulesStat.isDirectory() || sourceModulesStat.isSymbolicLink()) {
    throw new Error("installed node_modules must be a regular directory");
  }
  const canonicalSourceModules = realpathSync(sourceModules);

  const prepRoot = options.makePrepRoot(targetParentDir);
  assertRegularDirectory(prepRoot, "prepared package root");
  const canonicalPrepRoot = realpathSync(prepRoot);
  if (canonicalPrepRoot === canonicalTargetParent || !pathContained(canonicalTargetParent, canonicalPrepRoot)) {
    throw new Error("prepared package root escapes target parent directory");
  }

  try {
    const stagedPackage = join(prepRoot, "package");
    mkdirSync(stagedPackage, { recursive: true, mode: 0o755 });

    const plan: CopyPlan = { dirs: new Map(), files: new Map() };
    const omittedOptionalFiles = new Set<string>();
    for (const rawPath of rootManifest.files) {
      const relPath = safeRelativePath(rawPath);
      if (hasSensitivePathSegment(relPath)) {
        throw new Error("package source contains a sensitive path");
      }
      const normalizedRel = normalizeRelativePackagePath(relPath);
      const optionalReleaseFile = isReleaseOnlyOptionalPackageFile(normalizedRel);
      if (optionalReleaseFile) {
        assertOptionalSourceParentsSafe(root, normalizedRel, relPath);
      }
      const source = join(root, normalizedRel);
      let entry;
      try {
        entry = lstatSync(source);
      } catch (error) {
        if (errnoCode(error) === "ENOENT") {
          if (optionalReleaseFile) {
            omittedOptionalFiles.add(normalizedRel);
            continue;
          }
          throw new Error(`declared package file is missing: ${relPath}`);
        }
        throw error;
      }
      if (entry.isSymbolicLink()) throw new Error(`declared package file must not be a link: ${relPath}`);
      const canonicalSource = realpathSync(source);
      if (!pathContained(root, canonicalSource)) throw new Error(`declared package file escapes root: ${relPath}`);
      if (hasSensitivePathSegment(relative(root, canonicalSource))) {
        throw new Error("package source contains a sensitive path");
      }
      if (optionalReleaseFile && !entry.isFile()) {
        throw new Error(`declared package file must be a regular file: ${relPath}`);
      }
      const destination = join(stagedPackage, normalizedRel);
      if (entry.isDirectory()) {
        collectDirectoryPlan(canonicalSource, destination, canonicalSource, plan, new Set(), false);
      } else if (entry.isFile()) {
        if (!isIgnoredOsNoiseFile(normalizedRel.split("/").at(-1) ?? "")) {
          plan.files.set(destination, { source: canonicalSource, destination, mode: entry.mode & 0o777 });
        }
      } else {
        throw new Error("package source contains a non-file entry");
      }
    }

    const dependencyRoots = collectProductionDependencyRoots(root, canonicalSourceModules);
    for (const depRel of dependencyRoots) {
      const depSource = join(root, depRel);
      const canonicalDep = realpathSync(depSource);
      if (!pathContained(canonicalSourceModules, canonicalDep)) {
        throw new Error("package link escapes its contained source root");
      }
      collectDirectoryPlan(
        canonicalDep,
        join(stagedPackage, depRel),
        canonicalSourceModules,
        plan,
        new Set(),
        true,
      );
    }

    await executeCopyPlan(plan);
    assertRootManifestUnchanged(root, rootManifestBytes, "local package copy");

    const requiredBundledDependencies = bundledDependenciesForLocalPackage(
      rootManifest.dependencies,
      presentRootOptionalDependencies(root, rootManifest),
    );
    const stagedManifest: PackageManifest = {
      ...rootManifest,
      bundleDependencies: requiredBundledDependencies,
    };
    const stagedManifestPath = join(stagedPackage, "package.json");
    if (existsSync(stagedManifestPath)) {
      rmSync(stagedManifestPath, { force: true });
    }
    writeFileSync(stagedManifestPath, `${JSON.stringify(stagedManifest, null, 2)}\n`, { mode: 0o644 });
    const fileCount = plan.files.has(stagedManifestPath) ? plan.files.size : plan.files.size + 1;

    verifyStagedDirectPackage(
      stagedPackage,
      rootManifest,
      options.run,
      requiredBundledDependencies,
      omittedOptionalFiles,
    );
    assertRootManifestUnchanged(root, rootManifestBytes, "local package preparation");

    return {
      prepRoot,
      packageDir: stagedPackage,
      rootManifestBytes,
      fileCount,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      cleanup: () => {
        let changed: Error | undefined;
        try {
          assertRootManifestUnchanged(root, rootManifestBytes, "local package cleanup");
        } catch (error) {
          changed = error as Error;
        }
        try {
          options.removeTree(prepRoot);
        } catch (cleanupError) {
          if (changed) throwAggregate(changed, cleanupError, "local package cleanup failed after root metadata changed");
          throw cleanupError;
        }
        if (changed) throw changed;
      },
    };
  } catch (primaryError) {
    try {
      options.removeTree(prepRoot);
    } catch (cleanupError) {
      throwAggregate(primaryError, cleanupError, "local package preparation failed and its staging directory could not be removed");
    }
    throw primaryError;
  }
}
