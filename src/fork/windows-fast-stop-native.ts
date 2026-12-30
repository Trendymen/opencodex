import { join } from "node:path";

import { readWindowsProcessCommandLineFromHandle } from "../config/windows-process-command-line";
import { resolveTrustedWindowsSystemDirectory } from "../lib/windows-elevation";
import type { WindowsCheckedStopResult } from "../service/windows-checked-stop";
import type { WindowsStopProcessEntry } from "../service/windows-process-evidence";
import { fileTimeToEpochMs } from "../service/windows-process-native";
import { windowsWrapperImage } from "../service/windows-stop-binding";

export const FORK_FAST_WINDOWS_STOP_ENV = "OCX_FORK_FAST_WINDOWS_STOP";
const FORK_FAST_WINDOWS_STOP_HOLD_FLOOR_MS = 500;

const TH32CS_SNAPPROCESS = 0x0000_0002;
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x0010_0000;
const WAIT_TIMEOUT = 0x0000_0102;
const ERROR_NO_MORE_FILES = 18;
// Windows x64 PROCESSENTRY32W 结构体大小与字段偏移
const PROCESSENTRY32W_BYTES = 568;
const PROCESSENTRY32W_PID_OFFSET = 8;
const PROCESSENTRY32W_PARENT_PID_OFFSET = 32;
const PROCESSENTRY32W_EXE_OFFSET = 44;
const PROCESSENTRY32W_MAX_EXE_UNITS = 260;

// Windows x64 PROCESS_BASIC_INFORMATION 结构体大小与字段偏移
const PROCESS_BASIC_INFORMATION_CLASS = 0;
const PROCESS_BASIC_INFORMATION_BYTES = 48;
const PBI_UNIQUE_PID_OFFSET = 32;
const PBI_INHERITED_PID_OFFSET = 40;
const IMAGE_NAME_INITIAL_UNITS = 1024;
const IMAGE_NAME_MAX_UNITS = 32_768;

const NO_ERROR = 0;
const ERROR_INSUFFICIENT_BUFFER = 122;
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const INITIAL_TCP_TABLE_BYTES = 16_384;
const MAX_TCP_TABLE_BYTES = 32 * 1024 * 1024;
const TCP4_ROW_BYTES = 24;
const TCP4_PORT_OFFSET = 8;
const TCP4_PID_OFFSET = 20;
const TCP6_ROW_BYTES = 56;
const TCP6_PORT_OFFSET = 20;
const TCP6_PID_OFFSET = 52;

const USER_ACCOUNT_SID_PATTERN = /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/i;
const UTF16LE_DECODER = new TextDecoder("utf-16le");

type Handle = number | bigint;

interface NativeProcessSnapshotApi {
  readHandleUserSid(handle: Handle): string;
  createSnapshot(): Handle;
  processFirst(snapshot: Handle, buffer: Uint8Array): number;
  processNext(snapshot: Handle, buffer: Uint8Array): number;
  lastError(): number;
  openProcess(pid: number): Handle;
  queryImageBasename(handle: Handle): string | null;
  queryBasicPidPair(handle: Handle): { pid: bigint; parentPid: bigint } | null;
  getProcessTimes(handle: Handle, times: BigUint64Array): number;
  waitZero(handle: Handle): number;
  currentProcess(): Handle;
  closeHandle(handle: Handle): void;
}

interface NativeTcpTableApi {
  getExtendedTcpTable(
    buffer: Uint8Array,
    sizeOut: Uint32Array,
    family: number,
  ): number;
}

let processSnapshotApi: NativeProcessSnapshotApi | null | undefined;
let tcpTableApi: NativeTcpTableApi | null | undefined;

/** 判断是否启用 Windows 快速停服开关。 */
export function isForkFastWindowsStopEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === "win32" && env[FORK_FAST_WINDOWS_STOP_ENV] === "1";
}

/** 在已确认停稳且无游离 wrapper 时缩短 Part B 静默保持时间。 */
export function fastWindowsStopHoldFloorMs(
  result: Pick<WindowsCheckedStopResult, "outcome" | "unbound"> | null,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (!isForkFastWindowsStopEnabled(env)) return undefined;
  if (result?.outcome !== "stopped" || result.unbound.length > 0) return undefined;
  return FORK_FAST_WINDOWS_STOP_HOLD_FLOOR_MS;
}

