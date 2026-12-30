import { lstatSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commandInvocation, resolveWindowsCommand } from "../src/lib/win-exec";
import { stableLauncherEntry } from "../src/service";

export const INSTALL_LOCAL_REPO_ROOT = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

const SAFE_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SAFE_PACKAGE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/;
const MAX_PACKAGE_NAME_CHARS = 214;
const MAX_WINDOWS_NPM_SHIM_BYTES = 16 * 1024;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export type InstallLocalRunOptions = {
  allowFailure?: boolean;
  allowedExitCodes?: readonly number[];
  env?: NodeJS.ProcessEnv;
};
export type InstallLocalRun = (command: string[], options?: InstallLocalRunOptions) => void;
export type CapturedCommandResult = { status: number; stdout: string; stderr: string; errorCode?: string };
export type LocalInstallRuntime = {
  command: [string, string];
  launcherPath: string;
};
type InstalledPackageRootOptions = {
  platform?: NodeJS.Platform;
  findExecutable?: (command: string) => string | null;
};
type ValidatedPackageRoot = { root: string; bin: string };

function decodeCommandOutput(value: Uint8Array | string | undefined): string {
  if (typeof value === "string") return value;
  return value ? new TextDecoder().decode(value) : "";
}

export function runCaptured(command: string[], env = process.env): CapturedCommandResult {
  const [executable, ...args] = command;
  const invocation = commandInvocation(executable ?? "", args);
  try {
    const result = Bun.spawnSync([invocation.file, ...invocation.args], {
      cwd: INSTALL_LOCAL_REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env,
      ...(invocation.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    return {
      status: result.exitCode,
      stdout: decodeCommandOutput(result.stdout),
      stderr: decodeCommandOutput(result.stderr),
    };
  } catch (error) {
    const errorCode = error && typeof error === "object" && "code" in error
      && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
    return {
      status: -1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      ...(errorCode ? { errorCode } : {}),
    };
  }
}

export function runInherited(command: string[], options?: InstallLocalRunOptions): void {
  const [executable, ...args] = command;
  const invocation = commandInvocation(executable ?? "", args);
  const result = Bun.spawnSync([invocation.file, ...invocation.args], {
    cwd: INSTALL_LOCAL_REPO_ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: options?.env ?? process.env,
    ...(invocation.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const ok = options?.allowFailure
    || result.exitCode === 0
    || (options?.allowedExitCodes?.includes(result.exitCode) ?? false);
  if (!ok) {
    throw new Error(`command failed (${result.exitCode}): ${command.join(" ")}`);
  }
}

export function renameWithRetry(
  from: string,
  to: string,
  rename: typeof renameSync = renameSync,
  attempts = 5,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error
        && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= attempts - 1) throw error;
      const until = Date.now() + 100 * (attempt + 1);
      while (Date.now() < until) { /* brief synchronous backoff for Windows AV/indexer locks */ }
    }
  }
}

function packageNameSafe(name: string): boolean {
  return name.length <= MAX_PACKAGE_NAME_CHARS && SAFE_PACKAGE_NAME.test(name);
}

export function packageIdentitySafe(name: string, version: string): boolean {
  return packageNameSafe(name) && SAFE_PACKAGE_VERSION.test(version);
}

export function parsePackageIdentity(source: string): { name: string; version: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("invalid package.json identity");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid package.json identity");
  }
  const pkg = parsed as { name?: unknown; version?: unknown };
  if (typeof pkg.name !== "string" || typeof pkg.version !== "string"
    || !packageIdentitySafe(pkg.name, pkg.version)) {
    throw new Error("invalid package.json identity");
  }
  return { name: pkg.name, version: pkg.version };
}

export function pathIsContained(rootPath: string, childPath: string): boolean {
  const child = relative(rootPath, childPath);
  return child.length > 0 && !child.startsWith("..") && !isAbsolute(child);
}

export function validatePackageRoot(
  packageRoot: string,
  name: string,
  version?: string,
): ValidatedPackageRoot | null {
  try {
    const canonicalRoot = realpathSync(packageRoot);
    const rootStat = lstatSync(canonicalRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const packageJson = join(canonicalRoot, "package.json");
    const stat = lstatSync(packageJson);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const pkg = JSON.parse(readFileSync(packageJson, "utf8")) as {
      name?: unknown;
      version?: unknown;
      bin?: unknown;
    };
    if (pkg.name !== name || typeof pkg.version !== "string"
      || !SAFE_PACKAGE_VERSION.test(pkg.version)
      || (version !== undefined && pkg.version !== version)) return null;
    const packageCommandName = name.startsWith("@") ? name.split("/")[1] : name;
    const bin = typeof pkg.bin === "string"
      ? packageCommandName === "ocx" ? pkg.bin : undefined
      : pkg.bin && typeof pkg.bin === "object" && !Array.isArray(pkg.bin)
        && Object.prototype.hasOwnProperty.call(pkg.bin, "ocx")
        ? (pkg.bin as Record<string, unknown>).ocx
        : undefined;
    if (typeof bin !== "string" || !bin || isAbsolute(bin)) return null;
    const binPath = resolve(canonicalRoot, bin);
    if (!pathIsContained(canonicalRoot, binPath)) return null;
    const canonicalBin = realpathSync(binPath);
    if (!pathIsContained(canonicalRoot, canonicalBin)) return null;
    const binStat = lstatSync(canonicalBin);
    if (!binStat.isFile() || binStat.isSymbolicLink()) return null;
    return { root: canonicalRoot, bin: canonicalBin };
  } catch {
    return null;
  }
}

function packageRootFromExecutable(executable: string, name: string, version?: string): string | null {
  const trimmed = executable.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || !isAbsolute(trimmed)) return null;
  try {
    const wrapperName = basename(trimmed).toLowerCase();
    if (wrapperName !== "ocx" && wrapperName !== "ocx.cmd" && wrapperName !== "ocx.exe") return null;
    const realExecutable = realpathSync(trimmed);
    const executableStat = lstatSync(realExecutable);
    if (!executableStat.isFile() || executableStat.isSymbolicLink()) return null;
    const directPackageRoot = resolve(dirname(realExecutable), "..");
    const direct = validatePackageRoot(directPackageRoot, name, version);
    if (direct?.bin === realExecutable) return direct.root;

    const imageRoot = realpathSync(resolve(dirname(trimmed), ".."));
    const imageBinRoot = realpathSync(join(imageRoot, "bin"));
    if (!pathIsContained(imageRoot, imageBinRoot)) return null;
    if (!pathIsContained(imageBinRoot, realExecutable)) return null;
    const imageLibRoot = realpathSync(join(imageRoot, "lib"));
    if (!pathIsContained(imageRoot, imageLibRoot)) return null;
    const nodeModulesRoot = realpathSync(join(imageLibRoot, "node_modules"));
    if (!pathIsContained(imageLibRoot, nodeModulesRoot)
      || !pathIsContained(imageRoot, nodeModulesRoot)) return null;
    const voltaPackageRoot = realpathSync(resolve(nodeModulesRoot, ...name.split("/")));
    if (!pathIsContained(nodeModulesRoot, voltaPackageRoot)
      || !pathIsContained(imageRoot, voltaPackageRoot)) return null;
    return validatePackageRoot(voltaPackageRoot, name, version)?.root ?? null;
  } catch {
    return null;
  }
}

function expectedWindowsNpmShim(packageBin: string, npmPrefix: string): string | null {
  if (!pathIsContained(npmPrefix, packageBin)) return null;
  const target = relative(npmPrefix, packageBin).replace(/[\\/]/g, "\\");
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    "IF EXIST \"%dp0%\\node.exe\" (",
    "  SET \"_prog=%dp0%\\node.exe\"",
    ") ELSE (",
    "  SET \"_prog=node\"",
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\${target}\" %*`,
    "",
  ].join("\n");
}

function executableSelectsPackage(
  executable: string | null,
  packageBin: string,
  npmGlobalRoot: string,
  platform: NodeJS.Platform,
): boolean {
  if (typeof executable !== "string") return false;
  const trimmed = executable.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || !isAbsolute(trimmed)) return false;
  try {
    const canonicalExecutable = realpathSync(trimmed);
    const stat = lstatSync(canonicalExecutable);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (canonicalExecutable === packageBin) return true;
    if (platform !== "win32") return false;

    const launcherStat = lstatSync(trimmed);
    if (!launcherStat.isFile() || launcherStat.isSymbolicLink()
      || launcherStat.size > MAX_WINDOWS_NPM_SHIM_BYTES
      || basename(canonicalExecutable).toLowerCase() !== "ocx.cmd") return false;
    const npmPrefix = realpathSync(dirname(npmGlobalRoot));
    if (dirname(canonicalExecutable).toLowerCase() !== npmPrefix.toLowerCase()) return false;
    const expected = expectedWindowsNpmShim(packageBin, npmPrefix);
    if (!expected) return false;
    const source = readFileSync(canonicalExecutable, "utf8");
    if (source.includes("\0")) return false;
    return source.replace(/\r\n/g, "\n") === expected;
  } catch {
    return false;
  }
}

