import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { CatalogValidationService } from "./catalogValidation.js";
import { SellerService } from "./sellers.js";

function metadata(sellerId: string) {
  return {
    sellerId,
    resource: {
      type: "http",
      name: "Paid Weather API",
      description: "Returns current weather for a city.",
      url: "https://seller.example/weather/Lagos",
      routeTemplate: "/weather/{city}",
      network: "stellar:testnet",
      payTo: localIssuerPublicKey,
      assetCode: "USDC",
      assetIssuer: localIssuerPublicKey,
      amount: "0.05",
      inputSchema: {
        type: "object",
        properties: {
          city: {
            type: "string"
          }
        }
      },
      outputSchema: {
        type: "object"
      },
      extensions: {
        bazaar: true
      }
    }
  };
}

describe("CatalogValidationService", () => {
  it("validates catalog metadata without mutating resources", async () => {
    const sellerService = new SellerService();
    const seller = await sellerService.createSeller({
      displayName: "Weather Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });
    const challenge = await sellerService.verifyDomain(seller.id, {});
    await sellerService.verifyDomain(seller.id, { evidence: challenge.challenge });
    const service = new CatalogValidationService(loadConfig({}), sellerService);

    await expect(service.validate(metadata(seller.id))).resolves.toEqual({
      ok: true,
      warnings: [],
      errors: []
    });
  });

  it("rejects unverified sellers and abusive schema complexity", async () => {
    const sellerService = new SellerService();
    const seller = await sellerService.createSeller({
      displayName: "Weather Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });
    const service = new CatalogValidationService(loadConfig({}), sellerService);
    let nested: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < 14; index += 1) {
      nested = { nested };
    }
    const result = await service.validate({
      ...metadata(seller.id),
      resource: { ...metadata(seller.id).resource, inputSchema: nested }
    });

    expect(result.ok).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(["SELLER_DOMAIN_UNVERIFIED", "CATALOG_VALIDATION_FAILED"])
    );
  });

  it("returns stable reasons for unsafe metadata", async () => {
    const sellerService = new SellerService();
    const seller = await sellerService.createSeller({
      displayName: "Weather Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });
    const service = new CatalogValidationService(loadConfig({}), sellerService);

    const result = await service.validate({
      ...metadata(seller.id),
      resource: {
        ...metadata(seller.id).resource,
        url: "https://attacker.example/weather/Lagos",
        routeTemplate: "/../secret",
        extensions: {
          trusted: true
        }
      }
    });

    expect(result.ok).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining([
        "CATALOG_VALIDATION_FAILED",
        "SELLER_DOMAIN_UNVERIFIED",
        "ROUTE_TEMPLATE_INVALID"
      ])
    );
  });

  it("reuses compiled schemas across validations and never caches invalid ones", async () => {
    const sellerService = new SellerService();
    const seller = await sellerService.createSeller({
      displayName: "Weather Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });
    const challenge = await sellerService.verifyDomain(seller.id, {});
    await sellerService.verifyDomain(seller.id, { evidence: challenge.challenge });
    const config = loadConfig({});
    const service = new CatalogValidationService(config, sellerService);
    // The shared fixture's placeholder issuer is not the configured testnet
    // asset issuer; use the configured one so payment validation passes.
    const supported = () => {
      const input = metadata(seller.id);
      input.resource.assetIssuer = config.networks["stellar:testnet"].assets[0]?.issuer as string;
      return input;
    };

    await service.validate(supported());
    await service.validate(supported());
    // Input and output schemas compiled once, then hit on the second pass.
    expect(service.schemaCacheMetrics()).toMatchObject({ misses: 2, hits: 2, entries: 2 });

    const invalid = await service.validate({
      ...supported(),
      resource: {
        ...supported().resource,
        inputSchema: { type: "banana" }
      }
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.map((error) => error.code)).toContain("CATALOG_VALIDATION_FAILED");
    expect(service.schemaCacheMetrics().entries).toBe(2);
    expect(service.schemaCacheMetrics().rejections.invalid).toBe(1);

    // A revised schema compiles fresh instead of reusing the stale artifact.
    const revised = await service.validate({
      ...supported(),
      resource: {
        ...supported().resource,
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" }, units: { type: "string" } }
        }
      }
    });
    expect(revised.ok).toBe(true);
    expect(service.schemaCacheMetrics()).toMatchObject({ misses: 3, entries: 3 });
  });
});