// 仅在 Windows x64 按需加载 kernel32、advapi32 与 ntdll 符号
function loadProcessSnapshotApi(): NativeProcessSnapshotApi | null {
  if (processSnapshotApi !== undefined) return processSnapshotApi;
  processSnapshotApi = null;
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  let kernelLib: { close(): void } | undefined;
  let advapiLib: { close(): void } | undefined;
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const { readWindowsCurrentSid } = require("../codex/windows-current-sid") as typeof import("../codex/windows-current-sid");
    const systemDirectory = resolveTrustedWindowsSystemDirectory();
    const kernel = ffi.dlopen(join(systemDirectory, "kernel32.dll"), {
      CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
      Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
      Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
      GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
      GetCurrentProcess: { args: [], returns: "u64" },
      CloseHandle: { args: ["u64"], returns: "i32" },
      LocalFree: { args: ["ptr"], returns: "ptr" },
    });
    kernelLib = kernel;
    const advapi = ffi.dlopen(join(systemDirectory, "advapi32.dll"), {
      OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
      GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
      ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    });
    advapiLib = advapi;
    const ntdll = ffi.dlopen(join(systemDirectory, "ntdll.dll"), {
      NtQueryInformationProcess: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    });
    const k = kernel.symbols;
    const a = advapi.symbols;
    const n = ntdll.symbols;
    const { ptr, read } = ffi;
    const pbiBuf = new Uint8Array(PROCESS_BASIC_INFORMATION_BYTES);
    const pbiView = new DataView(pbiBuf.buffer, pbiBuf.byteOffset, pbiBuf.byteLength);
    const pbiReturnLen = new Uint32Array(1);
    const shortImageBuf = new Uint16Array(IMAGE_NAME_INITIAL_UNITS);

    processSnapshotApi = {
      readHandleUserSid: handle => readWindowsCurrentSid({
        openProcessToken: (access, token) => a.OpenProcessToken(handle, access, ptr(token)),
        getTokenInformation: (token, kind, buffer, length) =>
          a.GetTokenInformation(token, kind, ptr(buffer), buffer.byteLength, ptr(length)),
        convertSidToStringSid: (sid, output) =>
          a.ConvertSidToStringSidW(sid as import("bun:ffi").Pointer, ptr(output)),
        readCodeUnit: (address, offset) => read.u16(address as import("bun:ffi").Pointer, offset),
        localFree: address => { k.LocalFree(address as import("bun:ffi").Pointer); },
        closeHandle: token => { k.CloseHandle(token); },
      }),
      createSnapshot: () => k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0),
      processFirst: (snapshot, buffer) => k.Process32FirstW(snapshot, ptr(buffer)),
      processNext: (snapshot, buffer) => k.Process32NextW(snapshot, ptr(buffer)),
      lastError: () => Number(k.GetLastError()) >>> 0,
      openProcess: pid => k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid),
      queryImageBasename(handle) {
        let buffer = shortImageBuf;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const lengthOut = new Uint32Array([buffer.length]);
          if (k.QueryFullProcessImageNameW(handle, 0, ptr(buffer), ptr(lengthOut)) !== 0) {
            const units = lengthOut[0]!;
            if (units === 0 || units > buffer.length) return null;
            const fullPath = UTF16LE_DECODER.decode(
              new Uint8Array(buffer.buffer, buffer.byteOffset, units * 2),
            ).trim();
            const base = fullPath.split(/[\\/]/).pop()?.trim() ?? "";
            return base || null;
          }
          if ((Number(k.GetLastError()) >>> 0) !== ERROR_INSUFFICIENT_BUFFER || attempt > 0) return null;
          buffer = new Uint16Array(IMAGE_NAME_MAX_UNITS);
        }
        return null;
      },
      queryBasicPidPair(handle) {
        pbiReturnLen[0] = 0;
        const status = n.NtQueryInformationProcess(
          handle,
          PROCESS_BASIC_INFORMATION_CLASS,
          ptr(pbiBuf),
          PROCESS_BASIC_INFORMATION_BYTES,
          ptr(pbiReturnLen),
        ) >>> 0;
        if (status !== 0) return null;
        return {
          pid: pbiView.getBigUint64(PBI_UNIQUE_PID_OFFSET, true),
          parentPid: pbiView.getBigUint64(PBI_INHERITED_PID_OFFSET, true),
        };
      },
      getProcessTimes: (handle, times) => {
        const base = ptr(times);
        return k.GetProcessTimes(handle, base, base + 8, base + 16, base + 24);
      },
      waitZero: handle => Number(k.WaitForSingleObject(handle, 0)) >>> 0,
      currentProcess: () => k.GetCurrentProcess(),
      closeHandle: handle => { k.CloseHandle(handle); },
    };
  } catch {
    try { advapiLib?.close(); } catch { /* 清理失败忽略 */ }
    try { kernelLib?.close(); } catch { /* 清理失败忽略 */ }
    processSnapshotApi = null;
  }
  return processSnapshotApi;
}

