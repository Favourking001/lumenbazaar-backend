import { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import {
  type CursorBindingContext,
  LumenError,
  MAX_CURSOR_TOKEN_LENGTH,
  type SellerApiKeyPrincipal,
  type SignedCursorCodec
} from "@lumenbazaar/shared";

import { createApiCursorCodec, sealRouteCursor, unsealRouteCursor } from "../http/cursors.js";
import { parseBody, parseParams, parseQuery } from "../http/validation.js";
import { SellerApiKeyService } from "../services/sellerApiKeys.js";
import {
  SELLER_API_KEY_USAGE_OUTCOMES,
  SellerApiKeyUsageService
} from "../services/sellerApiKeyUsage.js";
import { SellerService } from "../services/sellers.js";

export type SellerRouteOptions = {
  sellerService?: SellerService;
  sellerApiKeyService?: SellerApiKeyService;
  sellerApiKeyUsageService?: SellerApiKeyUsageService;
  cursorCodec?: SignedCursorCodec;
};

const usageWindowQuery = {
  keyId: z.string().min(1).max(128).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional()
};

export function registerSellerRoutes(app: FastifyInstance, options: SellerRouteOptions = {}) {
  const sellerService = options.sellerService ?? new SellerService();
  const sellerApiKeyService = options.sellerApiKeyService ?? new SellerApiKeyService();
  const sellerApiKeyUsageService =
    options.sellerApiKeyUsageService ?? new SellerApiKeyUsageService();
  const cursorCodec = options.cursorCodec ?? createApiCursorCodec();

  app.post("/v1/sellers", async (request) =>
    sellerService.createSeller(parseBody(request, z.unknown()))
  );

  app.get("/v1/sellers/:sellerId", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    return sellerService.getSeller(params.sellerId);
  });

  app.post("/v1/sellers/:sellerId/verify-domain", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    return sellerService.verifyDomain(params.sellerId, parseBody(request, z.unknown()));
  });

  /**
   * GET /v1/sellers/:sellerId/domain-verification
   * Read-only verification lifecycle state (active, expiring, expired, or
   * renewal-pending) with issue/expiry timestamps. Never rotates the
   * outstanding challenge and never returns the challenge token.
   */
  app.get("/v1/sellers/:sellerId/domain-verification", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    return sellerService.getDomainVerification(params.sellerId);
  });

  /**
   * POST /v1/sellers/:sellerId/api-keys
   * Issue a scoped seller API key. The plaintext key is returned exactly once;
   * only a SHA-256 hash is stored.
   */
  app.post("/v1/sellers/:sellerId/api-keys", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    await sellerService.getSeller(params.sellerId);
    return sellerApiKeyService.createKey(params.sellerId, parseBody(request, z.unknown()));
  });

  /**
   * GET /v1/sellers/:sellerId/api-keys
   * List key metadata (never plaintext or hashes).
   */
  app.get("/v1/sellers/:sellerId/api-keys", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    await sellerService.getSeller(params.sellerId);
    return sellerApiKeyService.listKeys(params.sellerId);
  });

  /**
   * POST /v1/sellers/:sellerId/api-keys/:keyId/rotate
   * Issue a replacement key; the previous key stays valid for a bounded
   * overlap window. The new plaintext is returned exactly once.
   */
  app.post("/v1/sellers/:sellerId/api-keys/:keyId/rotate", async (request) => {
    const params = parseParams(
      request,
      z.object({ sellerId: z.string().min(1), keyId: z.string().min(1) })
    );
    await sellerService.getSeller(params.sellerId);
    return sellerApiKeyService.rotateKey(
      params.sellerId,
      params.keyId,
      parseBody(request, z.object({}).passthrough())
    );
  });

  /**
   * GET /v1/sellers/:sellerId/api-keys/usage
   * Bounded, seller-scoped list of API key usage audit records, newest
   * first. Records reference keys by identifier only and never contain key
   * material, raw IP addresses, tokens, or request bodies. Unlike the other
   * seller reads, this endpoint fails closed: a valid seller API key with
   * the seller:read scope for this seller is required.
   */
  app.get("/v1/sellers/:sellerId/api-keys/usage", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    requireUsageAccess(request, params.sellerId);
    const query = parseQuery(
      request,
      z.object({
        ...usageWindowQuery,
        outcome: z.enum(SELLER_API_KEY_USAGE_OUTCOMES).optional(),
        cursor: z.string().min(1).max(MAX_CURSOR_TOKEN_LENGTH).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional()
      })
    );
    await sellerService.getSeller(params.sellerId);
    const binding: CursorBindingContext = {
      endpoint: "/v1/sellers/:sellerId/api-keys/usage",
      filters: {
        sellerId: params.sellerId,
        keyId: query.keyId,
        outcome: query.outcome,
        from: query.from,
        to: query.to
      },
      sort: "createdAt:desc,id:desc"
    };
    const innerCursor = unsealRouteCursor(cursorCodec, query.cursor, binding);
    const result = await sellerApiKeyUsageService.listUsage(params.sellerId, {
      ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
      ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
      ...(query.from === undefined ? {} : { from: new Date(query.from) }),
      ...(query.to === undefined ? {} : { to: new Date(query.to) }),
      ...(innerCursor === undefined ? {} : { cursor: innerCursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit })
    });
    return {
      ...result,
      nextCursor: sealRouteCursor(cursorCodec, result.nextCursor, binding)
    };
  });

  /**
   * GET /v1/sellers/:sellerId/api-keys/usage/summary
   * Bounded usage summary (totals by outcome, key, and route template) over
   * a window of at most 366 days. Same fail-closed authorization as the
   * usage list.
   */
  app.get("/v1/sellers/:sellerId/api-keys/usage/summary", async (request) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    requireUsageAccess(request, params.sellerId);
    const query = parseQuery(request, z.object(usageWindowQuery));
    await sellerService.getSeller(params.sellerId);
    return sellerApiKeyUsageService.summarizeUsage(params.sellerId, {
      ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
      ...(query.from === undefined ? {} : { from: new Date(query.from) }),
      ...(query.to === undefined ? {} : { to: new Date(query.to) })
    });
  });

  /**
   * DELETE /v1/sellers/:sellerId/api-keys/:keyId
   * Immediately revoke a key. Revocation is terminal.
   */
  app.delete("/v1/sellers/:sellerId/api-keys/:keyId", async (request) => {
    const params = parseParams(
      request,
      z.object({ sellerId: z.string().min(1), keyId: z.string().min(1) })
    );
    await sellerService.getSeller(params.sellerId);
    return sellerApiKeyService.revokeKey(params.sellerId, params.keyId);
  });
}

/**
 * Usage audit reads fail closed. The auth hook already enforces the seller
 * boundary and scope when a key is presented; this check additionally
 * rejects unauthenticated reads and keeps the boundary enforced even if the
 * routes are registered without the hook.
 */
function requireUsageAccess(request: FastifyRequest, sellerId: string) {
  const principal = request.sellerApiKeyPrincipal as SellerApiKeyPrincipal | undefined;
  if (principal === undefined) {
    throw new LumenError(
      "UNAUTHORIZED",
      "Seller API key authentication is required to inspect API key usage."
    );
  }
  if (principal.sellerId !== sellerId) {
    throw new LumenError("FORBIDDEN", "API key does not belong to this seller.");
  }
  if (!principal.scopes.includes("seller:read")) {
    throw new LumenError("FORBIDDEN", "API key is missing the seller:read scope.", {
      details: { requiredScope: "seller:read" }
    });
  }
}
