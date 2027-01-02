import { parseAuthorizationScheme } from "../lib/authorization-scheme";
import { classifyRequestPeer, currentRequestIsLocal } from "../lib/request-peer-scope";
import {
  captureFilteredLoopbackBearer,
  carryFilteredLoopbackBearerPrincipal,
  forkModelApiRecoveryPrincipal,
  isContextPrincipalCurrent,
  markForkModelApiRecoveryRequest,
  markLoopbackRelayRecoveryRequest,
  removeLoopbackRelayBearer,
  resolveDataPlaneAdmissionSecret,
  resolveFilteredLoopbackBearer,
  resolveFilteredReplayPrincipal,
  resolveLoopbackResponsesRelayUsage,
  withLoopbackRelayBearerRemoved,
  type DataPlaneAdmission,
} from "../server/auth-cors";
import type { OcxConfig } from "../types";
import { convertedResponsePeerAddress } from "./model-conversion-http";

export function resolveLoopbackSidecarBearer(
  ingress: string,
  headers: Headers,
  config: OcxConfig,
  admission: DataPlaneAdmission | null,
): DataPlaneAdmission | null {
  if (ingress !== "public" || admission?.source !== "loopback" || headers.get("x-opencodex-api-key")?.trim()) return admission;
  const authorization = parseAuthorizationScheme(headers.get("authorization"));
  if (authorization.kind !== "bearer") return admission;
  return resolveDataPlaneAdmissionSecret(authorization.token, config, "bearer") ?? admission;
}

type LoopbackRelayUsage = ReturnType<typeof resolveLoopbackResponsesRelayUsage>;

function resolveLoopbackRelayUsageForIngress(
  req: Request,
  ingress: string,
  config: OcxConfig,
  admission: DataPlaneAdmission,
): LoopbackRelayUsage {
  return ingress === "public" && admission.kind === "loopback" && currentRequestIsLocal()
    ? resolveLoopbackResponsesRelayUsage(req.headers, config) : undefined;
}

function resolveForkRecoveryPrincipal(
  req: Request,
  admission: DataPlaneAdmission,
  config: OcxConfig,
  getPeerAddress: () => string | null | undefined,
): string | null {
  const peerAddress = convertedResponsePeerAddress(req) ?? getPeerAddress();
  return forkModelApiRecoveryPrincipal(
    req,
    admission,
    config,
    classifyRequestPeer("public", peerAddress, config.dashboardTrustedProxy, req.headers).local,
  );
}

/** Strip loopback relay bearer headers for WS `/v1/responses` and collect Fork socket metadata. */
export function prepareResponsesWsSidecarAdmission(
  req: Request,
  forwardHeaders: Headers,
  ingress: string,
  config: OcxConfig,
  admission: DataPlaneAdmission,
  getPeerAddress: () => string | null | undefined,
): {
  usageApiKeyId?: string;
  usageApiKeyPrincipalId?: string;
  filteredBearer?: string;
  forkModelRecoveryPrincipal?: string | null;
} {
  const relayUsage = resolveLoopbackRelayUsageForIngress(req, ingress, config, admission);
  const filteredBearer = relayUsage?.stripBearer ? captureFilteredLoopbackBearer(req, config, admission) : undefined;
  if (relayUsage?.stripBearer) removeLoopbackRelayBearer(forwardHeaders);
  return {
    ...(relayUsage?.contextPrincipalId ? {
      usageApiKeyId: relayUsage.apiKeyId,
      usageApiKeyPrincipalId: relayUsage.contextPrincipalId,
    } : {}),
    ...(filteredBearer ? { filteredBearer } : {}),
    ...(ingress === "fork-model-api" ? {
      forkModelRecoveryPrincipal: resolveForkRecoveryPrincipal(req, admission, config, getPeerAddress),
    } : {}),
  };
}

/** Prepare the compact request and relay key id for `POST /v1/responses/compact`. */
export function prepareLoopbackResponsesCompactRequest(
  req: Request,
  ingress: string,
  config: OcxConfig,
  admission: DataPlaneAdmission,
): { compactReq: Request; apiKeyId?: string } {
  const relayUsage = resolveLoopbackRelayUsageForIngress(req, ingress, config, admission);
  const compactReq = relayUsage?.stripBearer ? withLoopbackRelayBearerRemoved(req, config, admission) : req;
  return {
    compactReq,
    ...(relayUsage ? { apiKeyId: relayUsage.apiKeyId } : {}),
  };
}

