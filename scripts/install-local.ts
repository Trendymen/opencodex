import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commandInvocation, resolveWindowsCommand } from "../src/lib/win-exec";
import {
  diagnoseService,
  probeLaunchdLoadState,
  probeServiceInstallation,
  probeWindowsSchedulerTask,
  proxyStillLiveAfterStop,
  launchctlLoadFailed,
  runLaunchctl,
  stableLauncherEntry,
  type ServiceDiagnostic,
  type ServiceInstallationProbe,
} from "../src/service";
import { DEFAULT_PROBE_TIMEOUT_MS, findLiveProxy, probeReadiness, proxyIdentityAt } from "../src/server/proxy-liveness";
import { statusWinswRaw, type WinswStatus } from "../src/lib/winsw";
import { getConfigDir } from "../src/config";
import { FORK_FAST_WINDOWS_STOP_ENV } from "../src/fork/windows-fast-stop-native";
import { STOP_TEARDOWN_HANDED_OVER_EXIT_CODE } from "../src/update/stop-contract.mjs";
import { UPDATE_TEARDOWN_HANDOVER_ENV, withoutUpdateTeardownHandover } from "../src/update/teardown-handover";
import { openLauncherActivation } from "../src/update/launcher-update-flow.mjs";
import { generateCompatibilityVersionManifest } from "./generate-compatibility-version";
import { normalizePackageModes } from "./prepare-package";
import { writeUpdateContract } from "./update-contract";
import {
  assertRootManifestUnchanged,
  defaultLocalPackageStageOptions,
  LOCAL_PREP_PREFIX,
  prepareDirectLocalPackage,
  type LocalPackageStageOptions,
  type PreparedLocalPackage,
} from "./install-local-vendor";
import {
  installedPackageVersion,
  launcherUsableAfterNpmUpdate,
  transactionalNpmUpdate,
  verifyInstallTree,
} from "../src/update/transactional-install.mjs";
import { createVoltaRegistrationSync } from "./install-local-volta";
import {
  GUI_SIDEBAR_VERSION_PATCH,
  assertGuiSidebarVersion,
  patchBuiltGuiSidebarVersion,
} from "./install-local-gui-patch";

export { assertGuiSidebarVersion, patchBuiltGuiSidebarVersion };

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const GUI_FONT_STACK = '--font-ui:"OpenAI Sans", "Noto Sans SC", "Microsoft YaHei UI"';
const GUI_FONT_DECLARATION = /--font-ui:(?:"OpenAI Sans"[^;}]*|"Geist Variable",\s*"Wanted Sans Variable",\s*-apple-system,\s*BlinkMacSystemFont,\s*"Segoe UI",\s*system-ui,\s*sans-serif(?=[;}]))/g;
const ANY_GUI_FONT_DECLARATION = /--font-ui:[^;}]*/g;
const GUI_LOGS_SCROLL_RULE = ".logs-table-wrap{position:relative}";
const GUI_LOGS_SCROLL_PATCH = `\n/* install-local: logs scroll */\n${GUI_LOGS_SCROLL_RULE}\n`;
const GUI_LOGS_TABLE_RULE = /(?:^|[{}])\s*\.logs-table-wrap\s*\{/;

export function patchBuiltGuiFontStack(
  assetsDir = join(root, "gui", "dist", "assets"),
): { files: number; replacements: number } {
  if (!existsSync(assetsDir)) {
    throw new Error("built GUI assets directory not found: gui/dist/assets");
  }
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error("built GUI assets path must be a regular directory: gui/dist/assets");
  }
  let files = 0;
  let replacements = 0;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
    const cssPath = join(assetsDir, entry.name);
    const css = readFileSync(cssPath, "utf8");
    const matches = css.match(GUI_FONT_DECLARATION);
    if (!matches?.length) continue;
    const patched = css.replace(GUI_FONT_DECLARATION, GUI_FONT_STACK);
    writeFileSync(cssPath, patched, "utf8");
    files += 1;
    replacements += matches.length;
  }
  if (files === 0) throw new Error("built GUI CSS contains no --font-ui declaration to patch");
  assertGuiFontStack(assetsDir, "built gui/dist/assets");
  return { files, replacements };
}

export function assertGuiFontStack(assetsDir: string, label = "gui/dist/assets"): void {
  if (!existsSync(assetsDir)) throw new Error(`${label} not found`);
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
  let declarations = 0;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".css")) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${label} contains a non-regular CSS entry`);
    }
    const cssPath = join(assetsDir, entry.name);
    const css = readFileSync(cssPath, "utf8");
    const found = css.match(ANY_GUI_FONT_DECLARATION) ?? [];
    declarations += found.length;
    if (found.some(declaration => declaration !== GUI_FONT_STACK)) {
      throw new Error(`${label} contains a non-canonical --font-ui declaration`);
    }
  }
  if (declarations === 0) throw new Error(`${label} contains no --font-ui declaration`);
}

function guiLogsScrollTargets(assetsDir: string, label: string): { path: string; css: string }[] {
  if (!existsSync(assetsDir)) throw new Error(`${label} not found`);
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
  const targets: { path: string; css: string }[] = [];
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".css")) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${label} contains a non-regular CSS entry`);
    }
    const path = join(assetsDir, entry.name);
    const css = readFileSync(path, "utf8");
    if (GUI_LOGS_TABLE_RULE.test(css.split(GUI_LOGS_SCROLL_PATCH).join(""))) targets.push({ path, css });
  }
  if (targets.length === 0) throw new Error(`${label} contains no .logs-table-wrap declaration`);
  return targets;
}

export function patchBuiltGuiLogsScroll(
  assetsDir = join(root, "gui", "dist", "assets"),
  label = "built gui/dist/assets",
): void {
  const targets = guiLogsScrollTargets(assetsDir, label);
  for (const { css } of targets) {
    if (css.includes(GUI_LOGS_SCROLL_PATCH) && (!css.endsWith(GUI_LOGS_SCROLL_PATCH)
      || css.indexOf(GUI_LOGS_SCROLL_PATCH) !== css.lastIndexOf(GUI_LOGS_SCROLL_PATCH))) {
      throw new Error(`${label} contains a misplaced logs table scroll patch`);
    }
  }
  for (const { path, css } of targets) {
    if (!css.trimEnd().endsWith(GUI_LOGS_SCROLL_RULE)) appendFileSync(path, GUI_LOGS_SCROLL_PATCH, "utf8");
  }
  assertGuiLogsScroll(assetsDir, label);
}

export function assertGuiLogsScroll(assetsDir: string, label = "gui/dist/assets"): void {
  for (const { css } of guiLogsScrollTargets(assetsDir, label)) {
    if (!css.trimEnd().endsWith(GUI_LOGS_SCROLL_RULE)
      || (css.includes(GUI_LOGS_SCROLL_PATCH) && (!css.endsWith(GUI_LOGS_SCROLL_PATCH)
        || css.indexOf(GUI_LOGS_SCROLL_PATCH) !== css.lastIndexOf(GUI_LOGS_SCROLL_PATCH)))) {
      throw new Error(`${label} is missing the logs table scroll patch at the end of a target CSS file`);
    }
  }
}

export function localInstallRestartArgs(serviceWasInstalled: boolean): string[] {
  return serviceWasInstalled ? ["ocx", "service", "repair"] : ["ocx", "start"];
}

export function launchdProxyPlistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", "com.opencodex.proxy.plist");
}

