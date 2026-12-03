import { codexConversationIdentity, codexLineageScopeKey } from "../../codex/lineage";
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";
import { isContextPrincipalCurrent, resolveContextPrincipal } from "../auth-cors";
import { advisorPlanRootConfig } from "./advisor-plan-slot";
import type { HandleResponsesOptions } from "./core-options";
import { resolveChosenTarget } from "./shadow-target-availability";

/**
 * Shadow calls that follow their conversation's provider (#9096).
 *
 * Codex sends title, summary and other helper calls with the same `thread-id`/`session-id`
 * headers as the conversation's ordinary turns, so `codexConversationIdentity` gives both the
 * same conversation key. With `shadowCallIntercept.followConversation` configured, the proxy
 * remembers which provider the last ordinary turn of each conversation was routed to (whether or
 * not that turn later succeeds) and sends an
 * intercepted helper call to the helper model the operator mapped to that provider.
 *
 * The record is process-local, bounded and never persisted. Without a recorded turn, without a
 * mapping for the provider, or when the mapped model does not resolve, the caller keeps the fixed
 * `shadowCallIntercept.model` target and its existing #5618 behavior.
 */
export const SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES = 2048;

/** Route reason recorded when a helper call went to its conversation's provider. */
export const SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON = "shadow-follow-conversation";

/**
 * The provider of each conversation's last ordinary turn, with the request that recorded it. A
 * later reroute of the same turn may update the record only while that request still owns it.
 *
 * The conversation key is shared by a whole agent tree (one Codex session), so a turn records
 * under two keys: its own thread within the session, and the session as a whole. A helper call
 * follows its own thread's record first, so a sub-agent turn on another provider never moves the
 * provider its parent's helper calls follow; only a helper call whose thread has no ordinary turn
 * on record falls back to the session's latest turn. A parent-only request (no `thread-id`)
 * belongs to its parent's thread.
 */
export type ShadowFollowConversationScope = Readonly<{ key: string | null; principal?: string }>;

type RequestBinding = {
  scope: ShadowFollowConversationScope;
  owner: object;
  config?: OcxConfig;
  replayPrincipal?: HandleResponsesOptions["replayPrincipal"];
};

const localScope: ShadowFollowConversationScope = Object.freeze({ key: "local" });
const disabledScope: ShadowFollowConversationScope = Object.freeze({ key: null });
const disabledBinding: RequestBinding = { scope: disabledScope, owner: {} };
const requestBindings = new WeakMap<Headers, RequestBinding>();
const providerByConversation = new Map<string, { providerName: string; owner: object }>();

export function bindShadowFollowConversation(config: OcxConfig, req: Request, options: HandleResponsesOptions): void {
  if (!followTargets(config)) {
    requestBindings.set(req.headers, disabledBinding);
    return;
  }
  const liveConfig = advisorPlanRootConfig(config);
  let scope = options.shadowFollowConversationScope;
  if (!scope) {
    const principal = options.replayPrincipal
      ? options.replayPrincipal.clientPrincipalId
      : resolveContextPrincipal(req, liveConfig, options.admission);
    if (principal) {
      scope = Object.freeze({ key: `principal:${principal}`, principal });
    } else if (options.replayPrincipal || (options.admission && options.admission.kind !== "loopback")) {
      scope = disabledScope;
    } else if (options.admission?.kind === "loopback") {
      if (req.headers.has("x-opencodex-api-key") || req.headers.has("x-api-key")) {
        scope = disabledScope;
      } else {
        const caller = codexLineageScopeKey(req.headers);
        scope = caller === "local" ? localScope : Object.freeze({ key: caller });
      }
    } else {
      scope = localScope;
    }
    options.shadowFollowConversationScope = scope;
  }
  requestBindings.set(req.headers, { scope, owner: {}, config: liveConfig, replayPrincipal: options.replayPrincipal });
}

function requestBinding(headers: Headers): RequestBinding {
  let binding = requestBindings.get(headers);
  if (!binding) {
    binding = { scope: localScope, owner: {} };
    requestBindings.set(headers, binding);
  }
  return binding;
}

