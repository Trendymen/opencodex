import {
  collectCodexAppServerCatalogStateForRequest,
  formatStaleCodexAppServerWarning,
  resetCodexAppServerCatalogStateCache,
  type CodexAppServerProcessIo,
} from "../codex/app-server-processes";

/** 启动写完目录后异步检查旧的 Codex app-server，发现过期时打印警告。 */
export async function warnIfStaleCodexAppServersAfterStartupWriteAsync(
  options: { log?: Pick<Console, "error">; io?: CodexAppServerProcessIo } = {},
): Promise<{ warned: boolean }> {
  try {
    resetCodexAppServerCatalogStateCache();
    const status = await collectCodexAppServerCatalogStateForRequest(options.io ?? {});
    if (status.state !== "stale") return { warned: false };
    options.log?.error(formatStaleCodexAppServerWarning(status.processes));
    return { warned: true };
  } catch {
    return { warned: false };
  }
}
