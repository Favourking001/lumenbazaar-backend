import { describe, expect, it } from "vitest";
import Fastify from "fastify";

import { type SellerApiKeyScope } from "@lumenbazaar/shared";
import { SellerApiKeyService, InMemorySellerApiKeyStore } from "../services/sellerApiKeys.js";
import { registerErrorHandling } from "./errors.js";
import { registerSellerApiKeyAuth } from "./sellerApiKeyAuth.js";
import { registerRateLimitHook } from "./rateLimit.js";
import {
  type RateLimitRequest,
  type RateLimitResult,
  type RateLimitService
} from "../services/rateLimit.js";

function jsonBodyParser(app: Fastify.FastifyInstance) {
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(new Error("invalid JSON body"));
    }
  });
}

function buildAuthApp(
  sellerApiKeyService: SellerApiKeyService,
  options: { resolveResourceSeller?: (resourceId: string) => Promise<string | undefined> } = {}
) {
  const app = Fastify({ logger: false });
  jsonBodyParser(app);
  registerErrorHandling(app);
  registerSellerApiKeyAuth(app, {
    sellerApiKeyService,
    resolveResourceSeller: options.resolveResourceSeller ?? (async () => undefined)
  });
  app.post("/v1/resources", async (request) => ({
    accepted: true,
    sellerId: request.sellerApiKeyPrincipal?.sellerId,
    scopes: request.sellerApiKeyPrincipal?.scopes
  }));
  app.patch("/v1/resources/:id", async () => ({ accepted: true }));
  app.get("/v1/resources/:id/versions", async () => ({ accepted: true }));
  app.post("/v1/resources/:id/restore", async () => ({ accepted: true }));
  app.get("/v1/sellers/:sellerId", async () => ({ accepted: true }));
  app.get("/v1/sellers/:sellerId/resources", async () => ({ accepted: true }));
  app.post("/v1/sellers/:sellerId/api-keys", async () => ({ accepted: true }));
  app.post("/v1/sellers/:sellerId/api-keys/:keyId/rotate", async () => ({ accepted: true }));
  app.delete("/v1/sellers/:sellerId/api-keys/:keyId", async () => ({ accepted: true }));
  app.get("/v1/sellers/:sellerId/webhooks", async () => ({ accepted: true }));
  app.post("/v1/sellers/:sellerId/webhooks", async () => ({ accepted: true }));
  app.delete("/v1/sellers/:sellerId/webhooks/:endpointId", async () => ({ accepted: true }));
  app.post("/v1/sellers/:sellerId/stream-access", async () => ({ accepted: true }));
  app.get("/v1/payment-sessions/:sessionId", async () => ({ accepted: true }));
  app.post("/v1/payment-sessions", async () => ({ accepted: true }));
  app.post("/v1/payment-sessions/:sessionId/settle", async () => ({ accepted: true }));
  app.get("/v1/receipts/:receiptId", async () => ({ accepted: true }));
  app.get("/unauthenticated", async () => ({ accepted: true }));
  return app;
}

async function issueKey(
  service: SellerApiKeyService,
  sellerId: string,
  scopes: SellerApiKeyScope[]
) {
  return service.createKey(sellerId, { name: "test key", scopes });
}

