/** Storage group inventory, recovery, and capacity pruning for provider debug persistence. */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  unlinkSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  GROUP_DIRECTORY,
  PROVIDER_DEBUG_MAX_AGE_MS,
  PROVIDER_DEBUG_MAX_FILE_BYTES,
  PROVIDER_DEBUG_MAX_TOTAL_BYTES,
  collectFiles,
  validatedExistingFile,
  type DebugFile,
} from "./debug-persistence-file";

export const GROUP_PENDING_MAX_AGE_MS = 5 * 60 * 1000;
export const GROUP_CAPACITY_BYTES = PROVIDER_DEBUG_MAX_FILE_BYTES;
const GROUP_ID = /^segment-\d{13}-[0-9a-f-]{36}$/;

let unmanagedDebugStorageWarned = false;

export type StoredGroup = {
  id: string;
  day: string;
  hour: string;
  journalPath: string;
  groupDirectory: string;
  artifactDirectory: string;
  bytes: number;
  mtimeMs: number;
  pending: boolean;
  sealed: boolean;
  legacyIndexes?: string[];
  legacyFiles?: string[];
};

function warnUnmanagedDebugStorage(): void {
  if (unmanagedDebugStorageWarned) return;
  unmanagedDebugStorageWarned = true;
  console.warn("[opencodex] provider debug storage contains an unsafe sibling that is retained outside managed cleanup capacity.");
}

export function groupDirectory(configDir: string, day: string, hour: string, id: string): string {
  return join(configDir, "provider-debug", day, hour, GROUP_DIRECTORY, id);
}

export function artifactGroupDirectory(configDir: string, day: string, hour: string, id: string): string {
  return join(configDir, "provider-debug-artifacts", day, hour, GROUP_DIRECTORY, id);
}

export function groupBytes(rootReal: string, directory: string): number | null {
  const files: DebugFile[] = [];
  return collectFiles(rootReal, directory, files) ? files.reduce((total, file) => total + file.bytes, 0) : null;
}

function reservedGroupBytes(group: StoredGroup): number {
  return group.legacyIndexes ? group.bytes : Math.max(group.bytes, GROUP_CAPACITY_BYTES);
}

export function repairPendingJournalTail(path: string): boolean {
  try {
    const content = readFileSync(path);
    const end = content.lastIndexOf(0x0a);
    if (end === content.length - 1) return true;
    if (end < 0) {
      truncateSync(path, 0);
      return true;
    }
    truncateSync(path, end + 1);
    return true;
  } catch {
    return false;
  }
}

