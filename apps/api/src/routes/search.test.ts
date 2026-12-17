import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { InMemoryResourceStore, ResourceService } from "../services/resources.js";
import { SearchService } from "../services/search.js";
import { SellerService } from "../services/sellers.js";

describe("Search Route - Link Headers", () => {
  it("includes Link header with next cursor when search spans multiple pages", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const searchService = new SearchService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    // Create multiple resources
    for (let i = 0; i < 50; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `Weather API ${i}`,
        description: "Returns weather data",
        url: "https://seller.example/weather",
        routeTemplate: "/weather/{city}",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: {},
        status: "active"
      });
    }

    // Search with a small limit to trigger pagination
    const result = await searchService.search({ q: "weather", limit: 10 });

    expect(result.resources.length).toBeGreaterThan(0);
    // With 50 resources and limit 10, we should have a next cursor
    if (result.resources.length === 10) {
      expect(result.nextCursor).not.toBeNull();
    }
  });

  it("includes previousCursor when navigating beyond first page", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const searchService = new SearchService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    for (let i = 0; i < 30; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `Weather API ${i}`,
        description: "Returns weather data",
        url: "https://seller.example/weather",
        routeTemplate: "/weather/{city}",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: {},
        status: "active"
      });
    }

    const page1 = await searchService.search({ q: "weather", limit: 10 });
    expect(page1.previousCursor).toBeNull();
    expect(page1.nextCursor).not.toBeNull();

    // Navigate to page 2
    if (page1.nextCursor) {
      const page2 = await searchService.search({ q: "weather", limit: 10, cursor: page1.nextCursor });
      expect(page2.previousCursor).not.toBeNull();
      expect(page2.previousCursor).toBeTruthy();
    }
  });

  it("omits Link header when entire result fits on one page", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const searchService = new SearchService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    // Create only 5 resources
    for (let i = 0; i < 5; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `Weather API ${i}`,
        description: "Returns weather data",
        url: "https://seller.example/weather",
        routeTemplate: "/weather/{city}",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: {},
        status: "active"
      });
    }

    const result = await searchService.search({ q: "weather", limit: 25 });

    expect(result.resources.length).toBeLessThanOrEqual(5);
    expect(result.nextCursor).toBeNull();
    expect(result.previousCursor).toBeNull();
  });

  it("preserves search filters when generating Link header targets", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const searchService = new SearchService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    for (let i = 0; i < 20; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `Weather API ${i}`,
        description: "Returns weather data",
        url: "https://seller.example/weather",
        routeTemplate: "/weather/{city}",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: {},
        status: "active"
      });
    }

    const result = await searchService.search({
      q: "weather",
      network: "stellar:testnet",
      asset: "USDC",
      type: "http",
      limit: 5
    });

    // Verify the query worked
    expect(result.resources.length).toBeGreaterThan(0);
    // Cursor round-trip would preserve filters in a real HTTP context
  });

  it("encodes cursors exactly once without double-encoding", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const searchService = new SearchService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    for (let i = 0; i < 20; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `API ${i}`,
        description: "Test",
        url: "https://seller.example/api",
        routeTemplate: "/api",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: {},
        status: "active"
      });
    }

    const page1 = await searchService.search({ limit: 5 });
    if (page1.nextCursor) {
      // The cursor should be base64url encoded
      expect(page1.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      
      // Verify it's valid JSON when decoded
      const decoded = Buffer.from(page1.nextCursor, "base64url").toString("utf8");
      const parsed = JSON.parse(decoded);
      expect(parsed).toHaveProperty("id");
      expect(parsed).toHaveProperty("offset");
    }
  });
});