describe("seller API key authentication", () => {
  it("lets requests without a seller API key pass through unauthenticated", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const app = buildAuthApp(service);
    const response = await app.inject({ method: "GET", url: "/unauthenticated" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ accepted: true });
    await app.close();
  });

  it("rejects malformed seller keys before reaching the route handler", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { key } = await issueKey(service, "seller_one", ["resources:write"]);
    const tampered = key.replace(/_[^_]+$/u, "_tampered-secret");
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "GET",
      url: "/unauthenticated",
      headers: { "x-api-key": tampered }
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED", message: "API key is invalid." }
    });
    await app.close();
  });

  it("rejects revoked seller keys", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { apiKey, key: plaintext } = await issueKey(service, "seller_one", ["resources:write"]);
    await service.revokeKey("seller_one", apiKey.id);
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "POST",
      url: "/v1/resources",
      headers: { "x-api-key": plaintext },
      payload: { sellerId: "seller_one" }
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED", message: "API key was revoked." }
    });
    await app.close();
  });

  it("enforces scope on resource-writing routes", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { key: plaintext } = await issueKey(service, "seller_one", ["seller:read"]);
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "POST",
      url: "/v1/resources",
      headers: { "x-api-key": plaintext },
      payload: { sellerId: "seller_one" }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", details: { requiredScope: "resources:write" } }
    });
    await app.close();
  });

  it("binds resource creation to the key's owning seller", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { key: plaintext } = await issueKey(service, "seller_one", ["resources:write"]);
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "POST",
      url: "/v1/resources",
      headers: { "x-api-key": plaintext },
      payload: { sellerId: "seller_two" }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "API key cannot create resources for another seller."
      }
    });
    await app.close();
  });

  it("binds resource updates to the resource-owning seller", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { key: plaintext } = await issueKey(service, "seller_one", ["resources:write"]);
    const app = buildAuthApp(service, {
      resolveResourceSeller: async () => "seller_two"
    });
    const response = await app.inject({
      method: "PATCH",
      url: "/v1/resources/resource_one",
      headers: { "x-api-key": plaintext }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", message: "API key does not own this resource." }
    });
    await app.close();
  });

  it("allows a key with the required scope and matching seller", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { key: plaintext } = await issueKey(service, "seller_one", ["resources:write"]);
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "POST",
      url: "/v1/resources",
      headers: { "x-api-key": plaintext },
      payload: { sellerId: "seller_one" }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ accepted: true, sellerId: "seller_one" });
    await app.close();
  });

  it("uses the authenticated key ID as the rate-limit identity", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const { apiKey, key: plaintext } = await issueKey(service, "seller_one", ["seller:read"]);
    const capturedKeys: string[] = [];
    const app = buildAuthApp(service);
    const rateLimitService = {
      consume: async (request: RateLimitRequest): Promise<RateLimitResult> => {
        capturedKeys.push(request.key);
        return {
          key: request.key,
          scope: request.scope,
          limit: 100,
          remaining: 99,
          resetAt: new Date(),
          allowed: true
        };
      }
    } as unknown as RateLimitService;
    registerRateLimitHook(app, { rateLimitService });
    const response = await app.inject({
      method: "GET",
      url: "/v1/sellers/seller_one",
      headers: { "x-api-key": plaintext }
    });
    expect(response.statusCode).toBe(200);
    expect(capturedKeys).toEqual([`key:${apiKey.id}`]);
    await app.close();
  });

  it("blocks writes for a suspended seller's key with SELLER_SUSPENDED", async () => {
    const store = new InMemorySellerApiKeyStore();
    const issuer = new SellerApiKeyService(store);
    const { key: plaintext } = await issueKey(issuer, "seller_one", ["resources:write"]);
    const service = new SellerApiKeyService(store, undefined, undefined, async () => ({
      status: "suspended",
      suspendedAt: "2026-11-19T08:00:00.000Z",
      suspensionReason: "operator review"
    }));
    const app = buildAuthApp(service);
    const response = await app.inject({
      method: "POST",
      url: "/v1/resources",
      headers: { "x-api-key": plaintext },
      payload: { sellerId: "seller_one" }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "SELLER_SUSPENDED" }
    });
    await app.close();
  });

  it("enforces every scope boundary at seller-facing routes", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const app = buildAuthApp(service, { resolveResourceSeller: async () => "seller_one" });

    const boundaries: Array<{
      scopes: SellerApiKeyScope[];
      method: "GET" | "POST" | "DELETE";
      url: string;
      requiredScope: SellerApiKeyScope;
    }> = [
      {
        scopes: ["seller:read"],
        method: "GET",
        url: "/v1/resources/resource_one/versions",
        requiredScope: "resources:read"
      },
      {
        scopes: ["resources:read"],
        method: "POST",
        url: "/v1/resources/resource_one/restore",
        requiredScope: "resources:write"
      },
      {
        scopes: ["seller:read"],
        method: "GET",
        url: "/v1/sellers/seller_one/resources",
        requiredScope: "resources:read"
      },
      {
        scopes: ["resources:read"],
        method: "GET",
        url: "/v1/sellers/seller_one",
        requiredScope: "seller:read"
      },
      {
        scopes: ["seller:read"],
        method: "DELETE",
        url: "/v1/sellers/seller_one/api-keys/apikey_one",
        requiredScope: "seller:write"
      },
      {
        // Legacy seller scopes no longer cover webhook management.
        scopes: ["seller:read", "seller:write"],
        method: "GET",
        url: "/v1/sellers/seller_one/webhooks",
        requiredScope: "webhooks:manage"
      },
      {
        scopes: ["seller:write"],
        method: "POST",
        url: "/v1/sellers/seller_one/webhooks",
        requiredScope: "webhooks:manage"
      },
      {
        scopes: ["seller:write"],
        method: "DELETE",
        url: "/v1/sellers/seller_one/webhooks/endpoint_one",
        requiredScope: "webhooks:manage"
      },
      {
        scopes: ["seller:read"],
        method: "GET",
        url: "/v1/payment-sessions/session_one",
        requiredScope: "payments:read"
      },
      {
        scopes: ["seller:read"],
        method: "GET",
        url: "/v1/receipts/receipt_one",
        requiredScope: "payments:read"
      },
      {
        scopes: ["seller:write"],
        method: "POST",
        url: "/v1/sellers/seller_one/stream-access",
        requiredScope: "payments:read"
      },
      {
        // No scope grants payment writes, even payments:read.
        scopes: ["payments:read"],
        method: "POST",
        url: "/v1/payment-sessions/session_one/settle",
        requiredScope: "payments:read"
      },
      {
        scopes: ["payments:read"],
        method: "POST",
        url: "/v1/payment-sessions",
        requiredScope: "payments:read"
      }
    ];

    for (const boundary of boundaries) {
      const { key } = await issueKey(service, "seller_one", boundary.scopes);
      const denied = await app.inject({
        method: boundary.method,
        url: boundary.url,
        headers: { "x-api-key": key },
        payload: {}
      });
      expect(denied.statusCode, `${boundary.method} ${boundary.url}`).toBe(403);
      expect(denied.json()).toMatchObject({
        ok: false,
        error: {
          code: "FORBIDDEN",
          details: { requiredScope: boundary.requiredScope, grantedScopes: boundary.scopes }
        }
      });
    }
    await app.close();
  });

  it("allows keys holding the dedicated payment-read and webhook scopes", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const app = buildAuthApp(service);
    const { key } = await issueKey(service, "seller_one", ["payments:read", "webhooks:manage"]);

    for (const [method, url] of [
      ["GET", "/v1/payment-sessions/session_one"],
      ["GET", "/v1/receipts/receipt_one"],
      ["POST", "/v1/sellers/seller_one/stream-access"],
      ["GET", "/v1/sellers/seller_one/webhooks"],
      ["POST", "/v1/sellers/seller_one/webhooks"],
      ["DELETE", "/v1/sellers/seller_one/webhooks/endpoint_one"]
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: { "x-api-key": key },
        payload: {}
      });
      expect(response.statusCode, `${method} ${url}`).toBe(200);
    }
    await app.close();
  });

  it("rejects privilege-escalating scope grants on issue and rotate", async () => {
    const service = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const app = buildAuthApp(service);
    const { key, apiKey } = await issueKey(service, "seller_one", ["seller:write"]);

    const escalatingCreate = await app.inject({
      method: "POST",
      url: "/v1/sellers/seller_one/api-keys",
      headers: { "x-api-key": key },
      payload: { name: "escalated", scopes: ["seller:write", "webhooks:manage"] }
    });
    expect(escalatingCreate.statusCode).toBe(403);
    expect(escalatingCreate.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", details: { grantedScopes: ["seller:write"] } }
    });

    const unknownScope = await app.inject({
      method: "POST",
      url: "/v1/sellers/seller_one/api-keys",
      headers: { "x-api-key": key },
      payload: { name: "escalated", scopes: ["admin:*"] }
    });
    expect(unknownScope.statusCode).toBe(403);

    const escalatingRotate = await app.inject({
      method: "POST",
      url: `/v1/sellers/seller_one/api-keys/${apiKey.id}/rotate`,
      headers: { "x-api-key": key },
      payload: { scopes: ["payments:read"] }
    });
    expect(escalatingRotate.statusCode).toBe(403);

    const subsetCreate = await app.inject({
      method: "POST",
      url: "/v1/sellers/seller_one/api-keys",
      headers: { "x-api-key": key },
      payload: { name: "subset", scopes: ["seller:write"] }
    });
    expect(subsetCreate.statusCode).toBe(200);
    await app.close();
  });

  it("lets a suspended seller's key read and revoke keys (recovery)", async () => {
    const store = new InMemorySellerApiKeyStore();
    const issuer = new SellerApiKeyService(store);
    const { key: plaintext, apiKey } = await issueKey(issuer, "seller_one", [
      "seller:read",
      "seller:write"
    ]);
    const service = new SellerApiKeyService(store, undefined, undefined, async () => ({
      status: "suspended",
      suspendedAt: "2026-11-19T08:00:00.000Z",
      suspensionReason: "operator review"
    }));
    const app = buildAuthApp(service);

    const read = await app.inject({
      method: "GET",
      url: "/v1/sellers/seller_one",
      headers: { "x-api-key": plaintext }
    });
    expect(read.statusCode).toBe(200);

    const revoke = await app.inject({
      method: "DELETE",
      url: `/v1/sellers/seller_one/api-keys/${apiKey.id}`,
      headers: { "x-api-key": plaintext }
    });
    expect(revoke.statusCode).toBe(200);
    await app.close();
  });
});