/** Narrow seams for command execution and launchd plist updates. */
type InstallLocalRunOptions = { allowFailure?: boolean; allowedExitCodes?: readonly number[]; env?: NodeJS.ProcessEnv };
type InstallLocalRun = (command: string[], options?: InstallLocalRunOptions) => void;
type LaunchdPlistWriteDeps = {
  patch?: (path: string) => void;
  validate?: (path: string) => void;
};

type CapturedCommandResult = { status: number; stdout: string; stderr: string; errorCode?: string };

function decodeCommandOutput(value: Uint8Array | string | undefined): string {
  if (typeof value === "string") return value;
  return value ? new TextDecoder().decode(value) : "";
}

function runCaptured(command: string[], env = process.env): CapturedCommandResult {
  const [executable, ...args] = command;
  const invocation = commandInvocation(executable ?? "", args);
  try {
    const result = Bun.spawnSync([invocation.file, ...invocation.args], {
      cwd: root,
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

const LAUNCHD_DEBUG_ENV_KEYS = ["OCX_DEBUG", "OCX_PROVIDER_TEXT_DEBUG"] as const;

export function plistHasProviderDebug(
  plistPath: string,
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
): boolean {
  const result = runCommand(["plutil", "-extract", "EnvironmentVariables", "json", "-o", "-", plistPath]);
  if (result.status !== 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  return LAUNCHD_DEBUG_ENV_KEYS.every(key => (
    Object.prototype.hasOwnProperty.call(record, key) && record[key] === "1"
  ));
}

function patchProviderDebugWithPlutil(plistPath: string): void {
  for (const key of LAUNCHD_DEBUG_ENV_KEYS) {
    const keyPath = `EnvironmentVariables.${key}`;
    const replace = runCaptured(["plutil", "-replace", keyPath, "-string", "1", plistPath]);
    if (replace.status === 0) continue;
    const insert = runCaptured(["plutil", "-insert", keyPath, "-string", "1", plistPath]);
    if (insert.status !== 0) {
      const detail = insert.stderr.trim() || replace.stderr.trim() || `exit ${insert.status}`;
      throw new Error(`could not set ${key} in launchd plist: ${detail}`);
    }
  }
}

function validateProviderDebugPlist(plistPath: string): void {
  const result = runCaptured(["plutil", "-lint", plistPath]);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    throw new Error(`launchd plist validation failed: ${detail}`);
  }
}

function replaceLaunchdPlistAtomically(
  plistPath: string,
  contents: Uint8Array,
  mode: number,
  mutate?: (temporary: string) => void,
): void {
  const temporary = `${plistPath}.ocx.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode, flag: "wx" });
    chmodSync(temporary, mode);
    mutate?.(temporary);
    chmodSync(temporary, mode);
    renameSync(temporary, plistPath);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/** Atomically make the current macOS launchd plist default to provider debug on. */
export function ensureProviderDebugLaunchdDefault(
  plistPath = launchdProxyPlistPath(),
  deps: LaunchdPlistWriteDeps = {},
): boolean {
  if (process.platform !== "darwin") return false;
  if (!existsSync(plistPath)) throw new Error(`launchd plist not found: ${plistPath}`);
  const stat = lstatSync(plistPath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("launchd plist must be a regular file");
  if (plistHasProviderDebug(plistPath)) {
    chmodSync(plistPath, 0o600);
    return false;
  }

  const current = readFileSync(plistPath);
  replaceLaunchdPlistAtomically(plistPath, current, 0o600, temporary => {
    (deps.patch ?? patchProviderDebugWithPlutil)(temporary);
    (deps.validate ?? validateProviderDebugPlist)(temporary);
  });
  return true;
}

/** Reload launchd only when install-local changed the service definition. */
export function refreshProviderDebugLaunchd(
  plistPath = launchdProxyPlistPath(),
  deps: LaunchdPlistWriteDeps & { launchctl?: typeof runLaunchctl } = {},
): void {
  if (process.platform !== "darwin") return;
  if (!ensureProviderDebugLaunchdDefault(plistPath, deps)) return;
  const launchctl = deps.launchctl ?? runLaunchctl;
  const unloaded = launchctl(["unload", plistPath]);
  if (!unloaded.ok) {
    throw new Error(`launchctl could not unload ${plistPath}: ${unloaded.stderr || "command failed"}`);
  }
  const loaded = launchctl(["load", "-w", plistPath]);
  if (!loaded.ok || launchctlLoadFailed(loaded.stderr)) {
    throw new Error(`launchctl could not load ${plistPath}: ${loaded.stderr || "command failed"}`);
  }
}

export function localInstallRestartEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = platform === "darwin"
    ? { ...env, OCX_DEBUG: "1", OCX_PROVIDER_TEXT_DEBUG: "1" }
    : { ...env };
  delete next[UPDATE_TEARDOWN_HANDOVER_ENV];
  delete next[FORK_FAST_WINDOWS_STOP_ENV];
  delete next.OCX_WINDOWS_UPDATE_STOP;
  return next;
}

export type LocalInstallRuntime = {
  command: [string, string];
  launcherPath: string;
};

function pathStartsWithDir(pathValue: string | undefined, dir: string, platform: NodeJS.Platform): boolean {
  if (!pathValue) return false;
  const first = pathValue.split(delimiter, 1)[0] ?? "";
  return platform === "win32"
    ? first.toLowerCase() === dir.toLowerCase()
    : first === dir;
}

function localInstallRuntimeEnv(
  runtime: LocalInstallRuntime,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!isAbsolute(runtime.command[0]) || !isAbsolute(runtime.command[1]) || !isAbsolute(runtime.launcherPath)) {
    throw new Error("local install runtime must use absolute paths");
  }
  const launcherDir = dirname(runtime.launcherPath);
  const path = !env.PATH
    ? launcherDir
    : pathStartsWithDir(env.PATH, launcherDir, platform)
      ? env.PATH
      : `${launcherDir}${delimiter}${env.PATH}`;
  return localInstallRestartEnv({ ...env, PATH: path }, platform);
}

export function localInstallAfterReplace(
  serviceWasInstalled: boolean,
  restart: boolean,
  ensure: () => void = () => { ensureProviderDebugLaunchdDefault(); },
  platform: NodeJS.Platform = process.platform,
): void {
  if (!restart && serviceWasInstalled && platform === "darwin") ensure();
}

export function restartLocalInstall(
  serviceWasInstalled: boolean,
  deps: { run?: InstallLocalRun; refresh?: () => void } = {},
  platform: NodeJS.Platform = process.platform,
  runtime?: LocalInstallRuntime,
): void {
  const runCommand = deps.run ?? run;
  const args = localInstallRestartArgs(serviceWasInstalled);
  const baseEnv = runtime
    ? localInstallRuntimeEnv(runtime, process.env, platform)
    : localInstallRestartEnv(process.env, platform);
  const env: NodeJS.ProcessEnv = serviceWasInstalled && platform === "win32"
    ? { ...baseEnv, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_ACL_BATCH_RESTRICTIONS: "1" }
    : baseEnv;
  runCommand(runtime ? [...runtime.command, ...args.slice(1)] : args, { env });
  if (serviceWasInstalled && platform === "darwin") (deps.refresh ?? refreshProviderDebugLaunchd)();
}

const LOCAL_INSTALL_READY_TIMEOUT_MS = 30_000;
const LOCAL_INSTALL_READY_POLL_MS = 150;

type LocalInstallReadinessDeps = {
  findLive?: typeof findLiveProxy;
  probe?: typeof probeReadiness;
  identity?: typeof proxyIdentityAt;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

// 将剩余预算收束到单次探测允许的上限内
function capIoTimeout(remainingMs: number): number {
  return Math.max(1, Math.min(remainingMs, DEFAULT_PROBE_TIMEOUT_MS));
}

/** 进程内轮询等待代理就绪并校验版本号。 */
export async function verifyLocalInstallReadiness(
  runtime: LocalInstallRuntime,
  expectedVersion: string,
  deps: LocalInstallReadinessDeps = {},
): Promise<void> {
  localInstallRuntimeEnv(runtime);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const findLive = deps.findLive ?? findLiveProxy;
  const readinessProbe = deps.probe ?? probeReadiness;
  const identityProbe = deps.identity ?? proxyIdentityAt;
  const timeoutMs = deps.timeoutMs ?? LOCAL_INSTALL_READY_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  let lastStatus: "pending" | "unreachable" = "unreachable";

  for (;;) {
    const remainingBeforeFind = deadline - now();
    if (remainingBeforeFind <= 0) break;
    const live = await findLive({
      deadlineAt: deadline,
      nowFn: now,
      timeoutMs: capIoTimeout(remainingBeforeFind),
      verifyPidFn: () => null,
    });
    let clock = now();
    if (clock >= deadline) break;
    if (live) {
      if (live.version !== expectedVersion) {
        throw new Error(`packaged proxy version did not match expected ${expectedVersion}`);
      }
      const remainingBeforeProbe = deadline - clock;
      const p = await readinessProbe(
        live.port,
        { hostname: live.hostname, expectedPid: live.pid ?? undefined },
        { timeoutMs: capIoTimeout(remainingBeforeProbe) },
      );
      clock = now();
      if (clock >= deadline) break;
      if (p?.status === "failed") {
        throw new Error("packaged proxy readiness failed during startup sync");
      }
      if (p?.ready === true && p.port === live.port && live.version === expectedVersion) {
        if (live.pid !== null) {
          if (p.pid === live.pid) return;
        } else {
          const remainingBeforeIdentity = deadline - clock;
          if (remainingBeforeIdentity <= 0) break;
          const identity = await identityProbe(
            live.port,
            { hostname: live.hostname, expectedPid: p.pid },
            {
              deadlineAt: deadline,
              nowFn: now,
              timeoutMs: capIoTimeout(remainingBeforeIdentity),
            },
          );
          clock = now();
          if (clock >= deadline) break;
          if (identity && identity.version !== expectedVersion) {
            throw new Error(`packaged proxy version did not match expected ${expectedVersion}`);
          }
          if (identity?.pid === p.pid && identity.version === expectedVersion) {
            return;
          }
        }
      }
      lastStatus = p?.status === "pending" ? "pending" : "unreachable";
    } else {
      lastStatus = "unreachable";
    }
    const remainingForSleep = deadline - clock;
    if (remainingForSleep <= 0) break;
    await sleep(Math.min(LOCAL_INSTALL_READY_POLL_MS, remainingForSleep));
  }
  throw new Error(`packaged proxy did not become ready (${lastStatus})`);
}

type LocalServiceInstallationProbe = Pick<ServiceInstallationProbe, "state" | "detail">;

function probeLocalServiceInstallation(): LocalServiceInstallationProbe {
  if (process.platform !== "win32") return probeServiceInstallation();

  let scheduler: ReturnType<typeof probeWindowsSchedulerTask>;
  try {
    scheduler = probeWindowsSchedulerTask();
  } catch (error) {
    return { state: "unknown", detail: `Task Scheduler: ${error instanceof Error ? error.message : String(error)}` };
  }

  let native: WinswStatus;
  try {
    native = statusWinswRaw();
  } catch (error) {
    return { state: "unknown", detail: `WinSW: ${error instanceof Error ? error.message : String(error)}` };
  }

  if (scheduler.status === "unknown" || native === "unknown") {
    const detail = [
      scheduler.status === "unknown" ? `Task Scheduler: ${scheduler.detail}` : null,
      native === "unknown" ? "WinSW status could not be determined" : null,
    ].filter((part): part is string => Boolean(part)).join("; ");
    return { state: "unknown", detail };
  }
  return {
    state: scheduler.status === "present" || native === "started" || native === "stopped"
      ? "installed"
      : "absent",
  };
}

export function requireKnownServiceInstallation(probe: LocalServiceInstallationProbe): boolean {
  if (probe.state === "unknown") {
    throw new Error(
      `Background service state is unknown; refusing to replace the package.${probe.detail ? ` ${probe.detail}` : ""}`,
    );
  }
  return probe.state === "installed";
}

export function assertNoRunningService(
  diagnostic: Pick<ServiceDiagnostic, "running" | "backend">,
): void {
  // Windows Task Scheduler remains enabled after its current task instance stops;
  // that registration is intentionally preserved for the post-install repair.
  const schedulerRegistrationOnly = diagnostic.backend === "scheduler";
  if (diagnostic.running && !schedulerRegistrationOnly) {
    throw new Error("Background service is still loaded after ocx stop; refusing to replace the package.");
  }
}

export interface LocalInstallLifecycleDeps {
  stop: () => void | Promise<void>;
  verifyStopped: () => void | Promise<void>;
  replace: () => void | Promise<void>;
  afterReplace?: () => void | Promise<void>;
  beforeComplete?: () => void | Promise<void>;
  restart: () => void | Promise<void>;
  ready: () => void | Promise<void>;
}

export type PreparedLocalStageOptions = Readonly<{
  platform?: NodeJS.Platform;
  renameSync?: typeof renameSync;
  stateHome?: string;
}>;

export function replacePreparedLocalPackage(
  packageDir: string,
  name: string,
  version: string,
  prepared: Pick<PreparedLocalPackage, "prepRoot" | "packageDir">,
  log: (line: string) => void = () => {},
  stageOptions?: PreparedLocalStageOptions,
): void {
  const stateHome = stageOptions?.stateHome ?? getConfigDir();
  const currentVersion = installedPackageVersion(packageDir);
  if (!currentVersion) {
    throw Object.assign(
      new Error("installed package version could not be read before activation"),
      { localInstallRecoverySafe: true },
    );
  }
  let activation: ReturnType<typeof openLauncherActivation>;
  try {
    if (lstatSync(stateHome, { throwIfNoEntry: false }) === undefined) {
      mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    }
    activation = openLauncherActivation({
      home: stateHome,
      packageDir,
      currentVersion,
      targetVersion: version,
      snapshotRequired: false,
      authorize: () => true,
    });
  } catch (error) {
    throw Object.assign(
      new Error(`local package activation failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }),
      { localInstallRecoverySafe: true },
    );
  }
  let stageError: string | undefined;
  let aborted = false;
  try {
    const transaction = transactionalNpmUpdate({
      packageDir,
      pkgName: name,
      targetVersion: version,
      tag: "latest",
      stateHome,
      activation,
      runNpm: args => {
        const result = runPreparedLocalStage(args, prepared, packageDir, name, version, stageOptions);
        stageError = result.error;
        return { status: result.status };
      },
      log,
    });
    if (!transaction.ok) {
      aborted = true;
      activation.abort();
      throw Object.assign(
        new Error(`local package transaction failed (${transaction.phase}): ${stageError ?? transaction.error}`),
        { localInstallRecoverySafe: transaction.recoveryUnsafe !== true && launcherUsableAfterNpmUpdate(transaction) },
      );
    }
    activation.commit();
  } catch (error) {
    if (!aborted) {
      try { activation.abort(); } catch { /* next startup reconciles any unwritable journal */ }
    }
    throw error;
  } finally {
    activation.release();
  }
}

