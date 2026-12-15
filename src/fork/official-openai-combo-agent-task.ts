import { targetKey } from "../combos/identifiers";
import type { NormalizedComboTarget } from "../combos/types";
import { isCommandCodeDecisionRoute } from "../providers/command-code-decision-models";
import { isCanonicalOpenAiForwardProvider, isOfficialOpenAiKeyResponsesDestination } from "../providers/openai-tiers-destination";
import { captureOpenAiVirtualWirePolicy, resolveOpenAiVirtualModel } from "../providers/openai-virtual-models";
import type { InboundWire } from "../providers/registry";
import { routedProviderConfig } from "../providers/routed-config";
import { routeConcreteModel, type RouteResult } from "../router";
import { resolveWireProtocolOverride } from "../server/adapter-resolve";
import { parseSyntheticRowId } from "../server/fast-row";
import { agentTaskRecoveryConfig } from "../server/responses/agent-task-recovery";
import { hasStrictBackendEncryptedAgentTask } from "../server/responses/encrypted-payload";
import type { OcxComboStrategy, OcxConfig } from "../types";

export function isOfficialOpenAiComboAgentTaskRoute(route: RouteResult, inboundWire: InboundWire): boolean {
  if (route.combo || inboundWire !== "responses") return false;
  const virtual = resolveOpenAiVirtualModel(route.providerName, route.modelId);
  const wireRoute = virtual ? { ...route, modelId: virtual.wireModelId } : route;
  if (virtual) captureOpenAiVirtualWirePolicy(wireRoute, virtual, inboundWire);
  const provider = resolveWireProtocolOverride(
    wireRoute.providerName, wireRoute.modelId, wireRoute.provider, inboundWire, wireRoute.staticPolicy,
  );
  return isOfficialOpenAiKeyResponsesDestination(provider);
}

export function officialOpenAiComboAgentTaskFallbackTargets(
  config: OcxConfig,
  targets: readonly NormalizedComboTarget[],
  inboundWire: InboundWire,
): ReadonlySet<string> {
  const fallbackTargets = new Set<string>();
  if (inboundWire !== "responses") return fallbackTargets;

  let seenSubscription = false;
  for (const target of targets) {
    const configured = config.providers[target.provider];
    if (!configured) continue;
    try {
      const route = configured.disabled === true ? undefined
        : routeConcreteModel(config, `${target.provider}/${target.model}`);
      // A disabled subscription still defines the configured order. It cannot be routed, so
      // classify its provider with the same registry defaults the live router would apply.
      if (isCanonicalOpenAiForwardProvider(route?.provider ?? routedProviderConfig(target.provider, configured))) {
        seenSubscription = true;
        fallbackTargets.clear();
      } else if (seenSubscription && route && isOfficialOpenAiComboAgentTaskRoute(route, inboundWire)) {
        fallbackTargets.add(targetKey(target));
      }
    } catch { /* The target is ineligible if it cannot resolve. */ }
  }
  return fallbackTargets;
}

export interface OfficialApiComboFallbackPolicyParams {
  config: OcxConfig;
  liveConfig: OcxConfig;
  comboId: string;
  comboStrategy: OcxComboStrategy;
  targets: readonly NormalizedComboTarget[];
  inboundWire: InboundWire;
  taskInput: unknown;
  unreadableTask: boolean;
}

export interface OfficialApiComboFallbackPolicy {
  readonly strictFallbackDecryptNeeded: boolean;
  canFallbackDecrypt(target: NormalizedComboTarget, route: RouteResult): boolean;
  officialApiAgentTaskFallbackIsCurrent(target: NormalizedComboTarget): (() => boolean) | undefined;
}

/** 构造官方 OpenAI 密钥的加密任务后备策略。 */
export function createOfficialApiComboFallbackPolicy(
  params: OfficialApiComboFallbackPolicyParams,
): OfficialApiComboFallbackPolicy {
  const { config, liveConfig, comboId, inboundWire } = params;
  const requestComboDefinition = config.combos?.[comboId];
  const liveComboDefinition = liveConfig.combos?.[comboId];
  const officialApiFallbackIsCurrent = () => config.combos?.[comboId] === requestComboDefinition
    && liveConfig.combos?.[comboId] === liveComboDefinition;

  const strictBackendTask = !params.unreadableTask && hasStrictBackendEncryptedAgentTask(params.taskInput);
  const apiFallbackTargetKeys = (params.unreadableTask || strictBackendTask) && params.comboStrategy === "failover"
    ? officialOpenAiComboAgentTaskFallbackTargets(config, params.targets, inboundWire)
    : undefined;
  const strictFallbackDecryptNeeded = strictBackendTask
    && (agentTaskRecoveryConfig(config) !== null || (apiFallbackTargetKeys?.size ?? 0) > 0);

  return {
    strictFallbackDecryptNeeded,
    canFallbackDecrypt(target, route) {
      return apiFallbackTargetKeys?.has(targetKey(target)) === true
        && officialApiFallbackIsCurrent()
        && isOfficialOpenAiComboAgentTaskRoute(route, inboundWire);
    },
    officialApiAgentTaskFallbackIsCurrent(target) {
      return apiFallbackTargetKeys?.has(targetKey(target)) ? officialApiFallbackIsCurrent : undefined;
    },
  };
}

/** 只在启用恢复时过滤掉命令决策模型目标。 */
export function filterComboRecoveryEligible(
  config: OcxConfig,
  encryptedTaskRecoveryAdmitted: boolean,
  recoveryEligible: (target: NormalizedComboTarget) => boolean,
): (target: NormalizedComboTarget) => boolean {
  return target => {
    if (!recoveryEligible(target)) return false;
    if (!encryptedTaskRecoveryAdmitted) return true;
    try {
      const selector = `${target.provider}/${target.model}`;
      const { fastRow, effortRow } = parseSyntheticRowId(selector, config);
      const route = routeConcreteModel(config, fastRow?.baseId ?? effortRow?.baseId ?? selector);
      return !isCommandCodeDecisionRoute(route.provider, route.modelId);
    } catch {
      return true;
    }
  };
}
