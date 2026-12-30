/** Bounded provider debug capture groups and durable persistence for the relay fork. */

import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { getConfigDir } from "../config/paths";
import type { DebugLogEntry } from "../lib/debug-log-buffer";
import {
  GROUP_DIRECTORY,
  PROVIDER_DEBUG_MAX_FILE_BYTES,
  ensureDirectories,
  safeSegments,
  validateRoot,
  validatedExistingFile,
  writeProviderDebugFile,
  type ProviderDebugPersistenceOptions,
} from "./debug-persistence-file";
import {
  GROUP_CAPACITY_BYTES,
  GROUP_PENDING_MAX_AGE_MS,
  artifactGroupDirectory,
  collectStoredGroups,
  groupBytes,
  groupDirectory,
  pruneStoredGroups,
  repairPendingJournalTail,
  type StoredGroup,
} from "./debug-persistence-groups";

const GROUP_PREFIX = "segment-";
const GROUP_RESERVE_JOURNAL_BYTES = 1024 * 1024;

type ProviderDebugCaptureGroup = {
  readonly id: string;
  readonly day: string;
  readonly hour: string;
  readonly reserveBytes: number;
  readonly lockFd: number;
  readonly lockPath: string;
  readonly journalRelativePath: string;
  readonly journalPath: string;
  readonly pendingPath: string;
  indexWritten: boolean;
  closed: boolean;
};

let activeCaptureGroup: ProviderDebugCaptureGroup | undefined;
let lastGroupCleanupAt = 0;
let cachedCaptureGroup: StoredGroup | undefined;

function acquireCaptureLock(configDir: string): number | null {
  const lock = join(configDir, ".provider-debug-capture.lock");
  const openLock = (): number | null => {
    let fd: number | undefined;
    try {
      fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeSync(fd, Buffer.from(JSON.stringify({ pid: process.pid, startedAt: Date.now() }), "utf8"));
      return fd;
    } catch {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* best-effort close */ }
        try { unlinkSync(lock); } catch { /* only the just-created lock is removed */ }
      }
      return null;
    }
  };
  let fd = openLock();
  if (fd !== null) return fd;
  try {
    let owner: { pid?: unknown } | undefined;
    try { owner = JSON.parse(readFileSync(lock, "utf8")) as { pid?: unknown }; } catch { owner = undefined; }
    if (typeof owner?.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0);
        return null;
      } catch { /* a dead owner can be recovered after the stale interval */ }
    }
    if (Date.now() - lstatSync(lock).mtimeMs > GROUP_PENDING_MAX_AGE_MS) unlinkSync(lock);
  } catch { return null; }
  fd = openLock();
  return fd;
}

function releaseCaptureLock(group: ProviderDebugCaptureGroup): void {
  try { closeSync(group.lockFd); } catch { /* best-effort close */ }
  try { unlinkSync(group.lockPath); } catch { /* best-effort release */ }
}

