import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
  launchctlLoadFailed,
  probeServiceInstallation,
  probeWindowsSchedulerTask,
  runLaunchctl,
  type ServiceDiagnostic,
  type ServiceInstallationProbe,
} from "../src/service";
import { DEFAULT_PROBE_TIMEOUT_MS, findLiveProxy, probeReadiness, proxyIdentityAt } from "../src/server/proxy-liveness";
import { statusWinswRaw, type WinswStatus } from "../src/lib/winsw";
import { FORK_FAST_WINDOWS_STOP_ENV } from "../src/fork/windows-fast-stop-native";
import { UPDATE_TEARDOWN_HANDOVER_ENV } from "../src/update/teardown-handover";
import {
  runCaptured,
  runInherited,
  type CapturedCommandResult,
  type InstallLocalRun,
  type LocalInstallRuntime,
} from "./install-local-discovery";

const LAUNCHD_DEBUG_ENV_KEYS = ["OCX_DEBUG", "OCX_PROVIDER_TEXT_DEBUG"] as const;
const LOCAL_INSTALL_READY_TIMEOUT_MS = 30_000;
const LOCAL_INSTALL_READY_POLL_MS = 150;

type LaunchdPlistWriteDeps = {
  patch?: (path: string) => void;
  validate?: (path: string) => void;
};

type LocalInstallReadinessDeps = {
  findLive?: typeof findLiveProxy;
  probe?: typeof probeReadiness;
  identity?: typeof proxyIdentityAt;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

type LocalServiceInstallationProbe = Pick<ServiceInstallationProbe, "state" | "detail">;

function localInstallRestartArgs(serviceWasInstalled: boolean): string[] {
  return serviceWasInstalled ? ["ocx", "service", "repair"] : ["ocx", "start"];
}

function launchdProxyPlistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", "com.opencodex.proxy.plist");
}

function plistHasProviderDebug(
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
function ensureProviderDebugLaunchdDefault(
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
function refreshProviderDebugLaunchd(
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

function localInstallRestartEnv(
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

function pathStartsWithDir(pathValue: string | undefined, dir: string, platform: NodeJS.Platform): boolean {
  if (!pathValue) return false;
  const first = pathValue.split(delimiter, 1)[0] ?? "";
  return platform === "win32"
    ? first.toLowerCase() === dir.toLowerCase()
    : first === dir;
}

export function localInstallRuntimeEnv(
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
  const runCommand = deps.run ?? runInherited;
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

export function probeLocalServiceInstallation(): LocalServiceInstallationProbe {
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
  // Windows Task Scheduler keeps the registration enabled until the post-install repair.
  const schedulerRegistrationOnly = diagnostic.backend === "scheduler";
  if (diagnostic.running && !schedulerRegistrationOnly) {
    throw new Error("Background service is still loaded after ocx stop; refusing to replace the package.");
  }
}
