import { describe, expect, it } from "vitest";

import {
  isSellerApiKeyScope,
  isSellerApiKeyScopeSubset,
  normalizeSellerApiKeyScopes,
  SELLER_API_KEY_LEGACY_DEFAULT_SCOPES,
  SELLER_API_KEY_SCOPES
} from "./sellerApiKeys.js";

describe("seller API key scope vocabulary", () => {
  it("covers read, catalog-write, payment-read, and webhook-management", () => {
    expect(SELLER_API_KEY_SCOPES).toEqual([
      "resources:read",
      "resources:write",
      "seller:read",
      "seller:write",
      "payments:read",
      "webhooks:manage"
    ]);
    expect(isSellerApiKeyScope("payments:read")).toBe(true);
    expect(isSellerApiKeyScope("webhooks:manage")).toBe(true);
    expect(isSellerApiKeyScope("admin:*")).toBe(false);
    expect(isSellerApiKeyScope("payments:write")).toBe(false);
  });

  it("normalizes stored scopes, dropping unknown values and duplicates", () => {
    expect(
      normalizeSellerApiKeyScopes([
        "webhooks:manage",
        "admin:*",
        "resources:read",
        "resources:read"
      ])
    ).toEqual(["resources:read", "webhooks:manage"]);
  });

  it("migrates empty or unrecognized legacy scope lists to read-only defaults", () => {
    expect(normalizeSellerApiKeyScopes([])).toEqual([...SELLER_API_KEY_LEGACY_DEFAULT_SCOPES]);
    expect(normalizeSellerApiKeyScopes(undefined)).toEqual([
      ...SELLER_API_KEY_LEGACY_DEFAULT_SCOPES
    ]);
    expect(normalizeSellerApiKeyScopes(["admin:*"])).toEqual([
      ...SELLER_API_KEY_LEGACY_DEFAULT_SCOPES
    ]);
    expect(SELLER_API_KEY_LEGACY_DEFAULT_SCOPES).toEqual(["resources:read", "seller:read"]);
  });

  it("detects privilege-escalating scope combinations", () => {
    expect(isSellerApiKeyScopeSubset(["resources:read"], ["resources:read", "seller:read"])).toBe(
      true
    );
    expect(isSellerApiKeyScopeSubset(["webhooks:manage"], ["seller:write"])).toBe(false);
    expect(isSellerApiKeyScopeSubset([], ["seller:read"])).toBe(true);
  });
});
