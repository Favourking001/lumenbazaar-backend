import { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import {
  classifySellerHttpOperation,
  isSellerApiKeyScope,
  isSellerApiKeyScopeSubset,
  isSellerOperationBlockedForSuspendedSeller,
  LumenError,
  sellerSuspendedError,
  SELLER_API_KEY_PREFIX,
  type SellerApiKeyPrincipal,
  type SellerApiKeyScope
} from "@lumenbazaar/shared";

import { type SellerApiKeyService } from "../services/sellerApiKeys.js";
import { type SellerApiKeyUsageService } from "../services/sellerApiKeyUsage.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Attached when a valid seller API key was presented on the request. */
    sellerApiKeyPrincipal?: SellerApiKeyPrincipal;
  }
}

export type SellerApiKeyAuthOptions = {
  sellerApiKeyService: SellerApiKeyService;
  /** Resolves the owning seller of a resource for write authorization. */
  resolveResourceSeller?: (resourceId: string) => Promise<string | undefined>;
  /**
   * When provided, every request authenticated with a seller API key is
   * recorded in the usage audit (key identifier, route template, outcome
   * class, source fingerprint). Requests whose key fails authentication are
   * not attributable to a key identifier and are not recorded.
   */
  sellerApiKeyUsageService?: SellerApiKeyUsageService;
};

/**
 * Authenticate seller API keys and enforce scopes on seller-owned routes.
 *
 * Registered BEFORE the rate-limit hook so authenticated keys are used as the
 * rate-limit identity and invalid keys are rejected before consuming quota.
 * Requests without a seller API key keep the existing unauthenticated
 * (testnet/public) behaviour; requests carrying a malformed, revoked, or
 * expired seller key always fail closed. A key-authenticated request may
 * only reach seller-facing routes covered by its granted scopes (catalog
 * read/write, seller read/write, payments:read, webhooks:manage); public
 * read routes stay public for every caller. See
 * docs/security/seller-api-key-scopes.md for the full boundary table.
 */