export function collectStoredGroups(configDir: string, rootReal: string): StoredGroup[] | null {
  const base = join(configDir, "provider-debug");
  const groups: StoredGroup[] = [];
  const artifactBase = join(configDir, "provider-debug-artifacts");
  const listDays = (directory: string, sibling: boolean): string[] | null => {
    try { return readdirSync(directory).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)); }
    catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      if (sibling) { warnUnmanagedDebugStorage(); return []; }
      return null;
    }
  };
  const mainDays = listDays(base, false);
  const artifactDays = listDays(artifactBase, true);
  if (!mainDays || !artifactDays) return null;
  const days = [...new Set([...mainDays, ...artifactDays])];
  for (const day of days.filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name))) {
    const dayDir = join(base, day);
    const legacyFiles: DebugFile[] = [];
    const legacyArtifacts = join(configDir, "provider-debug-artifacts", day);
    const legacyArtifactsSafe = collectFiles(rootReal, legacyArtifacts, legacyFiles);
    if (!collectFiles(rootReal, dayDir, legacyFiles)) return null;
    if (!legacyArtifactsSafe) {
      warnUnmanagedDebugStorage();
      legacyFiles.length = 0;
      collectFiles(rootReal, dayDir, legacyFiles);
    }
    if (legacyFiles.length > 0) {
      const relevant = legacyFiles.filter(file => !file.path.includes(`${sep}${GROUP_DIRECTORY}${sep}`));
      if (relevant.length > 0) {
        const legacyIndexes = relevant.filter(file => /^provider-debug(?:-[A-Za-z0-9-]+)?\.jsonl$/.test(file.path.split(sep).at(-1) ?? ""));
        groups.push({
          id: `legacy:${day}`,
          day,
          hour: "legacy",
          journalPath: legacyIndexes[0]?.path ?? join(dayDir, "provider-debug.jsonl"),
          groupDirectory: dayDir,
          artifactDirectory: legacyArtifacts,
          bytes: relevant.reduce((sum, file) => sum + file.bytes, 0),
          mtimeMs: Math.min(...relevant.map(file => file.mtimeMs)),
          pending: false,
          sealed: false,
          legacyIndexes: legacyIndexes.map(file => file.path),
          legacyFiles: relevant.map(file => file.path),
        });
      }
    }
    const artifactDayDir = join(artifactBase, day);
    const listHours = (directory: string, sibling: boolean): string[] | null => {
      try { return readdirSync(directory).filter(name => /^\d{2}$/.test(name)); }
      catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return [];
        if (sibling) { warnUnmanagedDebugStorage(); return []; }
        return null;
      }
    };
    const mainHours = listHours(dayDir, false);
    const artifactHours = listHours(artifactDayDir, true);
    if (!mainHours || !artifactHours) return null;
    for (const hour of new Set([...mainHours, ...artifactHours])) {
      const groupsDir = join(dayDir, hour, GROUP_DIRECTORY);
      const artifactGroupsDir = join(artifactDayDir, hour, GROUP_DIRECTORY);
      const listIds = (directory: string, sibling: boolean): string[] | null => {
        try { return readdirSync(directory).filter(name => GROUP_ID.test(name)); }
        catch (error) {
          if ((error as { code?: string }).code === "ENOENT") return [];
          if (sibling) { warnUnmanagedDebugStorage(); return []; }
          return null;
        }
      };
      const mainIds = listIds(groupsDir, true);
      const artifactIds = listIds(artifactGroupsDir, true);
      if (!mainIds || !artifactIds) return null;
      for (const id of new Set([...mainIds, ...artifactIds])) {
        const directory = groupDirectory(configDir, day, hour, id);
        const journalPath = join(directory, "provider-debug.jsonl");
        const journal = validatedExistingFile(rootReal, journalPath);
        const pendingPath = join(directory, ".pending");
        const pending = existsSync(pendingPath);
        const sealed = existsSync(join(directory, ".sealed"));
        const mainBytes = groupBytes(rootReal, directory);
        const artifactBytes = groupBytes(rootReal, artifactGroupDirectory(configDir, day, hour, id));
        if (mainBytes === null) return null;
        if (artifactBytes === null) {
          warnUnmanagedDebugStorage();
          continue;
        }
        if (!journal && !pending && mainBytes + artifactBytes === 0) continue;
        let marker = pending ? validatedExistingFile(rootReal, pendingPath) : journal;
        if (!marker) {
          try {
            const markerPath = existsSync(directory)
              ? directory
              : artifactGroupDirectory(configDir, day, hour, id);
            const stat = lstatSync(markerPath);
            if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
            const files: DebugFile[] = [];
            if (!collectFiles(rootReal, markerPath, files)) return null;
            marker = {
              path: markerPath,
              bytes: 0,
              mtimeMs: files.length > 0 ? Math.min(...files.map(file => file.mtimeMs)) : stat.mtimeMs,
            };
          } catch { return null; }
        }
        groups.push({
          id,
          day,
          hour,
          journalPath,
          groupDirectory: directory,
          artifactDirectory: artifactGroupDirectory(configDir, day, hour, id),
          bytes: mainBytes + artifactBytes,
          mtimeMs: marker?.mtimeMs ?? 0,
          pending,
          sealed,
        });
      }
    }
  }
  return groups;
}