export async function runLocalInstallLifecycle(
  restart: boolean,
  deps: LocalInstallLifecycleDeps,
): Promise<void> {
  await deps.stop();
  await deps.verifyStopped();
  let replacementCompleted = false;
  try {
    await deps.replace();
    replacementCompleted = true;
    await deps.afterReplace?.();
    if (restart) {
      await deps.restart();
      await deps.ready();
    }
    await deps.beforeComplete?.();
  } catch (replaceError) {
    if (replacementCompleted) throw new AggregateError(
      [replaceError], "local package was replaced; a later step failed and the previous package was not automatically restored",
    );
    const recoverySafe = !!replaceError && typeof replaceError === "object"
      && "localInstallRecoverySafe" in replaceError
      && replaceError.localInstallRecoverySafe === true;
    if (restart && recoverySafe) {
      try {
        await deps.restart();
        await deps.ready();
      } catch (restartError) {
        throw new AggregateError([replaceError, restartError], "local package replacement failed and the previous proxy mode could not be restored");
      }
    }
    throw replaceError;
  }
}

export async function runLocalInstallLifecycleWithManifestGuard(
  restart: boolean,
  deps: LocalInstallLifecycleDeps,
  assertManifest: (phase: string) => void,
): Promise<void> {
  assertManifest("local install stop admission");
  await runLocalInstallLifecycle(restart, {
    stop: deps.stop,
    verifyStopped: deps.verifyStopped,
    replace: async () => {
      try {
        assertManifest("local install stop verification");
        assertManifest("global package replacement admission");
      } catch (error) {
        throw Object.assign(new Error("source manifest changed before package replacement", { cause: error }), { localInstallRecoverySafe: true });
      }
      return await deps.replace();
    },
    afterReplace: deps.afterReplace,
    restart: deps.restart,
    ready: deps.ready,
    beforeComplete: () => { assertManifest("local install lifecycle completion"); },
  });
}