interface ResponsesHttpSidecarAdmission {
  readonly inboundReq: Request;
  readonly forwardReq: Request;
  readonly ingress: string;
  readonly config: OcxConfig;
  readonly admission: DataPlaneAdmission;
  readonly relayUsage: LoopbackRelayUsage;
  readonly apiKeyId?: string;
}

/** Resolve loopback relay usage and strip bearer headers before session identity promotion. */
export function beginResponsesHttpSidecarAdmission(
  inboundReq: Request,
  ingress: string,
  config: OcxConfig,
  admission: DataPlaneAdmission,
): ResponsesHttpSidecarAdmission {
  const relayUsage = resolveLoopbackRelayUsageForIngress(inboundReq, ingress, config, admission);
  const forwardReq = relayUsage?.stripBearer ? withLoopbackRelayBearerRemoved(inboundReq, config, admission) : inboundReq;
  return {
    inboundReq,
    forwardReq,
    ingress,
    config,
    admission,
    relayUsage,
    ...(relayUsage ? { apiKeyId: relayUsage.apiKeyId } : {}),
  };
}

const liveReplayPrincipals = new WeakSet<object>();

export function isLiveReplayPrincipalRevoked(
  replayPrincipal: Readonly<{ clientPrincipalId: string | undefined }> | undefined,
): boolean {
  return Boolean(replayPrincipal && liveReplayPrincipals.has(replayPrincipal) && !replayPrincipal.clientPrincipalId);
}

/** Bind filtered replay principal and recovery markers onto the promoted `/v1/responses` request. */
export function completeResponsesHttpSidecarAdmission(
  state: ResponsesHttpSidecarAdmission,
  sessionReq: Request,
  getLiveConfig: () => Pick<OcxConfig, "apiKeys">,
  getPeerAddress: () => string | null | undefined,
): Readonly<{ clientPrincipalId: string | undefined }> | undefined {
  const { inboundReq, forwardReq, ingress, config, admission, relayUsage } = state;
  if (relayUsage?.stripBearer) carryFilteredLoopbackBearerPrincipal(forwardReq, sessionReq);
  const capturedReplayPrincipal = relayUsage?.stripBearer
    ? resolveFilteredReplayPrincipal(inboundReq, config, admission, sessionReq.headers) : undefined;
  const replayPrincipal = capturedReplayPrincipal && {
    get clientPrincipalId() {
      const principal = capturedReplayPrincipal.clientPrincipalId;
      return isContextPrincipalCurrent(principal, getLiveConfig()) ? principal : undefined;
    },
  };
  if (replayPrincipal) liveReplayPrincipals.add(replayPrincipal);
  if (relayUsage) markLoopbackRelayRecoveryRequest(sessionReq);
  if (ingress === "fork-model-api") {
    markForkModelApiRecoveryRequest(sessionReq, resolveForkRecoveryPrincipal(inboundReq, admission, config, getPeerAddress));
  }
  return replayPrincipal;
}

export function resolveWsTurnReplayPrincipal(
  filteredBearer: string | undefined,
  retainedPrincipal: Readonly<{ clientPrincipalId: string | undefined }> | undefined,
  getLiveConfig: () => OcxConfig,
): {
  replayPrincipal: Readonly<{ clientPrincipalId: string | undefined }> | undefined;
  replayPrincipalRevoked: boolean;
} {
  const replayPrincipal = filteredBearer || retainedPrincipal ? {
    get clientPrincipalId() {
      if (filteredBearer) return resolveFilteredLoopbackBearer(filteredBearer, getLiveConfig());
      const principal = retainedPrincipal?.clientPrincipalId;
      return isContextPrincipalCurrent(principal, getLiveConfig()) ? principal : undefined;
    },
  } : undefined;
  const hasAuthenticatedPrincipal = Boolean(filteredBearer || retainedPrincipal?.clientPrincipalId);
  if (replayPrincipal && hasAuthenticatedPrincipal) liveReplayPrincipals.add(replayPrincipal);
  const replayPrincipalRevoked = hasAuthenticatedPrincipal && !replayPrincipal?.clientPrincipalId;
  return { replayPrincipal, replayPrincipalRevoked };
}
