import type { OcxConfig } from "../../types";
import { type DataPlaneAdmission, type RequestPolicyView, withCors } from "../auth-cors";
import { withRemoteCatalogKeyId } from "./bounded-request";

export async function renderRemoteCatalog(
  req: Request,
  config: OcxConfig,
  policy: RequestPolicyView,
  admission: DataPlaneAdmission,
): Promise<Response> {
  const { serializePersistedCatalog, persistedCodexVersion, MAX_REMOTE_CATALOG_BYTES } = await import("../catalog-download");
  const serialized = await serializePersistedCatalog(config);
  if (serialized.body === null) {
    // Built directly rather than through formatErrorResponse: that helper derives
    // `code` from the status and message via classifyError, and these two need stable,
    // specific codes. `catalog_not_found` in particular is what lets a caller — and
    // tests/server/api-key-attribution.test.ts — tell "this route exists and has no catalog"
    // apart from "this route is gone", which is the difference between admission proof
    // and a vacuous pass.
    return withCors(
      new Response(JSON.stringify({
        error: { type: "invalid_request_error", code: "catalog_not_found", message: "no materialized catalog is available" },
      }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
      req,
      policy,
    );
  }
  // Size policy belongs to this route, not the shared serializer: the management route
  // must keep its existing behavior for a catalog of any supported size.
  if (serialized.bytes !== undefined && serialized.bytes > MAX_REMOTE_CATALOG_BYTES) {
    return withCors(
      new Response(JSON.stringify({
        error: { type: "server_error", code: "catalog_too_large", message: "catalog exceeds the maximum served size" },
      }), {
        status: 507,
        headers: { "content-type": "application/json" },
      }),
      req,
      policy,
    );
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    // Identity-varying content behind a credential: never let a shared cache keep it,
    // and never hand out a validator it could revalidate with. `no-cache` alone does
    // not prevent storage — it forces revalidation, and the revalidation is exactly
    // what would cross identities here, because this body varies by key type and key
    // id while the ETag would be derived from bytes alone. A store keyed on URL plus
    // validator could then serve one credential's representation to another. Proving
    // an identity-partitioned cache key across every intermediary in the path is a
    // much larger commitment than the bandwidth a 304 saves on this payload, so this
    // route declines the trade: no-store, no ETag, no 304.
    //
    // GET /api/catalog keeps its validator. That route is management-authenticated
    // and loopback-scoped, and its representation does not vary by data-key identity.
    "cache-control": "no-store",
  };
  const version = await persistedCodexVersion();
  if (version) headers["x-opencodex-codex-version"] = version;
  // No conditional handling: with no validator emitted, an If-None-Match on this route
  // can only have been guessed or copied from elsewhere, and honoring it would
  // reintroduce the cross-identity path above. Every request gets the full body.
  if (serialized.bytes !== undefined) headers["content-length"] = String(serialized.bytes);
  // HEAD returns identical status and headers with no body.
  return withRemoteCatalogKeyId(
    withCors(
      new Response(req.method === "HEAD" ? null : serialized.body, { status: 200, headers }),
      req,
      policy,
    ),
    admission,
  );
}