function run(command: string[], options?: InstallLocalRunOptions): void {
  const [executable, ...args] = command;
  const invocation = commandInvocation(executable ?? "", args);
  const result = Bun.spawnSync([invocation.file, ...invocation.args], {
    cwd: root,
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

const SAFE_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SAFE_PACKAGE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/;
const MAX_PACKAGE_NAME_CHARS = 214;

function packageNameSafe(name: string): boolean {
  return name.length <= MAX_PACKAGE_NAME_CHARS && SAFE_PACKAGE_NAME.test(name);
}

function packageIdentitySafe(name: string, version: string): boolean {
  return packageNameSafe(name)
    && SAFE_PACKAGE_VERSION.test(version);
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
  const pkg = parsed as {
    name?: unknown;
    version?: unknown;
  };
  if (typeof pkg.name !== "string" || typeof pkg.version !== "string"
    || !packageIdentitySafe(pkg.name, pkg.version)) {
    throw new Error("invalid package.json identity");
  }
  return { name: pkg.name, version: pkg.version };
}

function pathIsContained(rootPath: string, childPath: string): boolean {
  const child = relative(rootPath, childPath);
  return child.length > 0 && !child.startsWith("..") && !isAbsolute(child);
}

type ValidatedPackageRoot = { root: string; bin: string };

function validatePackageRoot(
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

const MAX_WINDOWS_NPM_SHIM_BYTES = 16 * 1024;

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

type InstalledPackageRootOptions = {
  platform?: NodeJS.Platform;
  findExecutable?: (command: string) => string | null;
};

export function resolveInstalledPackageRoot(
  name: string,
  version: string,
  runCommand: (command: string[]) => CapturedCommandResult = runCaptured,
  options: InstalledPackageRootOptions = {},
): string {
  if (!packageIdentitySafe(name, version)) {
    throw new Error("invalid installed package identity");
  }
  const platform = options.platform ?? process.platform;
  const findExecutable = options.findExecutable ?? (command => selectedExecutablePath(command, platform));
  const volta = runCommand(["volta", "which", "ocx"]);
  const npmSelectionProofRequired = volta.status === 0;
  if (volta.status === 0) {
    const packageRoot = packageRootFromExecutable(volta.stdout, name, version);
    if (packageRoot) return packageRoot;
  } else if (volta.status !== -1 || volta.errorCode !== "ENOENT") {
    throw new Error(`could not locate the installed package matching ${name}@${version}`);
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
        const validated = validatePackageRoot(packageRoot, name, version);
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

  throw new Error(`could not locate the installed package matching ${name}@${version}`);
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

function validatedPackageCli(packageRoot: string): string | null {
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

export type LocalInstallerOptions = Readonly<{
  restart: boolean;
  forceGui: boolean;
}>;

export function parseLocalInstallerArgs(args: readonly string[]): LocalInstallerOptions | null {
  let restart = true;
  let forceGui = false;
  const seen = new Set<string>();
  for (const arg of args) {
    if (seen.has(arg)) return null;
    if (arg === "--no-restart") {
      seen.add(arg);
      restart = false;
    } else if (arg === "--force-gui") {
      seen.add(arg);
      forceGui = true;
    } else {
      return null;
    }
  }
  return { restart, forceGui };
}

const GUI_FINGERPRINT_CACHE_SCHEMA = 1;
const GUI_FINGERPRINT_CACHE_REL = join(".tmp", "install-local-gui-fingerprint.json");
const GUI_INPUT_EXCLUDED_NAMES = new Set(["node_modules", "dist", ".vite", "dist-ssr", ".DS_Store", "Thumbs.db"]);
const GUI_DIST_EXCLUDED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const GUI_FINGERPRINT_HEX = /^[0-9a-f]{64}$/;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export type GuiFingerprintCache = Readonly<{
  schema: 1;
  inputFingerprint: string;
  distFingerprint: string;
}>;

function isRegularDirectoryPath(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  const stat = lstatSync(dirPath);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

function collectSortedRegularFiles(
  baseDir: string,
  excludedNames: ReadonlySet<string>,
): Array<{ rel: string; path: string }> {
  if (!isRegularDirectoryPath(baseDir)) {
    throw new Error(`expected regular directory: ${basename(baseDir)}`);
  }
  const files: Array<{ rel: string; path: string }> = [];
  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (excludedNames.has(entry.name)) continue;
      const fullPath = join(currentDir, entry.name);
      let isLink = entry.isSymbolicLink();
      let isDir = !isLink && entry.isDirectory();
      let isFile = !isLink && !isDir && entry.isFile();
      if ((!isLink && isDir && process.platform === "win32") || (!isLink && !isDir && !isFile)) {
        const stat = lstatSync(fullPath);
        isLink = stat.isSymbolicLink();
        isDir = !isLink && stat.isDirectory();
        isFile = !isLink && !isDir && stat.isFile();
      }
      if (isLink) {
        throw new Error(`unexpected symlink in fingerprinted tree: ${entry.name}`);
      }
      if (isDir) {
        walk(fullPath);
      } else if (isFile) {
        const rel = relative(baseDir, fullPath).replaceAll("\\", "/");
        files.push({ rel, path: fullPath });
      } else {
        throw new Error(`unexpected non-regular entry in fingerprinted tree: ${entry.name}`);
      }
    }
  };
  walk(baseDir);
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  return files;
}

const GUI_SOURCE_TRANSPILERS: Record<string, Bun.Transpiler> = {
  ".ts": new Bun.Transpiler({ loader: "ts" }),
  ".mts": new Bun.Transpiler({ loader: "ts" }),
  ".cts": new Bun.Transpiler({ loader: "ts" }),
  ".tsx": new Bun.Transpiler({ loader: "tsx" }),
  ".js": new Bun.Transpiler({ loader: "js" }),
  ".mjs": new Bun.Transpiler({ loader: "js" }),
  ".cjs": new Bun.Transpiler({ loader: "js" }),
  ".jsx": new Bun.Transpiler({ loader: "jsx" }),
};

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "typeof", "in", "of", "case", "throw", "yield", "await", "new", "delete", "void", "else", "do",
]);

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Extract relative module specifiers from JS/TS source, including `import type`,
 * `export type`, multiline `import`/`export ... from`, side-effect `import`, and
 * `import("...")` expressions while skipping comments and unrelated literals.
 */
function scanRelativeModuleSpecifiers(code: string): string[] {
  type Token = { kind: "id" | "punct" | "str" | "other"; value: string };
  const specifiers: string[] = [];
  let prev3: Token | null = null;
  let prev2: Token | null = null;
  let prev1: Token | null = null;
  let canStartRegex = true;
  const templateBraceDepths: number[] = [];

  const pushToken = (token: Token, regexAfter: boolean): void => {
    if (token.kind === "str" && token.value.startsWith(".")) {
      const fromImportExport = prev1?.kind === "id" && prev1.value === "from"
        && !(prev2?.kind === "punct" && prev2.value === ".");
      const bareImport = prev1?.kind === "id" && prev1.value === "import"
        && !(prev2?.kind === "punct" && prev2.value === ".");
      const callImport = prev1?.kind === "punct" && prev1.value === "("
        && prev2?.kind === "id" && prev2.value === "import"
        && !(prev3?.kind === "punct" && prev3.value === ".");
      if (fromImportExport || bareImport || callImport) {
        specifiers.push(token.value);
      }
    }
    prev3 = prev2;
    prev2 = prev1;
    prev1 = token;
    canStartRegex = regexAfter;
  };

  let i = 0;
  const n = code.length;
  const skipTemplateTail = (): void => {
    while (i < n) {
      const ch = code.charCodeAt(i);
      if (ch === 92) { i += 2; continue; } // backslash escape
      if (ch === 96) { i += 1; pushToken({ kind: "other", value: "`" }, false); return; } // closing `
      if (ch === 36 && i + 1 < n && code.charCodeAt(i + 1) === 123) { // ${
        i += 2;
        templateBraceDepths.push(0);
        pushToken({ kind: "punct", value: "${" }, true);
        return;
      }
      i += 1;
    }
  };

  while (i < n) {
    const ch = code.charCodeAt(i);
    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      i += 1;
      continue;
    }
    // Comments or regex literal
    if (ch === 47) { // /
      const next = i + 1 < n ? code.charCodeAt(i + 1) : 0;
      if (next === 47) { // //
        i += 2;
        while (i < n && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) i += 1;
        continue;
      }
      if (next === 42) { // /*
        i += 2;
        while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i += 1;
        i = Math.min(n, i + 2);
        continue;
      }
      if (canStartRegex) {
        let j = i + 1;
        let inClass = false;
        let terminated = false;
        while (j < n) {
          const r = code.charCodeAt(j);
          if (r === 10 || r === 13) break;
          if (r === 92) { j += 2; continue; }
          if (r === 91) inClass = true;
          else if (r === 93) inClass = false;
          else if (r === 47 && !inClass) { j += 1; terminated = true; break; }
          j += 1;
        }
        if (terminated) {
          while (j < n && isIdentPart(code.charCodeAt(j))) j += 1;
          i = j;
          pushToken({ kind: "other", value: "/re/" }, false);
          continue;
        }
      }
      i += 1;
      pushToken({ kind: "punct", value: "/" }, true);
      continue;
    }
    // Single- or double-quoted string literal (never crosses unescaped newline so JSX apostrophes cannot swallow later imports)
    if (ch === 34 || ch === 39) {
      const quote = ch;
      let j = i + 1;
      let value = "";
      let closed = false;
      while (j < n) {
        const s = code.charCodeAt(j);
        if (s === 10 || s === 13) break;
        if (s === 92) {
          if (j + 1 < n) {
            value += code[j + 1]!;
            j += 2;
          } else {
            j += 1;
          }
          continue;
        }
        if (s === quote) {
          j += 1;
          closed = true;
          break;
        }
        value += code[j]!;
        j += 1;
      }
      if (closed) {
        i = j;
        pushToken({ kind: "str", value }, false);
      } else {
        i += 1;
      }
      continue;
    }
    // Template literal
    if (ch === 96) {
      i += 1;
      skipTemplateTail();
      continue;
    }
    // Track braces for template literal interpolations
    if (ch === 123) { // {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] = templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      i += 1;
      pushToken({ kind: "punct", value: "{" }, true);
      continue;
    }
    if (ch === 125) { // }
      if (templateBraceDepths.length > 0) {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          i += 1;
          skipTemplateTail();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
      i += 1;
      pushToken({ kind: "punct", value: "}" }, true);
      continue;
    }
    // Identifier / keyword
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      i = j;
      pushToken({ kind: "id", value: word }, REGEX_PRECEDING_KEYWORDS.has(word));
      continue;
    }
    // Numeric literal
    if (ch >= 48 && ch <= 57) {
      let j = i + 1;
      while (j < n && (isIdentPart(code.charCodeAt(j)) || code.charCodeAt(j) === 46)) j += 1;
      i = j;
      pushToken({ kind: "other", value: "0" }, false);
      continue;
    }
    // Single-character punctuation
    const punct = code[i]!;
    i += 1;
    const regexAfter = punct !== ")" && punct !== "]";
    pushToken({ kind: "punct", value: punct }, regexAfter);
  }
  return specifiers;
}

function extractRelativeModuleSpecifiers(code: string, ext: string): string[] {
  const specifiers = new Set<string>();
  const transpiler = GUI_SOURCE_TRANSPILERS[ext];
  if (transpiler) {
    try {
      for (const imp of transpiler.scanImports(code)) {
        if (imp.path.startsWith(".")) specifiers.add(imp.path);
      }
    } catch {
      // Fall back to lexical extraction below when transpiler scanning fails.
    }
  }
  for (const specifier of scanRelativeModuleSpecifiers(code)) {
    specifiers.add(specifier);
  }
  return [...specifiers];
}

function resolveRelativeModuleFile(fromFile: string, specifier: string): string | null {
  const cleaned = specifier.split(/[?#]/, 1)[0] ?? "";
  if (!cleaned.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), cleaned);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.mts"),
    join(base, "index.cts"),
    join(base, "index.js"),
    join(base, "index.jsx"),
    join(base, "index.mjs"),
    join(base, "index.cjs"),
  ];
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (base.endsWith(".jsx")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (base.endsWith(".mjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`);
  } else if (base.endsWith(".cjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`);
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate);
    if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
  }
  return null;
}

export function collectGuiSharedSrcFiles(
  packageRoot: string,
  guiFiles?: ReadonlyArray<{ rel: string; path: string; contents?: Buffer }>,
): Array<{ rel: string; path: string }> {
  const srcRoot = join(packageRoot, "src");
  if (!isRegularDirectoryPath(srcRoot)) return [];
  const canonicalSrcRoot = realpathSync(srcRoot);
  const guiDir = join(packageRoot, "gui");

  const initialFiles = guiFiles ?? (
    isRegularDirectoryPath(guiDir)
      ? collectSortedRegularFiles(guiDir, GUI_INPUT_EXCLUDED_NAMES)
      : []
  );
  const queue: Array<{ path: string; text?: string }> = [];
  for (const file of initialFiles) {
    if (!file.rel.startsWith("src/")) continue;
    if (extname(file.path) in GUI_SOURCE_TRANSPILERS) {
      queue.push({
        path: file.path,
        ...("contents" in file && file.contents ? { text: file.contents.toString("utf8") } : {}),
      });
    }
  }
  const visited = new Set<string>();
  const shared = new Map<string, string>();
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current.path)) continue;
    visited.add(current.path);
    const ext = extname(current.path);
    if (!(ext in GUI_SOURCE_TRANSPILERS)) continue;
    let code: string;
    try {
      code = current.text ?? readFileSync(current.path, "utf8");
    } catch {
      continue;
    }
    let canonicalCurrent: string | null = null;
    try {
      canonicalCurrent = realpathSync(current.path);
    } catch {
      canonicalCurrent = null;
    }
    const importerDir = dirname(canonicalCurrent ?? resolve(current.path));
    for (const specifier of extractRelativeModuleSpecifiers(code, ext)) {
      const cleaned = specifier.split(/[?#]/, 1)[0] ?? "";
      if (!cleaned.startsWith(".")) continue;
      const lexicalTarget = resolve(importerDir, cleaned);
      const insideSrcRoot = process.platform === "win32"
        ? lexicalTarget.toLowerCase() === canonicalSrcRoot.toLowerCase()
          || pathIsContained(canonicalSrcRoot.toLowerCase(), lexicalTarget.toLowerCase())
        : lexicalTarget === canonicalSrcRoot || pathIsContained(canonicalSrcRoot, lexicalTarget);
      if (!insideSrcRoot) continue;
      const target = resolveRelativeModuleFile(current.path, specifier);
      if (!target) continue;
      let canonicalTarget: string;
      try {
        canonicalTarget = realpathSync(target);
      } catch {
        continue;
      }
      if (!pathIsContained(canonicalSrcRoot, canonicalTarget)) continue;
      const rel = `src/${relative(canonicalSrcRoot, canonicalTarget).replaceAll("\\", "/")}`;
      if (!shared.has(rel)) {
        shared.set(rel, canonicalTarget);
        queue.push({ path: canonicalTarget });
      }
    }
  }
  return [...shared.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([rel, path]) => ({ rel, path }));
}

export function computeGuiInputFingerprint(packageRoot = root): string {
  const manifestRaw = readFileSync(join(packageRoot, "package.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as {
    version?: unknown;
    scripts?: Record<string, unknown>;
  };
  const version = typeof manifest.version === "string" ? manifest.version : "";
  const buildGuiScript = typeof manifest.scripts?.["build:gui"] === "string"
    ? manifest.scripts["build:gui"]
    : "";

  const guiDir = join(packageRoot, "gui");
  const files = collectSortedRegularFiles(guiDir, GUI_INPUT_EXCLUDED_NAMES);
  const hash = createHash("sha256");
  hash.update(`schema:${GUI_FINGERPRINT_CACHE_SCHEMA}\0`);
  hash.update(`version:${version}\0`);
  hash.update(`build:gui:${buildGuiScript}\0`);
  hash.update(`font:${GUI_FONT_STACK}\0`);
  hash.update(`logs-scroll:${GUI_LOGS_SCROLL_RULE}\0`);
  hash.update(`sidebar-version:${GUI_SIDEBAR_VERSION_PATCH}\0`);

  const loadedGuiFiles: Array<{ rel: string; path: string; contents: Buffer }> = [];
  for (const file of files) {
    const contents = readFileSync(file.path);
    hash.update(`gui:${file.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
    if (file.rel.startsWith("src/")) {
      loadedGuiFiles.push({ rel: file.rel, path: file.path, contents });
    }
  }

  // Vite also bundles shared pure contract modules imported from root src/.
  for (const shared of collectGuiSharedSrcFiles(packageRoot, loadedGuiFiles)) {
    const contents = readFileSync(shared.path);
    hash.update(`src:${shared.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
  }

  return hash.digest("hex");
}

export function computeGuiDistFingerprint(packageRoot = root): string | null {
  const distDir = join(packageRoot, "gui", "dist");
  if (!isRegularDirectoryPath(distDir)) {
    return null;
  }
  let files: Array<{ rel: string; path: string }>;
  try {
    files = collectSortedRegularFiles(distDir, GUI_DIST_EXCLUDED_NAMES);
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const hash = createHash("sha256");
  hash.update(`schema:${GUI_FINGERPRINT_CACHE_SCHEMA}\0`);
  for (const file of files) {
    const contents = readFileSync(file.path);
    hash.update(`dist:${file.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function guiFingerprintCachePath(packageRoot = root): string {
  return join(packageRoot, GUI_FINGERPRINT_CACHE_REL);
}

export function readGuiFingerprintCache(packageRoot = root): GuiFingerprintCache | null {
  const cachePath = guiFingerprintCachePath(packageRoot);
  if (!existsSync(cachePath)) return null;
  try {
    const stat = lstatSync(cachePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.schema !== GUI_FINGERPRINT_CACHE_SCHEMA) return null;
    if (typeof parsed.inputFingerprint !== "string" || !GUI_FINGERPRINT_HEX.test(parsed.inputFingerprint)) {
      return null;
    }
    if (typeof parsed.distFingerprint !== "string" || !GUI_FINGERPRINT_HEX.test(parsed.distFingerprint)) {
      return null;
    }
    return {
      schema: GUI_FINGERPRINT_CACHE_SCHEMA,
      inputFingerprint: parsed.inputFingerprint,
      distFingerprint: parsed.distFingerprint,
    };
  } catch {
    return null;
  }
}

export function writeGuiFingerprintCache(
  packageRoot: string,
  cache: GuiFingerprintCache,
  options: { renameSync?: typeof renameSync } = {},
): void {
  if (cache.schema !== GUI_FINGERPRINT_CACHE_SCHEMA
    || !GUI_FINGERPRINT_HEX.test(cache.inputFingerprint)
    || !GUI_FINGERPRINT_HEX.test(cache.distFingerprint)) {
    throw new Error("invalid GUI fingerprint cache payload");
  }
  const cachePath = guiFingerprintCachePath(packageRoot);
  mkdirSync(dirname(cachePath), { recursive: true });
  const payload = `${JSON.stringify({
    schema: cache.schema,
    inputFingerprint: cache.inputFingerprint,
    distFingerprint: cache.distFingerprint,
  }, null, 2)}\n`;
  const temporary = `${cachePath}.ocx.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { chmodSync(temporary, 0o600); } catch { /* Windows projection is best effort. */ }
    renameWithRetry(temporary, cachePath, options.renameSync);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

export function canSkipGuiBuild(
  packageRoot: string,
  forceGui: boolean,
): { skip: boolean; inputFingerprint: string } {
  const inputFingerprint = computeGuiInputFingerprint(packageRoot);
  if (forceGui) return { skip: false, inputFingerprint };
  const cached = readGuiFingerprintCache(packageRoot);
  if (!cached || cached.inputFingerprint !== inputFingerprint) {
    return { skip: false, inputFingerprint };
  }
  const distFingerprint = computeGuiDistFingerprint(packageRoot);
  if (!distFingerprint || distFingerprint !== cached.distFingerprint) {
    return { skip: false, inputFingerprint };
  }
  try {
    assertGuiFontStack(join(packageRoot, "gui", "dist", "assets"), "cached gui/dist/assets");
    assertGuiLogsScroll(join(packageRoot, "gui", "dist", "assets"), "cached gui/dist/assets");
    assertGuiSidebarVersion(join(packageRoot, "gui", "dist"), "cached gui/dist");
  } catch {
    return { skip: false, inputFingerprint };
  }
  return { skip: true, inputFingerprint };
}

function buildIsolatedCliProbeEnv(probeRoot: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    OPENCODEX_HOME: join(probeRoot, ".ocx-version-home"),
    CODEX_HOME: join(probeRoot, ".codex-version-home"),
    TEMP: probeRoot,
    TMP: probeRoot,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
  };
}

function renameWithRetry(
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

function verifyLocalPackageTree(packageDir: string, name: string, version: string): { root: string; cli: string } {
  const checked = verifyInstallTree(packageDir, version);
  if (!checked.ok) throw new Error("package tree verification failed: " + checked.failures.join("; "));
  const validated = validatePackageRoot(packageDir, name, version);
  const cli = validated && validatedPackageCli(validated.root);
  if (!validated || !cli) throw new Error("package identity or CLI entrypoint is invalid");
  assertGuiFontStack(join(validated.root, "gui", "dist", "assets"), "installed gui/dist/assets");
  assertGuiLogsScroll(join(validated.root, "gui", "dist", "assets"), "installed gui/dist/assets");
  assertGuiSidebarVersion(join(validated.root, "gui", "dist"), "installed gui/dist");
  return { root: validated.root, cli };
}

export function verifyPreparedLocalPackage(
  prepared: Pick<PreparedLocalPackage, "prepRoot" | "packageDir">,
  name: string,
  version: string,
  runCommand: LocalPackageStageOptions["run"] = defaultLocalPackageStageOptions.run,
): void {
  const verified = verifyLocalPackageTree(prepared.packageDir, name, version);
  const cli = runCommand(
    [process.execPath, verified.cli, "--version"],
    prepared.prepRoot,
    buildIsolatedCliProbeEnv(prepared.prepRoot),
    { timeoutMs: 5_000 },
  );
  if (cli.timedOut || cli.exitCode !== 0 || cli.stdout.trim() !== `opencodex ${version}`) {
    throw new Error("prepared CLI version did not match the package transaction target");
  }
}

export function runPreparedLocalStage(
  args: string[],
  prepared: Pick<PreparedLocalPackage, "prepRoot" | "packageDir">,
  packageDir: string,
  name: string,
  version: string,
  options: PreparedLocalStageOptions = {},
): { status: number; error?: string } {
  try {
    if (!packageIdentitySafe(name, version)
      || !isAbsolute(prepared.prepRoot)
      || !isAbsolute(prepared.packageDir)) {
      throw new Error("invalid prepared package identity or path");
    }
    const prefix = args[3];
    const expectedScopeDir = resolve(dirname(packageDir));
    const expected = ["install", "-g", "--prefix", prefix, "--allow-scripts=bun", "--no-audit", "--no-fund", `${name}@${version}`];
    if (!prefix || !isAbsolute(prefix) || dirname(resolve(prefix)) !== expectedScopeDir
      || !basename(prefix).startsWith(".ocx-staging-") || args.length !== expected.length
      || !args.every((arg, index) => arg === expected[index])) {
      throw new Error("unsupported transactional npm staging arguments");
    }
    const resolvedPrepRoot = resolve(prepared.prepRoot);
    const resolvedPreparedPkg = resolve(prepared.packageDir);
    if (dirname(resolvedPreparedPkg) !== resolvedPrepRoot
      || basename(resolvedPreparedPkg) !== "package"
      || !basename(resolvedPrepRoot).startsWith(LOCAL_PREP_PREFIX)) {
      throw new Error("prepared package path does not match exclusive local prep layout");
    }
    const stageStat = lstatSync(prefix);
    const prepRootStat = lstatSync(resolvedPrepRoot);
    const prepPkgStat = lstatSync(resolvedPreparedPkg);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink()
      || !prepRootStat.isDirectory() || prepRootStat.isSymbolicLink()
      || !prepPkgStat.isDirectory() || prepPkgStat.isSymbolicLink()) {
      throw new Error("prepared package or staging path is invalid");
    }
    const canonicalScopeDir = realpathSync(expectedScopeDir);
    if (realpathSync(dirname(prefix)) !== canonicalScopeDir
      || realpathSync(dirname(resolvedPrepRoot)) !== canonicalScopeDir) {
      throw new Error("prepared package and staging directory must share the same scope directory");
    }

    const platform = options.platform ?? process.platform;
    const stagedPackage = platform === "win32"
      ? join(prefix, "node_modules", ...name.split("/"))
      : join(prefix, "lib", "node_modules", ...name.split("/"));
    mkdirSync(dirname(stagedPackage), { recursive: true });
    if (existsSync(stagedPackage)) {
      throw new Error("staged package destination already exists");
    }
    renameWithRetry(resolvedPreparedPkg, stagedPackage, options.renameSync);
    verifyLocalPackageTree(stagedPackage, name, version);
    return { status: 0 };
  } catch (error) {
    return { status: 1, error: error instanceof Error ? error.message : String(error) };
  }
}

export function finalizeLocalInstallCleanup(
  preparedPackage: Pick<PreparedLocalPackage, "cleanup">,
  lifecycleError?: unknown,
): void {
  let cleanupError: unknown;
  try {
    preparedPackage.cleanup();
  } catch (error) {
    cleanupError = error;
  }
  if (lifecycleError !== undefined && cleanupError !== undefined) {
    throw new AggregateError(
      [lifecycleError, cleanupError],
      "local install failed and its prepared package directory could not be removed",
    );
  }
  if (lifecycleError !== undefined) throw lifecycleError;
  if (cleanupError !== undefined) throw cleanupError;
}

function createCachedLookupRunner(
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

function formatDurationMs(durationMs: number): string {
  return durationMs < 1_000
    ? `${Math.max(0, Math.round(durationMs))}ms`
    : `${(durationMs / 1_000).toFixed(2)}s`;
}

export async function runLocalInstaller(args = process.argv.slice(2)): Promise<number> {
  const totalStartedAt = performance.now();
  const parsed = parseLocalInstallerArgs(args);
  if (!parsed) {
    console.error("usage: bun run install:local [-- [--no-restart] [--force-gui]]");
    return 2;
  }
  const { restart, forceGui } = parsed;

  const rootManifestBytes = readFileSync(join(root, "package.json"), "utf8");
  const { name, version } = parsePackageIdentity(rootManifestBytes);
  const assertSourceManifest = (phase: string): void => {
    assertRootManifestUnchanged(root, rootManifestBytes, phase);
  };

  const preReplaceLookup = createCachedLookupRunner();
  const installedPackageRoot = resolveActiveInstalledPackageRoot(name, preReplaceLookup);
  const preReplaceRuntime = resolveCurrentLocalInstallRuntime(installedPackageRoot, name, preReplaceLookup);
  const registration = createVoltaRegistrationSync(installedPackageRoot, name);
  registration?.sync();
  registration?.verify();
  const serviceProbe = probeLocalServiceInstallation();
  const serviceWasInstalled = requireKnownServiceInstallation(serviceProbe);
  const launchdLoad = serviceWasInstalled && process.platform === "darwin"
    ? probeLaunchdLoadState()
    : undefined;
  if (launchdLoad?.state === "unknown") {
    throw new Error(`launchd service state is unknown; refusing local install: ${launchdLoad.detail ?? "probe failed"}`);
  }

  const guiStartedAt = performance.now();
  const guiCheck = canSkipGuiBuild(root, forceGui);
  if (guiCheck.skip) {
    console.log("==> GUI unchanged (fingerprint match), updating compatibility manifest...");
    generateCompatibilityVersionManifest(root);
    writeUpdateContract(root);
    if (process.platform !== "win32") normalizePackageModes(root);
    assertSourceManifest("source preparation");
    console.log(`    GUI build skipped; compatibility manifest and patches verified (${formatDurationMs(performance.now() - guiStartedAt)})`);
  } else {
    console.log(forceGui ? "==> Building GUI (--force-gui)..." : "==> Building GUI...");
    run(["bun", "run", "build:gui"]);
    assertSourceManifest("source preparation");
    console.log("==> Patching built GUI font stack...");
    const fontPatch = patchBuiltGuiFontStack();
    console.log("==> Patching built GUI logs table scroll...");
    patchBuiltGuiLogsScroll();
    console.log("==> Patching built GUI sidebar version...");
    patchBuiltGuiSidebarVersion();
    assertSourceManifest("built GUI patching");
    const distFingerprint = computeGuiDistFingerprint(root);
    if (distFingerprint) {
      writeGuiFingerprintCache(root, {
        schema: GUI_FINGERPRINT_CACHE_SCHEMA,
        inputFingerprint: guiCheck.inputFingerprint,
        distFingerprint,
      });
    }
    console.log(`    patched ${fontPatch.replacements} declaration(s) across ${fontPatch.files} CSS file(s)`);
    console.log(`    GUI built and patched (${formatDurationMs(performance.now() - guiStartedAt)})`);
  }

  console.log("==> Assembling same-volume local package...");
  const prepStartedAt = performance.now();
  const preparedPackage = await prepareDirectLocalPackage(
    root,
    dirname(installedPackageRoot),
    defaultLocalPackageStageOptions,
    rootManifestBytes,
  );

  let lifecycleError: unknown;
  try {
    if (preparedPackage.rootManifestBytes !== rootManifestBytes) {
      throw new Error("root package.json changed while preparing the local package");
    }
    assertSourceManifest("local package preparation");
    verifyPreparedLocalPackage(preparedPackage, name, version);
    assertSourceManifest("prepared package verification");
    console.log(`    assembled ${preparedPackage.fileCount} file(s) and verified prepared package (${formatDurationMs(performance.now() - prepStartedAt)})`);

    let stopStartedAt = 0;
    let activeLookup = preReplaceLookup;
    const currentInstalledRuntime = (): { runtime: LocalInstallRuntime; version: string } => (
      resolveCurrentLocalInstallRuntime(installedPackageRoot, name, activeLookup)
    );

    await runLocalInstallLifecycleWithManifestGuard(restart, {
      stop: () => {
        stopStartedAt = performance.now();
        console.log("==> Stopping current proxy...");
        const baseStopEnv = withoutUpdateTeardownHandover(localInstallRuntimeEnv(preReplaceRuntime.runtime));
        const stopEnv: NodeJS.ProcessEnv = {
          ...baseStopEnv,
          ...(restart ? { [UPDATE_TEARDOWN_HANDOVER_ENV]: "1" } : {}),
          ...(process.platform === "win32" ? {
            OCX_WINDOWS_UPDATE_STOP: "1",
            OCX_NO_DESKTOP_HANDOFF: "1",
            [FORK_FAST_WINDOWS_STOP_ENV]: "1",
          } : {}),
        };
        run([...preReplaceRuntime.runtime.command, "stop"], {
          env: stopEnv,
          ...(restart ? { allowedExitCodes: [STOP_TEARDOWN_HANDED_OVER_EXIT_CODE] } : {}),
        });
      },
      verifyStopped: async () => {
        const afterStopProbe = probeLocalServiceInstallation();
        const serviceStillInstalled = requireKnownServiceInstallation(afterStopProbe);
        if (serviceStillInstalled !== serviceWasInstalled) {
          throw new Error("Background service installation state changed during ocx stop; refusing to replace the package.");
        }
        if (serviceWasInstalled) {
          const survivor = await proxyStillLiveAfterStop({ canRespawn: false });
          if (survivor) {
            throw new Error(`Proxy is still running on port ${survivor.port} after ocx stop; refusing to replace the package.`);
          }
        }
        const serviceDiagnostic = diagnoseService();
        assertNoRunningService(serviceDiagnostic);
      },
      replace: () => {
        console.log("==> Replacing global package transactionally...");
        replacePreparedLocalPackage(installedPackageRoot, name, version, preparedPackage, line => console.log(`    ${line}`));
      },
      afterReplace: () => {
        verifyLocalPackageTree(installedPackageRoot, name, version);
        if (registration) {
          registration.sync();
          registration.verify();
          activeLookup = createCachedLookupRunner();
        }
        const runtime = resolveLocalInstallRuntime(installedPackageRoot, name, version, activeLookup);
        if (!restart) {
          const versionResult = runCaptured([...runtime.command, "--version"], localInstallRuntimeEnv(runtime));
          if (versionResult.status !== 0 || versionResult.stdout.trim() !== `opencodex ${version}`) {
            throw new Error("installed CLI version did not match the package transaction target");
          }
        }
        console.log("    installed GUI font stack, logs table scroll, and sidebar version patches verified");
        localInstallAfterReplace(serviceWasInstalled, restart);
        if (!restart && stopStartedAt > 0) {
          console.log(`    offline window (stop -> replace complete): ${formatDurationMs(performance.now() - stopStartedAt)}`);
        }
      },
      restart: () => {
        console.log(serviceWasInstalled
          ? "==> Refreshing background service with packaged proxy..."
          : "==> Starting packaged proxy...");
        const current = currentInstalledRuntime();
        restartLocalInstall(serviceWasInstalled, {}, process.platform, current.runtime);
      },
      ready: async () => {
        const current = currentInstalledRuntime();
        await verifyLocalInstallReadiness(current.runtime, current.version);
        if (stopStartedAt > 0) {
          console.log(`    downtime (stop -> ready): ${formatDurationMs(performance.now() - stopStartedAt)}`);
        }
      },
    }, assertSourceManifest);
  } catch (error) {
    lifecycleError = error;
  }
  finalizeLocalInstallCleanup(preparedPackage, lifecycleError);

  console.log(`Done in ${formatDurationMs(performance.now() - totalStartedAt)}. Source edits will not affect this packaged runtime until you run this installer again.`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await runLocalInstaller(process.argv.slice(2));
}