export function beginProviderDebugCaptureGroup(reserveBytes: number): ProviderDebugCaptureGroup | undefined {
  if (!Number.isSafeInteger(reserveBytes) || reserveBytes < 0 || reserveBytes > PROVIDER_DEBUG_MAX_FILE_BYTES) return undefined;
  if (activeCaptureGroup) return undefined;
  const configDir = resolve(getConfigDir());
  const rootReal = validateRoot(configDir);
  if (!rootReal) return undefined;
  const lockFd = acquireCaptureLock(configDir);
  if (lockFd === null) return undefined;
  const now = Date.now();
  const date = new Date(now);
  const day = date.toISOString().slice(0, 10);
  const hour = String(date.getUTCHours()).padStart(2, "0");
  try {
    const needed = GROUP_CAPACITY_BYTES;
    let reusable: StoredGroup | undefined;
    if (cachedCaptureGroup?.day === day && cachedCaptureGroup.hour === hour && !cachedCaptureGroup.pending && !cachedCaptureGroup.sealed) {
      const journal = validatedExistingFile(rootReal, cachedCaptureGroup.journalPath);
      const mainBytes = groupBytes(rootReal, cachedCaptureGroup.groupDirectory);
      const artifactBytes = groupBytes(rootReal, cachedCaptureGroup.artifactDirectory);
      if (journal && mainBytes !== null && artifactBytes !== null
        && mainBytes + artifactBytes + reserveBytes + GROUP_RESERVE_JOURNAL_BYTES <= GROUP_CAPACITY_BYTES
        && journal.bytes + GROUP_RESERVE_JOURNAL_BYTES <= PROVIDER_DEBUG_MAX_FILE_BYTES) {
        reusable = { ...cachedCaptureGroup, bytes: mainBytes + artifactBytes, mtimeMs: journal.mtimeMs };
      } else cachedCaptureGroup = undefined;
    }
    if (!reusable || now - lastGroupCleanupAt > 60 * 60 * 1000) {
      const clearCached = (removedId: string) => { if (cachedCaptureGroup?.id === removedId) cachedCaptureGroup = undefined; };
      if (!pruneStoredGroups(configDir, rootReal, now, needed, reusable?.id, clearCached)) throw new Error("debug capacity unavailable");
      lastGroupCleanupAt = now;
    }
    if (!reusable) {
      const groups = collectStoredGroups(configDir, rootReal);
      if (!groups) throw new Error("unsafe debug group inventory");
      reusable = groups
        .filter(group => group.day === day && group.hour === hour && !group.pending && !group.sealed)
        .filter(group => group.bytes + reserveBytes + GROUP_RESERVE_JOURNAL_BYTES <= GROUP_CAPACITY_BYTES)
        .filter(group => (validatedExistingFile(rootReal, group.journalPath)?.bytes ?? 0) + GROUP_RESERVE_JOURNAL_BYTES <= PROVIDER_DEBUG_MAX_FILE_BYTES)
        .sort((left, right) => right.mtimeMs - left.mtimeMs || right.id.localeCompare(left.id))[0];
    }
    const id = reusable?.id ?? `${GROUP_PREFIX}${now}-${randomUUID()}`;
    const directory = groupDirectory(configDir, day, hour, id);
    const parent = ensureDirectories(configDir, rootReal, relative(configDir, directory).split(sep));
    if (!parent) throw new Error("unsafe group directory");
    const pendingPath = join(directory, ".pending");
    if (existsSync(pendingPath)) {
      const pendingAge = now - lstatSync(pendingPath).mtimeMs;
      if (pendingAge <= GROUP_PENDING_MAX_AGE_MS) throw new Error("debug group is still pending");
      const priorJournal = join(directory, "provider-debug.jsonl");
      if (validatedExistingFile(rootReal, priorJournal)) {
        if (!repairPendingJournalTail(priorJournal)) throw new Error("unsafe pending journal tail");
        unlinkSync(pendingPath);
      }
      else {
        rmSync(directory, { recursive: true, force: true });
        rmSync(artifactGroupDirectory(configDir, day, hour, id), { recursive: true, force: true });
        if (!ensureDirectories(configDir, rootReal, relative(configDir, directory).split(sep))) {
          throw new Error("unsafe recovered group directory");
        }
      }
    }
    const pendingFd = openSync(pendingPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    closeSync(pendingFd);
    const journalPath = join(directory, "provider-debug.jsonl");
    const group: ProviderDebugCaptureGroup = {
      id, day, hour, reserveBytes, lockFd,
      lockPath: join(configDir, ".provider-debug-capture.lock"),
      journalRelativePath: relative(configDir, journalPath).split(sep).join("/"),
      journalPath, pendingPath, indexWritten: false, closed: false,
    };
    cachedCaptureGroup = {
      id, day, hour, journalPath, groupDirectory: directory,
      artifactDirectory: artifactGroupDirectory(configDir, day, hour, id),
      bytes: reusable?.bytes ?? 0, mtimeMs: now, pending: false, sealed: false,
    };
    activeCaptureGroup = group;
    return group;
  } catch {
    try { closeSync(lockFd); } catch { /* best-effort close */ }
    try { unlinkSync(join(configDir, ".provider-debug-capture.lock")); } catch { /* best-effort release */ }
    return undefined;
  }
}

function writeGroupFile(group: ProviderDebugCaptureGroup, relativePath: string, content: string): boolean {
  if (activeCaptureGroup !== group || group.closed || !content) return false;
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= 0 || bytes > PROVIDER_DEBUG_MAX_FILE_BYTES) return false;
  const configDir = resolve(getConfigDir());
  const rootReal = validateRoot(configDir);
  const segments = safeSegments(relativePath);
  if (!rootReal || !segments) return false;
  const mainBytes = groupBytes(rootReal, groupDirectory(configDir, group.day, group.hour, group.id));
  const artifactBytes = groupBytes(rootReal, artifactGroupDirectory(configDir, group.day, group.hour, group.id));
  if (mainBytes === null || artifactBytes === null || mainBytes + artifactBytes + bytes > GROUP_CAPACITY_BYTES) return false;
  const parent = ensureDirectories(configDir, rootReal, segments.slice(0, -1));
  if (!parent) return false;
  const target = join(parent, segments.at(-1)!);
  if (existsSync(target)) return false;
  let fd: number | undefined;
  try {
    const noFollow = (constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
    fchmodSync(fd, 0o600);
    return true;
  } catch {
    try { if (fd === undefined) unlinkSync(target); } catch { /* best-effort cleanup */ }
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best-effort close */ }
  }
}

export function persistProviderDebugCaptureArtifact(
  group: ProviderDebugCaptureGroup,
  kind: "artifact" | "timeline",
  content: string,
): string | undefined {
  const root = kind === "artifact"
    ? join("provider-debug-artifacts", group.day, group.hour, GROUP_DIRECTORY, group.id)
    : join("provider-debug", group.day, group.hour, GROUP_DIRECTORY, group.id, "timelines");
  const file = kind === "artifact"
    ? `${Date.now()}-${randomUUID()}.jsonl`
    : `timeline-${Date.now()}-${randomUUID()}.jsonl`;
  const relativePath = join(root, file).split(sep).join("/");
  return writeGroupFile(group, relativePath, content) ? relativePath : undefined;
}

