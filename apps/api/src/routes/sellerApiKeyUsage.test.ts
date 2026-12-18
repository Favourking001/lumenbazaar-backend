import { describe, expect, it } from "vitest";
import Fastify from "fastify";

import { localIssuerPublicKey, type SellerApiKeyScope } from "@lumenbazaar/shared";

import { registerErrorHandling } from "../http/errors.js";
import { registerSellerApiKeyAuth } from "../http/sellerApiKeyAuth.js";
import { buildOpenApiSpec } from "../openapi.js";
import { InMemorySellerApiKeyStore, SellerApiKeyService } from "../services/sellerApiKeys.js";
import {
  InMemorySellerApiKeyUsageStore,
  SellerApiKeyUsageService
} from "../services/sellerApiKeyUsage.js";
import { SellerService } from "../services/sellers.js";
import { registerSellerRoutes } from "./sellers.js";

async function buildUsageApp() {
  const sellerService = new SellerService();
  const sellerApiKeyService = new SellerApiKeyService(new InMemorySellerApiKeyStore());
  const sellerApiKeyUsageService = new SellerApiKeyUsageService(
    new InMemorySellerApiKeyUsageStore(),
    { fingerprintSecret: "test-fingerprint-secret" }
  );
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  registerSellerApiKeyAuth(app, { sellerApiKeyService, sellerApiKeyUsageService });
  registerSellerRoutes(app, { sellerService, sellerApiKeyService, sellerApiKeyUsageService });
  return { app, sellerService, sellerApiKeyService, sellerApiKeyUsageService };
}

async function createSellerWithKey(
  context: Awaited<ReturnType<typeof buildUsageApp>>,
  domain: string,
  scopes: SellerApiKeyScope[]
) {
  const seller = await context.sellerService
    .createSeller({
      displayName: "Usage Seller",
      walletAddress: localIssuerPublicKey,
      domain
    })
    .catch(async () => {
      // Wallet addresses are unique; vary the domain-only seller by reusing a
      // second synthetic wallet derived from the local issuer key shape.
      return context.sellerService.createSeller({
        displayName: "Usage Seller Two",
        walletAddress: `${localIssuerPublicKey.slice(0, -1)}B`,
        domain
      });
    });
  const issued = await context.sellerApiKeyService.createKey(seller.id, {
    name: "usage test key",
    scopes
  });
  return { seller, ...issued };
}

describe("seller API key usage audit endpoints", () => {
  it("records authenticated key use and lists it for the owning seller", async () => {
    const context = await buildUsageApp();
    const { seller, apiKey, key } = await createSellerWithKey(context, "usage.example", [
      "seller:read"
    ]);

    const read = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}`,
      headers: { "x-api-key": key, "user-agent": "usage-integration-agent/1.0" },
      remoteAddress: "203.0.113.25"
    });
    expect(read.statusCode).toBe(200);

    const list = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}/api-keys/usage`,
      headers: { "x-api-key": key }
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      usage: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    // The seller read and this usage list itself are both recorded; the list
    // response is written before its own record lands, so at least the read
    // must be present and attributable to the key identifier.
    expect(body.usage.length).toBeGreaterThanOrEqual(1);
    expect(body.usage[0]).toMatchObject({
      sellerId: seller.id,
      keyId: apiKey.id,
      method: "GET",
      routeTemplate: "/v1/sellers/:sellerId",
      outcome: "success",
      statusCode: 200
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain("203.0.113.25");
    expect(serialized).not.toContain("usage-integration-agent");
    await context.app.close();
  });

  it("summarizes usage for the owning seller", async () => {
    const context = await buildUsageApp();
    const { seller, apiKey, key } = await createSellerWithKey(context, "summary.example", [
      "seller:read"
    ]);
    await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}`,
      headers: { "x-api-key": key }
    });

    const summary = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}/api-keys/usage/summary?keyId=${apiKey.id}`,
      headers: { "x-api-key": key }
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      sellerId: seller.id,
      total: 1,
      byKey: [{ keyId: apiKey.id, count: 1 }]
    });
    await context.app.close();
  });

  it("fails closed without authentication", async () => {
    const context = await buildUsageApp();
    const { seller } = await createSellerWithKey(context, "closed.example", ["seller:read"]);

    for (const suffix of ["usage", "usage/summary"]) {
      const response = await context.app.inject({
        method: "GET",
        url: `/v1/sellers/${seller.id}/api-keys/${suffix}`
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
    }
    await context.app.close();
  });

  it("enforces the seller boundary and seller:read scope", async () => {
    const context = await buildUsageApp();
    const owner = await createSellerWithKey(context, "owner.example", ["seller:read"]);
    const other = await createSellerWithKey(context, "other.example", ["seller:read"]);

    const crossSeller = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${owner.seller.id}/api-keys/usage`,
      headers: { "x-api-key": other.key }
    });
    expect(crossSeller.statusCode).toBe(403);
    expect(crossSeller.json()).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    const wrongScopeKey = await context.sellerApiKeyService.createKey(owner.seller.id, {
      name: "resources only",
      scopes: ["resources:read"]
    });
    const wrongScope = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${owner.seller.id}/api-keys/usage/summary`,
      headers: { "x-api-key": wrongScopeKey.key }
    });
    expect(wrongScope.statusCode).toBe(403);
    expect(wrongScope.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", details: { requiredScope: "seller:read" } }
    });

    // The denied cross-seller attempt is recorded against the caller's key,
    // visible in the caller's own audit trail as a denied outcome.
    const callerUsage = await context.sellerApiKeyUsageService.listUsage(other.seller.id, {
      outcome: "denied"
    });
    expect(callerUsage.usage).toHaveLength(1);
    expect(callerUsage.usage[0]).toMatchObject({
      keyId: other.apiKey.id,
      routeTemplate: "/v1/sellers/:sellerId/api-keys/usage",
      outcome: "denied",
      statusCode: 403
    });
    await context.app.close();
  });

  it("rejects invalid usage query parameters", async () => {
    const context = await buildUsageApp();
    const { seller, key } = await createSellerWithKey(context, "query.example", ["seller:read"]);

    const tooLarge = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}/api-keys/usage?limit=101`,
      headers: { "x-api-key": key }
    });
    expect(tooLarge.statusCode).toBe(400);

    const badOutcome = await context.app.inject({
      method: "GET",
      url: `/v1/sellers/${seller.id}/api-keys/usage?outcome=unknown`,
      headers: { "x-api-key": key }
    });
    expect(badOutcome.statusCode).toBe(400);
    await context.app.close();
  });

  it("documents both endpoints in the OpenAPI spec", () => {
    const spec = buildOpenApiSpec() as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    expect(spec.paths["/v1/sellers/{sellerId}/api-keys/usage"]?.get?.operationId).toBe(
      "listSellerApiKeyUsage"
    );
    expect(spec.paths["/v1/sellers/{sellerId}/api-keys/usage/summary"]?.get?.operationId).toBe(
      "summarizeSellerApiKeyUsage"
    );
    const serialized = JSON.stringify(spec.paths["/v1/sellers/{sellerId}/api-keys/usage"]);
    expect(serialized).toContain("sourceFingerprint");
    expect(serialized).not.toContain("keyHash");
  });
});