// 仅在 Windows x64 按需加载 iphlpapi 的 GetExtendedTcpTable
function loadTcpTableApi(): NativeTcpTableApi | null {
  if (tcpTableApi !== undefined) return tcpTableApi;
  tcpTableApi = null;
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const systemDirectory = resolveTrustedWindowsSystemDirectory();
    const iphlpapi = ffi.dlopen(join(systemDirectory, "iphlpapi.dll"), {
      GetExtendedTcpTable: { args: ["ptr", "ptr", "i32", "u32", "u32", "u32"], returns: "u32" },
    });
    const { ptr } = ffi;
    const { GetExtendedTcpTable } = iphlpapi.symbols;
    tcpTableApi = {
      getExtendedTcpTable: (buffer, sizeOut, family) =>
        GetExtendedTcpTable(ptr(buffer), ptr(sizeOut), 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0) >>> 0,
    };
  } catch {
    tcpTableApi = null;
  }
  return tcpTableApi;
}

// 从 PROCESSENTRY32W 读取以 NUL 结尾的 UTF-16LE 可执行文件名
function decodeExeName(buffer: Uint8Array, view: DataView): string | null {
  let units = 0;
  while (units < PROCESSENTRY32W_MAX_EXE_UNITS) {
    if (view.getUint16(PROCESSENTRY32W_EXE_OFFSET + units * 2, true) === 0) break;
    units += 1;
  }
  if (units === 0) return null;
  const decoded = UTF16LE_DECODER.decode(
    buffer.subarray(PROCESSENTRY32W_EXE_OFFSET, PROCESSENTRY32W_EXE_OFFSET + units * 2),
  ).trim();
  return decoded || null;
}

// 与 windows-process-evidence 保持一致的用户 SID 归属判定
function classifyForeignOwner(ownerSid: string, currentSid: string): boolean | null {
  if (!USER_ACCOUNT_SID_PATTERN.test(currentSid)) return null;
  if (ownerSid === currentSid) return false;
  return USER_ACCOUNT_SID_PATTERN.test(ownerSid) ? true : null;
}

// 在同一进程句柄上核对文件名、PID 与父 PID，识别快照后发生的 PID 复用
function verifyHandleIdentity(
  api: NativeProcessSnapshotApi,
  handle: Handle,
  pid: number,
  rawParent: number,
  snapshotName: string | null,
): "match" | "reused" | "unverified" {
  const imageBasename = api.queryImageBasename(handle);
  if (snapshotName !== null && imageBasename !== null
    && imageBasename.toLowerCase() !== snapshotName.toLowerCase()) {
    return "reused";
  }
  const basic = api.queryBasicPidPair(handle);
  if (basic !== null && (basic.pid !== BigInt(pid) || basic.parentPid !== BigInt(rawParent))) {
    return "reused";
  }
  if (basic === null || (snapshotName !== null && imageBasename === null)) {
    return "unverified";
  }
  return "match";
}