export function completeProviderDebugCaptureGroup(group: ProviderDebugCaptureGroup): boolean {
  if (activeCaptureGroup !== group || group.closed) return false;
  try {
    if (!group.indexWritten) {
      cachedCaptureGroup = undefined;
      if (validatedExistingFile(validateRoot(resolve(getConfigDir())) ?? "", group.journalPath)
        && repairPendingJournalTail(group.journalPath)) {
        try { unlinkSync(group.pendingPath); } catch { /* stale recovery retains the marker */ }
      }
      return false;
    }
    unlinkSync(group.pendingPath);
    return true;
  } catch {
    cachedCaptureGroup = undefined;
    return false;
  } finally {
    group.closed = true;
    activeCaptureGroup = undefined;
    releaseCaptureLock(group);
  }
}

export function abandonProviderDebugCaptureGroup(group: ProviderDebugCaptureGroup): void {
  if (activeCaptureGroup === group) activeCaptureGroup = undefined;
  if (group.closed) return;
  group.closed = true;
  try { unlinkSync(group.pendingPath); } catch { /* a stale marker is recovered under the next root lock */ }
  releaseCaptureLock(group);
}

function appendGroupJournal(group: ProviderDebugCaptureGroup, content: string): boolean {
  if (activeCaptureGroup !== group || group.closed) return false;
  const bytes = Buffer.byteLength(content, "utf8");
  const configDir = resolve(getConfigDir());
  const rootReal = validateRoot(configDir);
  if (!rootReal || bytes <= 0) return false;
  const mainBytes = groupBytes(rootReal, groupDirectory(configDir, group.day, group.hour, group.id));
  const artifactBytes = groupBytes(rootReal, artifactGroupDirectory(configDir, group.day, group.hour, group.id));
  if (mainBytes === null || artifactBytes === null || mainBytes + artifactBytes + bytes > GROUP_CAPACITY_BYTES) return false;
  const existing = existsSync(group.journalPath) ? validatedExistingFile(rootReal, group.journalPath) : undefined;
  if (existsSync(group.journalPath) && !existing) return false;
  if ((existing?.bytes ?? 0) + bytes > PROVIDER_DEBUG_MAX_FILE_BYTES) return false;
  let fd: number | undefined;
  const created = !existing;
  const initialBytes = existing?.bytes ?? 0;
  try {
    const noFollow = (constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    fd = openSync(
      group.journalPath,
      constants.O_WRONLY | constants.O_APPEND | noFollow | (created ? constants.O_CREAT | constants.O_EXCL : 0),
      0o600,
    );
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
    fchmodSync(fd, 0o600);
    return true;
  } catch {
    if (created) try { unlinkSync(group.journalPath); } catch { /* best-effort cleanup */ }
    else try { truncateSync(group.journalPath, initialBytes); } catch { /* stale pending preserves recovery */ }
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best-effort close */ }
  }
}

let refusedWriteWarned = false;

/** Warn once per process when provider debug capture is refused. */
function warnRefusedWrite(relativePath: string): void {
  if (refusedWriteWarned) return;
  refusedWriteWarned = true;
  const root = relativePath.split("/")[0] ?? relativePath;
  console.warn(
    `[opencodex] provider debug capture is not being written: ${relativePath} was refused; `
    + `the ${root} root under ${getConfigDir()} needs real directories, `
    + `regular files, and room under the capture size limits.`,
  );
}

export function persistProviderDebugFile(
  relativePath: string,
  content: string,
  options: ProviderDebugPersistenceOptions = {},
): boolean {
  let written = false;
  try {
    written = writeProviderDebugFile(relativePath, content, options);
  } catch {
    // A full disk, an unwritable path, or an fs race can throw where the writer
    // used to return false; that has to stay inside the boolean contract because
    // these callers sit on the response path.
    written = false;
  }
  if (!written) warnRefusedWrite(relativePath);
  return written;
}

export function persistDebugEntry(entry: DebugLogEntry): void {
  try {
    if (activeCaptureGroup) {
      activeCaptureGroup.indexWritten = appendGroupJournal(activeCaptureGroup, `${JSON.stringify(entry)}\n`);
      return;
    }
    const line = `${JSON.stringify(entry)}\n`;
    const group = beginProviderDebugCaptureGroup(Buffer.byteLength(line, "utf8"));
    if (!group) {
      warnRefusedWrite("provider-debug");
      return;
    }
    try {
      group.indexWritten = appendGroupJournal(group, line);
    } finally {
      completeProviderDebugCaptureGroup(group);
    }
  } catch {
    /* durable diagnostics must never affect request handling */
  }
}
