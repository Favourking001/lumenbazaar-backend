import { describe, expect, it } from "vitest";

import { redactSensitiveText } from "@lumenbazaar/shared";

import {
  classifyUsageOutcome,
  InMemorySellerApiKeyUsageStore,
  sanitizeRouteTemplate,
  SellerApiKeyUsageService
} from "./sellerApiKeyUsage.js";

const baseTime = new Date("2026-12-17T00:00:00.000Z");

function buildService(options: { retentionDays?: number } = {}) {
  return new SellerApiKeyUsageService(new InMemorySellerApiKeyUsageStore(), {
    fingerprintSecret: "test-fingerprint-secret",
    now: () => baseTime,
    ...options
  });
}

async function record(
  service: SellerApiKeyUsageService,
  overrides: Partial<Parameters<SellerApiKeyUsageService["recordUsage"]>[0]> = {}
) {
  return service.recordUsage({
    sellerId: "seller_one",
    keyId: "apikey_one",
    method: "GET",
    routeTemplate: "/v1/sellers/:sellerId/api-keys",
    statusCode: 200,
    sourceAddress: "203.0.113.10",
    userAgent: "usage-test-agent/1.0",
    occurredAt: baseTime,
    ...overrides
  });
}

describe("SellerApiKeyUsageService", () => {
  it("records key identifier, route template, outcome, and fingerprint without raw source data", async () => {
    const service = buildService();
    const created = await record(service);

    expect(created).toMatchObject({
      sellerId: "seller_one",
      keyId: "apikey_one",
      method: "GET",
      routeTemplate: "/v1/sellers/:sellerId/api-keys",
      outcome: "success",
      statusCode: 200,
      createdAt: baseTime.toISOString()
    });
    expect(created.sourceFingerprint).toMatch(/^[0-9a-f]{32}$/u);
    const serialized = JSON.stringify(created);
    expect(serialized).not.toContain("203.0.113.10");
    expect(serialized).not.toContain("usage-test-agent");
    expect(serialized).not.toContain("lbk_");
  });

  it("fingerprints are stable for one source and differ across sources", async () => {
    const service = buildService();
    const first = await record(service);
    const again = await record(service);
    const otherAddress = await record(service, { sourceAddress: "203.0.113.11" });
    const otherAgent = await record(service, { userAgent: "other-agent/2.0" });

    expect(again.sourceFingerprint).toBe(first.sourceFingerprint);
    expect(otherAddress.sourceFingerprint).not.toBe(first.sourceFingerprint);
    expect(otherAgent.sourceFingerprint).not.toBe(first.sourceFingerprint);
  });

  it("classifies outcome classes from status codes", () => {
    expect(classifyUsageOutcome(200)).toBe("success");
    expect(classifyUsageOutcome(304)).toBe("success");
    expect(classifyUsageOutcome(401)).toBe("denied");
    expect(classifyUsageOutcome(403)).toBe("denied");
    expect(classifyUsageOutcome(429)).toBe("rate_limited");
    expect(classifyUsageOutcome(404)).toBe("client_error");
    expect(classifyUsageOutcome(500)).toBe("server_error");
  });

  it("collapses concrete URLs and credential-bearing templates to unmatched", () => {
    expect(sanitizeRouteTemplate("/v1/resources/:id")).toBe("/v1/resources/:id");
    expect(sanitizeRouteTemplate("/v1/resources/abc?token=secret")).toBe("unmatched");
    expect(sanitizeRouteTemplate(undefined)).toBe("unmatched");
    expect(sanitizeRouteTemplate("https://example.test/v1/resources")).toBe("unmatched");
    expect(sanitizeRouteTemplate("/v1/lbk_abcdef_secret")).not.toContain("lbk_");
  });

  it("enforces the seller boundary on list and summary queries", async () => {
    const service = buildService();
    await record(service);
    await record(service, { sellerId: "seller_two", keyId: "apikey_two" });

    const list = await service.listUsage("seller_one");
    expect(list.usage).toHaveLength(1);
    expect(list.usage[0]?.sellerId).toBe("seller_one");

    // Filtering by another seller's key identifier must not leak its records.
    const filtered = await service.listUsage("seller_one", { keyId: "apikey_two" });
    expect(filtered.usage).toHaveLength(0);

    const summary = await service.summarizeUsage("seller_one");
    expect(summary.total).toBe(1);
    expect(summary.byKey).toEqual([
      { keyId: "apikey_one", count: 1, lastSeenAt: baseTime.toISOString() }
    ]);
  });

  it("bounds list pages and paginates newest first with cursors", async () => {
    const service = buildService();
    for (let index = 0; index < 5; index += 1) {
      await record(service, {
        occurredAt: new Date(baseTime.getTime() + index * 1000),
        statusCode: index === 4 ? 403 : 200
      });
    }

    const firstPage = await service.listUsage("seller_one", { limit: 2 });
    expect(firstPage.usage.map((entry) => entry.createdAt)).toEqual([
      new Date(baseTime.getTime() + 4000).toISOString(),
      new Date(baseTime.getTime() + 3000).toISOString()
    ]);
    expect(firstPage.nextCursor).not.toBeNull();

    const secondPage = await service.listUsage("seller_one", {
      limit: 2,
      cursor: firstPage.nextCursor ?? undefined
    });
    expect(secondPage.usage).toHaveLength(2);
    expect(secondPage.usage[0]?.createdAt).toBe(new Date(baseTime.getTime() + 2000).toISOString());

    const denied = await service.listUsage("seller_one", { outcome: "denied" });
    expect(denied.usage).toHaveLength(1);
    expect(denied.usage[0]?.statusCode).toBe(403);

    await expect(service.listUsage("seller_one", { limit: 101 })).rejects.toMatchObject({
      code: "PAGE_SIZE_EXCEEDED"
    });
    await expect(service.listUsage("seller_one", { cursor: "not-a-cursor" })).rejects.toMatchObject(
      { code: "VALIDATION_FAILED" }
    );
  });

  it("summarizes by outcome, key, and route within a bounded window", async () => {
    const service = buildService();
    await record(service);
    await record(service, { statusCode: 403, method: "POST", routeTemplate: "/v1/resources" });
    await record(service, { keyId: "apikey_two", statusCode: 429 });
    await record(service, {
      occurredAt: new Date(baseTime.getTime() - 60 * 24 * 60 * 60 * 1000)
    });

    const summary = await service.summarizeUsage("seller_one", {
      from: new Date(baseTime.getTime() - 24 * 60 * 60 * 1000),
      to: baseTime
    });
    expect(summary.total).toBe(3);
    expect(summary.byOutcome).toContainEqual({ outcome: "success", count: 1 });
    expect(summary.byOutcome).toContainEqual({ outcome: "denied", count: 1 });
    expect(summary.byOutcome).toContainEqual({ outcome: "rate_limited", count: 1 });
    expect(summary.byOutcome).toContainEqual({ outcome: "server_error", count: 0 });
    expect(summary.byKey[0]).toMatchObject({ keyId: "apikey_one", count: 2 });
    expect(summary.byRoute).toContainEqual({
      method: "POST",
      routeTemplate: "/v1/resources",
      count: 1,
      lastSeenAt: baseTime.toISOString()
    });

    await expect(
      service.summarizeUsage("seller_one", {
        from: new Date(baseTime.getTime() - 400 * 24 * 60 * 60 * 1000),
        to: baseTime
      })
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("retention cleanup deletes only records past the configured window", async () => {
    const service = buildService({ retentionDays: 30 });
    await record(service, {
      occurredAt: new Date(baseTime.getTime() - 31 * 24 * 60 * 60 * 1000)
    });
    await record(service, {
      occurredAt: new Date(baseTime.getTime() - 29 * 24 * 60 * 60 * 1000)
    });
    await record(service, {
      sellerId: "seller_two",
      occurredAt: new Date(baseTime.getTime() - 90 * 24 * 60 * 60 * 1000)
    });

    const result = await service.cleanupExpired(baseTime);
    expect(result).toMatchObject({ deleted: 2, retentionDays: 30 });

    const remaining = await service.listUsage("seller_one");
    expect(remaining.usage).toHaveLength(1);

    // Idempotent: a second run deletes nothing.
    await expect(service.cleanupExpired(baseTime)).resolves.toMatchObject({ deleted: 0 });
  });

  it("rejects out-of-range retention configuration", () => {
    expect(() => buildService({ retentionDays: 0 })).toThrow("retention");
    expect(() => buildService({ retentionDays: 3651 })).toThrow("retention");
  });

  it("redacts seller API key material from text", () => {
    const redacted = redactSensitiveText("presented lbk_0123456789ab_synthetic-secret-value here");
    expect(redacted).not.toContain("lbk_");
    expect(redacted).not.toContain("synthetic-secret-value");
  });
});