function removeStoredGroup(rootReal: string, group: StoredGroup, onRemoved?: (id: string) => void): boolean {
  if (group.legacyIndexes) {
    for (const path of group.legacyIndexes) {
      if (!validatedExistingFile(rootReal, path)) return false;
      try { unlinkSync(path); } catch { return false; }
    }
    try {
      for (const path of group.legacyFiles ?? []) {
        if (group.legacyIndexes.includes(path)) continue;
        if (validatedExistingFile(rootReal, path)) unlinkSync(path);
      }
    } catch { return false; }
    return true;
  }
  const journal = validatedExistingFile(rootReal, group.journalPath);
  if (journal) {
    try { unlinkSync(group.journalPath); } catch { return false; }
  } else if (group.pending) {
    return false;
  }
  try { rmSync(group.groupDirectory, { recursive: true, force: true }); } catch { return false; }
  try { rmSync(group.artifactDirectory, { recursive: true, force: true }); } catch { return false; }
  onRemoved?.(group.id);
  return true;
}

export function pruneStoredGroups(
  configDir: string,
  rootReal: string,
  now: number,
  reserveBytes: number,
  protectedId: string | undefined,
  onRemoved?: (id: string) => void,
): boolean {
  const groups = collectStoredGroups(configDir, rootReal);
  if (!groups) return false;
  let total = groups.reduce((sum, group) => sum + reservedGroupBytes(group), 0);
  const expired = groups
    .filter(group => group.id !== protectedId && !group.pending && now - group.mtimeMs > PROVIDER_DEBUG_MAX_AGE_MS)
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.id.localeCompare(right.id));
  for (const group of expired) {
    if (!removeStoredGroup(rootReal, group, onRemoved)) return false;
    total -= reservedGroupBytes(group);
  }
  const stalePending = groups
    .filter(group => group.id !== protectedId && group.pending && now - group.mtimeMs > GROUP_PENDING_MAX_AGE_MS)
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.id.localeCompare(right.id));
  for (const group of stalePending) {
    // The root lock lets recovery distinguish an unfinished write from a complete journal;
    // a complete journal is retained after its partial tail is repaired.
    if (validatedExistingFile(rootReal, group.journalPath)) {
      if (!repairPendingJournalTail(group.journalPath)) return false;
      try { renameSync(join(group.groupDirectory, ".pending"), join(group.groupDirectory, ".sealed")); } catch { return false; }
      group.pending = false;
      group.sealed = true;
      if (now - group.mtimeMs > PROVIDER_DEBUG_MAX_AGE_MS) {
        if (!removeStoredGroup(rootReal, group, onRemoved)) return false;
        total -= reservedGroupBytes(group);
      }
    } else {
      try { rmSync(group.groupDirectory, { recursive: true, force: true }); } catch { return false; }
      try { rmSync(group.artifactDirectory, { recursive: true, force: true }); } catch { return false; }
      total -= reservedGroupBytes(group);
    }
  }
  const candidates = groups
    .filter(group => group.id !== protectedId && !group.pending && now - group.mtimeMs <= PROVIDER_DEBUG_MAX_AGE_MS)
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.id.localeCompare(right.id));
  const forceOneCapacityEviction = total + reserveBytes >= PROVIDER_DEBUG_MAX_TOTAL_BYTES;
  for (const group of candidates) {
    if (!forceOneCapacityEviction && total + reserveBytes <= PROVIDER_DEBUG_MAX_TOTAL_BYTES) break;
    if (forceOneCapacityEviction && total + reserveBytes <= PROVIDER_DEBUG_MAX_TOTAL_BYTES && total < PROVIDER_DEBUG_MAX_TOTAL_BYTES) break;
    if (!removeStoredGroup(rootReal, group, onRemoved)) continue;
    total -= reservedGroupBytes(group);
  }
  return total + reserveBytes <= PROVIDER_DEBUG_MAX_TOTAL_BYTES;
}