function recordKeys(headers: Headers): { thread: string; session: string } | undefined {
  const binding = requestBinding(headers);
  const { key, principal } = binding.scope;
  if (key === null || (principal && (!binding.config || !isContextPrincipalCurrent(principal, binding.config)
    || (binding.replayPrincipal && binding.replayPrincipal.clientPrincipalId !== principal)))) return undefined;
  const identity = codexConversationIdentity(headers);
  if (!identity) return undefined;
  return { thread: `thread:${key}\0${identity.conversationKey}\0${identity.recordThreadId}`,
    session: `session:${key}\0${identity.conversationKey}` };
}

function setRecord(key: string, providerName: string, owner: object): void {
  // Re-inserting moves the key to the end, so eviction drops the least recently used record.
  providerByConversation.delete(key);
  providerByConversation.set(key, { providerName, owner });
  // Each conversation holds a session record plus one per thread, so the bound counts both.
  if (providerByConversation.size > SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES * 2) {
    const oldest = providerByConversation.keys().next().value;
    if (oldest !== undefined) providerByConversation.delete(oldest);
  }
}

function followTargets(config: OcxConfig): Record<string, string> | undefined {
  const targets = config.shadowCallIntercept?.followConversation;
  return targets && Object.keys(targets).length > 0 ? targets : undefined;
}

/** Record the provider an ordinary (non-helper) turn of this conversation was routed to. */
export function rememberConversationProvider(config: OcxConfig, headers: Headers, providerName: string): void {
  if (!followTargets(config)) return;
  const keys = recordKeys(headers);
  if (!keys) return;
  const { owner } = requestBinding(headers);
  setRecord(keys.session, providerName, owner);
  setRecord(keys.thread, providerName, owner);
}

/**
 * Update the record after a subagent fallback rerouted an already recorded ordinary turn, so later
 * helper calls follow the provider the turn was rerouted to. Unrecorded requests stay untouched, a
 * cancelled request never serves its fallback, and a newer turn of the same conversation that
 * recorded meanwhile keeps its record: a refresh only rewrites the record this request wrote.
 */
export function refreshConversationProvider(config: OcxConfig, headers: Headers, providerName: string, cancelled = false): void {
  if (cancelled || !followTargets(config)) return;
  const keys = recordKeys(headers);
  if (!keys) return;
  const { owner } = requestBinding(headers);
  for (const key of [keys.session, keys.thread]) {
    if (providerByConversation.get(key)?.owner === owner) setRecord(key, providerName, owner);
  }
}

/**
 * The helper model mapped to this conversation's last ordinary-turn provider, when it resolves.
 * Returns undefined whenever the caller should keep the fixed shadow-call target.
 */
export function followedShadowCallTarget(
  config: OcxConfig,
  headers: Headers,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const targets = followTargets(config);
  if (!targets) return undefined;
  const keys = recordKeys(headers);
  const providerName = keys
    ? (providerByConversation.get(keys.thread) ?? providerByConversation.get(keys.session))?.providerName
    : undefined;
  if (!providerName || !Object.hasOwn(targets, providerName)) return undefined;
  const model = targets[providerName]!;
  try {
    return "unavailable" in resolveChosenTarget(model, resolve) ? undefined : model;
  } catch {
    return undefined;
  }
}

/**
 * The model both intercept sites rewrite a helper call to: the followed target when one applies,
 * otherwise the fixed `shadowCallIntercept.model`. Undefined when no fixed target is configured.
 */
export function shadowCallTargetModel(
  config: OcxConfig,
  headers: Headers,
  resolve: (model: string) => RouteResult,
): string | undefined {
  const fixed = config.shadowCallIntercept?.model;
  if (!fixed) return undefined;
  return followedShadowCallTarget(config, headers, resolve) ?? fixed;
}

/**
 * Name a followed target in the persisted route decision, so the request log shows that this
 * helper call went to its conversation's provider rather than to the fixed target. Only ordinary
 * turns are recorded by `rememberConversationProvider`; the caller excludes helper, memory,
 * compaction and decision calls so they never move the provider a later helper call follows.
 */
export function markFollowedShadowRoute(route: RouteResult, targetModel: string, fixedModel: string | undefined): void {
  if (targetModel === fixedModel) return;
  route.routeReason = SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON;
  if (route.routeDecision) {
    route.routeDecision = {
      ...route.routeDecision,
      selected: { ...route.routeDecision.selected, reason: SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON },
    };
  }
}

/** Test hook: forget every recorded conversation. */
export function resetShadowFollowConversationForTests(): void {
  providerByConversation.clear();
}