function selectedExecutablePath(command: string, platform: NodeJS.Platform): string | null {
  if (platform !== "win32") return Bun.which(command);
  const resolved = resolveWindowsCommand(command);
  return isAbsolute(resolved) ? resolved : null;
}

export function resolveActiveInstalledPackageRoot(
  name: string,
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
  options: InstalledPackageRootOptions = {},
): string {
  if (!packageNameSafe(name)) throw new Error("invalid installed package name");
  const platform = options.platform ?? process.platform;
  const findExecutable = options.findExecutable ?? (command => selectedExecutablePath(command, platform));
  const volta = runCommand(["volta", "which", "ocx"]);
  const npmSelectionProofRequired = volta.status === 0;
  if (volta.status === 0) {
    const packageRoot = packageRootFromExecutable(volta.stdout, name);
    if (packageRoot) return packageRoot;
  } else if (volta.status !== -1 || volta.errorCode !== "ENOENT") {
    throw new Error(`could not locate the active installed package ${name}`);
  }

  const npmRoot = runCommand(["npm", "root", "-g"]);
  const globalRootOutput = npmRoot.stdout.trim();
  if (npmRoot.status === 0
    && globalRootOutput.length > 0
    && !/[\r\n]/.test(globalRootOutput)
    && isAbsolute(globalRootOutput)) {
    try {
      const globalRoot = realpathSync(globalRootOutput);
      const packageRoot = realpathSync(resolve(globalRoot, ...name.split("/")));
      if (pathIsContained(globalRoot, packageRoot)) {
        const validated = validatePackageRoot(packageRoot, name);
        if (validated
          && (!npmSelectionProofRequired
            || executableSelectsPackage(findExecutable("ocx"), validated.bin, globalRoot, platform))) {
          return validated.root;
        }
      }
    } catch {
      // The fixed failure below deliberately omits private paths and command diagnostics.
    }
  }

  throw new Error(`could not locate the active installed package ${name}`);
}

