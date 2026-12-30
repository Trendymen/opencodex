import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { diagnoseService, probeLaunchdLoadState, proxyStillLiveAfterStop } from "../src/service";
import { getConfigDir } from "../src/config";
import { FORK_FAST_WINDOWS_STOP_ENV } from "../src/fork/windows-fast-stop-native";
import { STOP_TEARDOWN_HANDED_OVER_EXIT_CODE } from "../src/update/stop-contract.mjs";
import { UPDATE_TEARDOWN_HANDOVER_ENV, withoutUpdateTeardownHandover } from "../src/update/teardown-handover";
import { openLauncherActivation } from "../src/update/launcher-update-flow.mjs";
import {
  installedPackageVersion,
  launcherUsableAfterNpmUpdate,
  transactionalNpmUpdate,
  verifyInstallTree,
} from "../src/update/transactional-install.mjs";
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
import { createVoltaRegistrationSync } from "./install-local-volta";
import { assertGuiSidebarVersion, patchBuiltGuiSidebarVersion } from "./install-local-gui-patch";
import {
  INSTALL_LOCAL_REPO_ROOT as root,
  createCachedLookupRunner,
  packageIdentitySafe,
  parsePackageIdentity,
  renameWithRetry,
  resolveActiveInstalledPackageRoot,
  resolveCurrentLocalInstallRuntime,
  resolveLocalInstallRuntime,
  runCaptured,
  runInherited,
  validatePackageRoot,
  validatedPackageCli,
  type LocalInstallRuntime,
} from "./install-local-discovery";
import {
  GUI_FINGERPRINT_CACHE_SCHEMA,
  assertGuiFontStack,
  assertGuiLogsScroll,
  canSkipGuiBuild,
  computeGuiDistFingerprint,
  patchBuiltGuiFontStack,
  patchBuiltGuiLogsScroll,
  writeGuiFingerprintCache,
} from "./install-local-gui";
import {
  assertNoRunningService,
  localInstallAfterReplace,
  localInstallRuntimeEnv,
  probeLocalServiceInstallation,
  requireKnownServiceInstallation,
  restartLocalInstall,
  verifyLocalInstallReadiness,
} from "./install-local-service";

type LocalInstallerOptions = Readonly<{
  restart: boolean;
  forceGui: boolean;
}>;

interface LocalInstallLifecycleDeps {
  stop: () => void | Promise<void>;
  verifyStopped: () => void | Promise<void>;
  replace: () => void | Promise<void>;
  afterReplace?: () => void | Promise<void>;
  beforeComplete?: () => void | Promise<void>;
  restart: () => void | Promise<void>;
  ready: () => void | Promise<void>;
}

type PreparedLocalStageOptions = Readonly<{
  platform?: NodeJS.Platform;
  renameSync?: typeof renameSync;
  stateHome?: string;
}>;

function parseLocalInstallerArgs(args: readonly string[]): LocalInstallerOptions | null {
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

function verifyPreparedLocalPackage(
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

function runPreparedLocalStage(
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

function replacePreparedLocalPackage(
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

async function runLocalInstallLifecycle(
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

async function runLocalInstallLifecycleWithManifestGuard(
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

function finalizeLocalInstallCleanup(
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
    runInherited(["bun", "run", "build:gui"]);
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
        runInherited([...preReplaceRuntime.runtime.command, "stop"], {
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