export function registerSellerApiKeyAuth(app: FastifyInstance, options: SellerApiKeyAuthOptions) {
  app.addHook("onRequest", async (request) => {
    const presented = presentedSellerApiKey(request);
    if (presented === undefined) {
      return;
    }

    // Throws LumenError (401/400) for invalid, revoked, or expired keys.
    request.sellerApiKeyPrincipal = await options.sellerApiKeyService.authenticate(presented);
  });

  if (options.sellerApiKeyUsageService !== undefined) {
    const usageService = options.sellerApiKeyUsageService;
    app.addHook("onResponse", async (request, reply) => {
      const principal = request.sellerApiKeyPrincipal;
      if (principal === undefined) {
        return;
      }
      try {
        await usageService.recordUsage({
          sellerId: principal.sellerId,
          keyId: principal.keyId,
          method: request.method,
          routeTemplate: request.routeOptions.url,
          statusCode: reply.statusCode,
          sourceAddress: request.ip,
          userAgent:
            typeof request.headers["user-agent"] === "string"
              ? request.headers["user-agent"]
              : undefined
        });
      } catch (error) {
        // The response has already been sent; a failed audit write must not
        // change its outcome. Log without key material or source details.
        request.log.warn(
          { err: error, keyId: principal.keyId },
          "seller API key usage audit record failed"
        );
      }
    });
  }

  app.addHook("preHandler", async (request) => {
    const principal = request.sellerApiKeyPrincipal;
    if (principal === undefined) {
      return;
    }

    const route = request.routeOptions.url;
    const method = request.method;

    // Suspension enforcement, centralized here for every key-authenticated
    // route: a suspended seller's key can still read and can still perform
    // recovery (revoke a key, delete a webhook endpoint, verify a domain),
    // but cannot start any write or paid-resource operation.
    if (principal.sellerSuspended === true) {
      const kind = classifySellerHttpOperation(method, route);
      if (isSellerOperationBlockedForSuspendedSeller(kind)) {
        throw sellerSuspendedError(principal.sellerId, kind);
      }
    }

    if (route === "/v1/resources" && method === "POST") {
      requireScope(principal, "resources:write");
      await requireBodySellerOwnership(request, principal);
      return;
    }

    if (route === "/v1/resources/bulk-mutations" && method === "POST") {
      // Ownership of every identifier in the batch is validated inside the
      // bulk mutation transaction; the hook only enforces the write scope.
      requireScope(principal, "resources:write");
      return;
    }

    if (route === "/v1/resources/:id" && (method === "PATCH" || method === "DELETE")) {
      requireScope(principal, "resources:write");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    if (route === "/v1/resources/:id/versions" && method === "GET") {
      // Version listing requires read scope and resource ownership
      requireScope(principal, "resources:read");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    if (route === "/v1/resources/:id/versions/:version" && method === "GET") {
      // Version retrieval requires read scope and resource ownership
      requireScope(principal, "resources:read");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    if (route === "/v1/resources/:id/rollback" && method === "POST") {
      requireScope(principal, "resources:write");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    // Moderation appeals: the owning seller submits/withdraws (write scope)
    // and reads (read scope). Reviewer routes (quarantine/review/decision)
    // are not seller routes at all; a seller key grants nothing there.
    if (
      (route === "/v1/resources/:id/appeals" && method === "POST") ||
      (route === "/v1/resources/:id/appeals/:appealId/withdraw" && method === "POST")
    ) {
      requireScope(principal, "resources:write");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    if (
      (route === "/v1/resources/:id/appeals" && method === "GET") ||
      (route === "/v1/resources/:id/appeals/:appealId" && method === "GET")
    ) {
      requireScope(principal, "resources:read");
      await requireResourceOwnership(request, principal, options);
      return;
    }

    if (route === "/v1/sellers/:sellerId/catalog" && method === "POST") {
      requireScope(principal, "resources:write");
      const sellerId = parseSellerIdParam(request);
      if (sellerId !== principal.sellerId) {
        throw new LumenError("FORBIDDEN", "API key does not belong to this seller.");
      }
      return;
    }

    // Payment reads require the dedicated payments:read scope. No seller
    // API key scope grants payment writes (creating or settling sessions),
    // so key-authenticated payment writes fail closed.
    if (route !== undefined && route.startsWith("/v1/payment-sessions")) {
      if (method !== "GET") {
        throw scopeDeniedError(principal, "payments:read");
      }
      requireScope(principal, "payments:read");
      return;
    }

    if (route !== undefined && route.startsWith("/v1/receipts/:receiptId")) {
      requireScope(principal, "payments:read");
      return;
    }

    if (route !== undefined && route.startsWith("/v1/sellers/:sellerId")) {
      const sellerId = parseSellerIdParam(request);
      if (sellerId !== principal.sellerId) {
        throw new LumenError("FORBIDDEN", "API key does not belong to this seller.");
      }
      requireScope(principal, sellerRouteScope(route, method));
      requireNoScopeEscalation(request, principal, route, method);
    }
  });
}

function presentedSellerApiKey(request: FastifyRequest) {
  const header = request.headers["x-api-key"];
  if (typeof header !== "string") {
    return undefined;
  }
  const value = header.trim();
  if (!value.startsWith(`${SELLER_API_KEY_PREFIX}_`)) {
    return undefined;
  }
  return value;
}

function requireScope(principal: SellerApiKeyPrincipal, scope: SellerApiKeyScope) {
  if (!principal.scopes.includes(scope)) {
    throw scopeDeniedError(principal, scope);
  }
}

/**
 * Scope failures use the public error model: FORBIDDEN with the required
 * scope and the key's granted scopes (scope names are not secret; the key
 * material itself is never included).
 */
function scopeDeniedError(principal: SellerApiKeyPrincipal, scope: SellerApiKeyScope) {
  return new LumenError("FORBIDDEN", `API key is missing the ${scope} scope.`, {
    details: { requiredScope: scope, grantedScopes: [...principal.scopes] }
  });
}

function sellerRouteScope(route: string, method: string): SellerApiKeyScope {
  // Webhook management is its own capability: seller:read/seller:write no
  // longer suffice, so existing keys must be reissued with webhooks:manage.
  if (
    route === "/v1/sellers/:sellerId/webhooks" ||
    route.startsWith("/v1/sellers/:sellerId/webhooks/")
  ) {
    return "webhooks:manage";
  }
  // Receipt streams and stream-access grants are payment reads.
  if (
    route === "/v1/sellers/:sellerId/receipts/stream" ||
    route === "/v1/sellers/:sellerId/stream-access"
  ) {
    return "payments:read";
  }
  if (method !== "GET") {
    return "seller:write";
  }
  return route === "/v1/sellers/:sellerId/resources" ? "resources:read" : "seller:read";
}

/**
 * A key must not mint broader access than it holds: scopes requested when
 * issuing a key, or when rotating one, have to be a subset of the calling
 * key's granted scopes. Unknown scope values are rejected here as well as
 * by body validation, so escalation attempts fail closed at the boundary.
 */
function requireNoScopeEscalation(
  request: FastifyRequest,
  principal: SellerApiKeyPrincipal,
  route: string,
  method: string
) {
  const isCreate = route === "/v1/sellers/:sellerId/api-keys" && method === "POST";
  const isRotate = route === "/v1/sellers/:sellerId/api-keys/:keyId/rotate" && method === "POST";
  if (!isCreate && !isRotate) {
    return;
  }

  const body = z.object({ scopes: z.unknown().optional() }).safeParse(request.body);
  const requested = body.success ? body.data.scopes : undefined;
  if (requested === undefined) {
    // Creation without scopes fails body validation downstream; rotation
    // without scopes inherits the previous key's scopes (checked in the
    // service against that key).
    return;
  }

  if (
    !Array.isArray(requested) ||
    requested.some((scope) => typeof scope !== "string" || !isSellerApiKeyScope(scope)) ||
    !isSellerApiKeyScopeSubset(requested as SellerApiKeyScope[], principal.scopes)
  ) {
    throw new LumenError(
      "FORBIDDEN",
      "API key cannot grant scopes beyond its own granted scopes.",
      { details: { grantedScopes: [...principal.scopes] } }
    );
  }
}

function parseSellerIdParam(request: FastifyRequest) {
  return sellerParamsSchema.parse(request.params).sellerId;
}

function parseResourceId(request: FastifyRequest) {
  return resourceParamsSchema.parse(request.params).id;
}

const sellerParamsSchema = z.object({
  sellerId: z.string().min(1)
});

const resourceParamsSchema = z.object({
  id: z.string().min(1)
});

async function requireBodySellerOwnership(
  request: FastifyRequest,
  principal: SellerApiKeyPrincipal
) {
  const body = z.object({ sellerId: z.string().min(1) }).safeParse(request.body);
  if (body.success && body.data.sellerId !== principal.sellerId) {
    throw new LumenError("FORBIDDEN", "API key cannot create resources for another seller.");
  }
}

async function requireResourceOwnership(
  request: FastifyRequest,
  principal: SellerApiKeyPrincipal,
  options: SellerApiKeyAuthOptions
) {
  const resourceId = parseResourceId(request);
  const owner = await options.resolveResourceSeller?.(resourceId);
  if (owner === undefined || owner !== principal.sellerId) {
    throw new LumenError("FORBIDDEN", "API key does not own this resource.");
  }
}