/** 通过 Win32 API 直接读取进程快照，失败或超时返回 null 交由官方路径处理。 */
export function readWindowsProcessSnapshotNative(timeoutMs: number): WindowsStopProcessEntry[] | null {
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  const api = loadProcessSnapshotApi();
  if (!api) return null;

  const deadline = performance.now() + timeoutMs;
  let currentSid: string | null = null;
  try {
    currentSid = api.readHandleUserSid(api.currentProcess());
  } catch {
    currentSid = null;
  }

  let snapshot: Handle;
  try {
    snapshot = api.createSnapshot();
  } catch {
    return null;
  }
  const snapshotValue = BigInt(snapshot);
  if (snapshotValue === 0n || snapshotValue === INVALID_HANDLE_VALUE) return null;

  try {
    const entryBuf = new Uint8Array(PROCESSENTRY32W_BYTES);
    const view = new DataView(entryBuf.buffer, entryBuf.byteOffset, entryBuf.byteLength);
    view.setUint32(0, PROCESSENTRY32W_BYTES, true);
    let hasEntry = api.processFirst(snapshot, entryBuf) !== 0;
    if (!hasEntry) return null;

    const times = new BigUint64Array(4);
    const entries: WindowsStopProcessEntry[] = [];
    while (hasEntry) {
      if (performance.now() >= deadline) return null;
      const pid = view.getUint32(PROCESSENTRY32W_PID_OFFSET, true);
      if (pid > 0) {
        const rawParent = view.getUint32(PROCESSENTRY32W_PARENT_PID_OFFSET, true);
        const parentPid = rawParent > 0 ? rawParent : null;
        const name = decodeExeName(entryBuf, view);

        let skipEntry = false;
        let startTime: number | null = null;
        let commandLine: string | null = null;
        let foreignOwner: boolean | null = null;
        const handle = api.openProcess(pid);
        if (handle) {
          try {
            // 进程已退出或等待状态非运行中时直接跳过，避免把已退出进程留作 unreadable
            if (api.waitZero(handle) !== WAIT_TIMEOUT) {
              skipEntry = true;
            } else {
              const identity = verifyHandleIdentity(api, handle, pid, rawParent, name);
              if (identity === "reused") {
                // 快照到 OpenProcess 之间 PID 已被复用，跳过该失配句柄避免拼接两个进程的字段
                skipEntry = true;
              } else if (identity === "match") {
                if (api.getProcessTimes(handle, times) !== 0) {
                  startTime = fileTimeToEpochMs(times[0]!);
                }
                commandLine = readWindowsProcessCommandLineFromHandle(handle) ?? null;
                const isCandidate = name === null
                  || windowsWrapperImage(name) !== null
                  || (commandLine !== null && commandLine.toLowerCase().includes("opencodex-service"));
                if (isCandidate && startTime !== null && currentSid !== null) {
                  try {
                    foreignOwner = classifyForeignOwner(api.readHandleUserSid(handle), currentSid);
                  } catch {
                    foreignOwner = null;
                  }
                }
                // 读取期间进程退出时跳过该条目，不推入残缺记录
                if (api.waitZero(handle) !== WAIT_TIMEOUT) {
                  skipEntry = true;
                }
              }
            }
          } finally {
            api.closeHandle(handle);
          }
        }
        if (!skipEntry) {
          entries.push({ pid, parentPid, name, commandLine, startTime, foreignOwner });
        }
      }
      hasEntry = api.processNext(snapshot, entryBuf) !== 0;
    }

    // Process32NextW 返回 0 后须立刻校验 ERROR_NO_MORE_FILES，其余错误视为快照不完整
    if (api.lastError() !== ERROR_NO_MORE_FILES) return null;
    if (entries.length === 0 || performance.now() >= deadline) return null;
    return entries;
  } catch {
    return null;
  } finally {
    api.closeHandle(snapshot);
  }
}

// 扫描单个地址族的 TCP 监听表，缓冲区不足时最多重试 2 次
function collectTcpListeners(
  api: NativeTcpTableApi,
  family: number,
  rowBytes: number,
  portOffset: number,
  pidOffset: number,
  port: number,
  out: Set<number>,
): boolean {
  let size = INITIAL_TCP_TABLE_BYTES;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (size < 4 || size > MAX_TCP_TABLE_BYTES) return false;
    const buffer = new Uint8Array(size);
    const sizeOut = new Uint32Array([size]);
    const rc = api.getExtendedTcpTable(buffer, sizeOut, family);
    if (rc === NO_ERROR) {
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const count = view.getUint32(0, true);
      if (4 + count * rowBytes > buffer.byteLength) return false;
      for (let index = 0; index < count; index += 1) {
        const rowBase = 4 + index * rowBytes;
        if (view.getUint16(rowBase + portOffset, false) !== port) continue;
        const pid = view.getUint32(rowBase + pidOffset, true);
        if (pid > 0) out.add(pid);
      }
      return true;
    }
    if (rc !== ERROR_INSUFFICIENT_BUFFER) return false;
    const needed = sizeOut[0]!;
    if (needed <= size || needed > MAX_TCP_TABLE_BYTES) return false;
    size = needed;
  }
  return false;
}

/** 通过 GetExtendedTcpTable 直接查询监听指定端口的 PID 列表，失败返回 null。 */
function scanWindowsListenPidsNative(port: number): number[] | null {
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  const api = loadTcpTableApi();
  if (!api) return null;
  try {
    const pids = new Set<number>();
    const v4Ok = collectTcpListeners(api, AF_INET, TCP4_ROW_BYTES, TCP4_PORT_OFFSET, TCP4_PID_OFFSET, port, pids);
    if (!v4Ok) return null;
    const v6Ok = collectTcpListeners(api, AF_INET6, TCP6_ROW_BYTES, TCP6_PORT_OFFSET, TCP6_PID_OFFSET, port, pids);
    if (!v6Ok) return null;
    return [...pids].sort((left, right) => left - right);
  } catch {
    return null;
  }
}

export function tryScanWindowsListenPidsFast(
  port: number,
  simulated: boolean,
): { ok: true; pids: number[] } | null {
  if (simulated || !isForkFastWindowsStopEnabled()) return null;
  const nativePids = scanWindowsListenPidsNative(port);
  return nativePids !== null ? { ok: true, pids: nativePids } : null;
}
