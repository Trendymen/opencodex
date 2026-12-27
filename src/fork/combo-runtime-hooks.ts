import type { NormalizedComboTarget } from "../combos/types";
import { poolAccountProviderLabel } from "../providers/label";
import type { InboundWire } from "../providers/registry";
import { routeConcreteModel, type RouteResult } from "../router";
import { parseSyntheticRowId } from "../server/fast-row";
import type { RequestLogContext } from "../server/request-log";
import { hasUnreadableEncryptedAgentTask } from "../server/responses/encrypted-payload";
import type { OcxComboStrategy, OcxConfig } from "../types";
import {
  createOfficialApiComboFallbackPolicy,
  filterComboRecoveryEligible,
  type OfficialApiComboFallbackPolicy,
} from "./official-openai-combo-agent-task";

export { filterComboRecoveryEligible } from "./official-openai-combo-agent-task";
export {
  carryCodexPassthroughResponse,
  codexPassthroughRequestSource,
  codexPassthroughResponsePermissions,
} from "./codex-passthrough-turn";
export { bindCodexRequestHistory, linkCodexRequestReplay } from "./codex-passthrough-source";

/** 准备官方 OpenAI 密钥的加密任务后备策略与密文可读标记。 */
export function prepareComboOfficialApiFallback(
  config: OcxConfig,
  liveConfig: OcxConfig,
  comboId: string,
  combo: { strategy: OcxComboStrategy; targets: readonly NormalizedComboTarget[] },
  inboundWire: InboundWire | undefined,
  body: unknown,
): { officialApiFallback: OfficialApiComboFallbackPolicy; unreadableEncryptedAgentTask: boolean } {
  const taskInput = (body as { input?: unknown } | undefined)?.input;
  const unreadableTask = hasUnreadableEncryptedAgentTask(taskInput);
  const officialApiFallback = createOfficialApiComboFallbackPolicy({
    config,
    liveConfig,
    comboId,
    comboStrategy: combo.strategy,
    targets: combo.targets,
    inboundWire: inboundWire ?? "responses",
    taskInput,
    unreadableTask,
  });
  return {
    officialApiFallback,
    unreadableEncryptedAgentTask: unreadableTask || officialApiFallback.strictFallbackDecryptNeeded,
  };
}

/** 同步子请求日志中的失败码、原因提示、终态来源与原始上游状态码。 */
export function copyComboChildFailureFields(logCtx: RequestLogContext, childLog: RequestLogContext): void {
  if (childLog.errorCode !== undefined) logCtx.errorCode = childLog.errorCode;
  if (childLog.causeHint !== undefined) logCtx.causeHint = childLog.causeHint;
  if (childLog.terminalSource !== undefined) logCtx.terminalSource = childLog.terminalSource;
  if (childLog.upstreamHttpStatus !== undefined) logCtx.upstreamHttpStatus = childLog.upstreamHttpStatus;
}

/** 解析非原生子请求中合成行目标对应的基础账号路由。 */
export function resolveComboSyntheticAccountRoute(
  config: OcxConfig,
  target: Pick<NormalizedComboTarget, "provider" | "model">,
  fallbackRoute: RouteResult,
): RouteResult {
  const selector = `${target.provider}/${target.model}`;
  const { fastRow, effortRow } = parseSyntheticRowId(selector, config);
  const baseId = fastRow?.baseId ?? effortRow?.baseId;
  if (!baseId) return fallbackRoute;
  try {
    return routeConcreteModel(config, baseId);
  } catch {
    return fallbackRoute;
  }
}

/** 解析子请求日志对应的 Pool 账号标签。 */
export function resolveComboPoolAccountLabel(
  childLog: Pick<RequestLogContext, "provider" | "accountLogLabel">,
  providerName: string,
): string | undefined {
  return poolAccountProviderLabel(childLog.provider, providerName)
    ?? (childLog.accountLogLabel === "main" ? `${providerName}-main` : undefined);
}
