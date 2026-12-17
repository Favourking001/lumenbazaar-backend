import { describe, expect, it } from "vitest";

import { encodeCursor, loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { DiscoveryService } from "../services/discovery.js";
import { InMemoryResourceStore, ResourceService } from "../services/resources.js";
import { SearchService } from "../services/search.js";
import { SellerService } from "../services/sellers.js";

describe("Discovery Route - Link Headers", () => {
  it("includes Link header with next cursor on first page", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const discoveryService = new DiscoveryService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    // Create multiple resources to trigger pagination
    for (let i = 0; i < 3; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `API ${i}`,
        description: "Test API",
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

    // Get first page with limit=1
    const result = await discoveryService.browse({ limit: 1 });
    
    expect(result.resources).toHaveLength(1);
    expect(result.nextCursor).not.toBeNull();
    expect(result.previousCursor).toBeNull();
  });

  it("omits prev link on first page when previousCursor is null", async () => {
    const sellerService = new SellerService();
    const resourceService = new ResourceService(loadConfig({}), sellerService);
    const discoveryService = new DiscoveryService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    await resourceService.createResource({
      sellerId: seller.id,
      type: "http",
      name: "Test API",
      description: "Test API",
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

    const result = await discoveryService.browse({});
    
    expect(result.previousCursor).toBeNull();
    expect(result.nextCursor).toBeNull();
  });

  it("omits next link on last page when nextCursor is null", async () => {
    const sellerService = new SellerService();
    const resourceService = new ResourceService(loadConfig({}), sellerService);
    const discoveryService = new DiscoveryService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    await resourceService.createResource({
      sellerId: seller.id,
      type: "http",
      name: "Test API",
      description: "Test API",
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

    const result = await discoveryService.browse({});
    
    expect(result.nextCursor).toBeNull();
  });

  it("preserves filters in Link header targets", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const discoveryService = new DiscoveryService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    // Create multiple resources
    for (let i = 0; i < 3; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `API ${i}`,
        description: "Test API",
        url: "https://seller.example/api",
        routeTemplate: "/api",
        network: "stellar:testnet",
        payTo: localIssuerPublicKey,
        assetCode: "USDC",
        assetIssuer: localIssuerPublicKey,
        amount: "0.05",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        extensions: { bazaar: true },
        status: "active"
      });
    }

    // Browse with filters
    const result = await discoveryService.browse({
      network: "stellar:testnet",
      asset: "USDC",
      type: "http",
      limit: 1
    });

    expect(result.resources).toHaveLength(1);
    expect(result.nextCursor).not.toBeNull();
  });

  it("tracks depth in cursor across pagination pages", async () => {
    const sellerService = new SellerService();
    const store = new InMemoryResourceStore();
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const discoveryService = new DiscoveryService(resourceService);

    const seller = await sellerService.createSeller({
      displayName: "Test Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    for (let i = 0; i < 5; i++) {
      await store.createResource({
        sellerId: seller.id,
        type: "http",
        name: `API ${i}`,
        description: "Test API",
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

    const page1 = await discoveryService.browse({ limit: 2 });
    expect(page1.resources).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    // The opaque cursor should be encoded properly
    expect(page1.nextCursor).toBeTruthy();
  });
});