function sameCanonicalPath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

export function validatedPackageCli(packageRoot: string): string | null {
  try {
    const cli = resolve(packageRoot, "src", "cli", "index.ts");
    if (!pathIsContained(packageRoot, cli)) return null;
    const canonicalCli = realpathSync(cli);
    if (!pathIsContained(packageRoot, canonicalCli)) return null;
    const stat = lstatSync(canonicalCli);
    return stat.isFile() && !stat.isSymbolicLink() ? canonicalCli : null;
  } catch {
    return null;
  }
}

function launcherForInstalledPackage(
  packageRoot: string,
  name: string,
  version: string,
  runCommand: (command: string[]) => CapturedCommandResult,
  options: InstalledPackageRootOptions,
): string | null {
  const platform = options.platform ?? process.platform;
  const findExecutable = options.findExecutable ?? (command => selectedExecutablePath(command, platform));
  const volta = runCommand(["volta", "which", "ocx"]);
  if (volta.status === 0) {
    const candidate = volta.stdout.trim();
    const selectedRoot = packageRootFromExecutable(candidate, name, version);
    if (selectedRoot && sameCanonicalPath(selectedRoot, packageRoot)) return candidate;
  } else if (volta.status !== -1 || volta.errorCode !== "ENOENT") {
    throw new Error(`could not locate the launcher for installed package ${name}@${version}`);
  }

  const npmRoot = runCommand(["npm", "root", "-g"]);
  const globalRootOutput = npmRoot.stdout.trim();
  if (npmRoot.status !== 0 || !globalRootOutput || /[\r\n]/.test(globalRootOutput) || !isAbsolute(globalRootOutput)) {
    return null;
  }
  try {
    const globalRoot = realpathSync(globalRootOutput);
    const selected = findExecutable("ocx");
    const validated = validatePackageRoot(packageRoot, name, version);
    if (validated && executableSelectsPackage(selected, validated.bin, globalRoot, platform)) return selected;
  } catch {
    return null;
  }
  return null;
}

export function resolveLocalInstallRuntime(
  packageRoot: string,
  name: string,
  version: string,
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
  options: InstalledPackageRootOptions = {},
): LocalInstallRuntime {
  const validated = validatePackageRoot(packageRoot, name, version);
  const cli = validated ? validatedPackageCli(validated.root) : null;
  const launcher = validated
    ? launcherForInstalledPackage(validated.root, name, version, runCommand, options)
    : null;
  if (!validated || !cli || !launcher) {
    throw new Error(`could not bind local install runtime to ${name}@${version}`);
  }
  if ((options.platform ?? process.platform) !== "win32"
    && stableLauncherEntry({ env: { PATH: dirname(launcher) } }) !== resolve(launcher)) {
    throw new Error(`could not bind local install runtime to ${name}@${version}: launcher is not executable`);
  }
  return { command: [process.execPath, cli], launcherPath: launcher };
}

export function resolveCurrentLocalInstallRuntime(
  packageRoot: string,
  name: string,
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
  options: InstalledPackageRootOptions = {},
): { runtime: LocalInstallRuntime; version: string } {
  const identity = parsePackageIdentity(readFileSync(join(packageRoot, "package.json"), "utf8"));
  if (identity.name !== name) throw new Error("active package identity did not match local install target");
  return {
    runtime: resolveLocalInstallRuntime(packageRoot, identity.name, identity.version, runCommand, options),
    version: identity.version,
  };
}

export function createCachedLookupRunner(
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
): (command: string[]) => CapturedCommandResult {
  const cache = new Map<string, CapturedCommandResult>();
  return command => {
    const key = command.join("\0");
    const cached = cache.get(key);
    if (cached) return cached;
    const result = runCommand(command);
    cache.set(key, result);
    return result;
  };
}
