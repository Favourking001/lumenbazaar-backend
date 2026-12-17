import { describe, expect, it } from "vitest";

import { encodeCursor, loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { generateLinkHeader, updateCursorInUrl } from "./linkHeaders.js";
import { InMemoryResourceStore, ResourceService } from "../services/resources.js";
import { DiscoveryService } from "../services/discovery.js";
import { SearchService } from "../services/search.js";
import { SellerService } from "../services/sellers.js";

describe("Link Headers Integration", () => {
  describe("Discovery browse with Link headers", () => {
    it("generates valid Link header for discovery browse pagination", async () => {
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
      for (let i = 0; i < 10; i++) {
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

      const page1 = await discoveryService.browse({ limit: 3 });
      const baseUrl = "http://api.example/v1/discovery/resources?network=stellar:testnet&limit=3";

      const linkHeader = generateLinkHeader({
        requestUrl: baseUrl,
        nextCursor: page1.nextCursor,
        previousCursor: page1.previousCursor
      });

      if (page1.nextCursor) {
        expect(linkHeader).toContain('rel="next"');
        expect(linkHeader).toContain(page1.nextCursor);
      }

      if (page1.previousCursor === null) {
        expect(linkHeader).not.toContain('rel="prev"');
      }
    });

    it("preserves query filters in Link header targets", async () => {
      const filters = {
        network: "stellar:testnet",
        asset: "USDC",
        type: "http",
        sellerId: "seller123",
        limit: 10
      };

      const baseUrl =
        "http://api.example/v1/discovery/resources?network=stellar:testnet&asset=USDC&type=http&sellerId=seller123&limit=10";
      const nextCursor = "eyJpZCI6InJlc291cmNlXzEyMyIsImRlcHRoIjoxMH0";

      const linkHeader = generateLinkHeader({
        requestUrl: baseUrl,
        nextCursor,
        previousCursor: null
      });

      expect(linkHeader).toContain("network=stellar:testnet");
      expect(linkHeader).toContain("asset=USDC");
      expect(linkHeader).toContain("type=http");
      expect(linkHeader).toContain("sellerId=seller123");
      expect(linkHeader).toContain("limit=10");
      expect(linkHeader).toContain(`cursor=${nextCursor}`);
    });
  });

  describe("Search with Link headers", () => {
    it("generates previousCursor when navigating beyond first page", async () => {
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
          description: "Returns weather",
          url: "https://seller.example/weather",
          routeTemplate: "/weather",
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

      const page1 = await searchService.search({ q: "weather", limit: 5 });
      expect(page1.previousCursor).toBeNull();
      expect(page1.nextCursor).not.toBeNull();

      if (page1.nextCursor) {
        const page2 = await searchService.search({ q: "weather", limit: 5, cursor: page1.nextCursor });
        expect(page2.previousCursor).not.toBeNull();
        expect(page2.previousCursor).toBeTruthy();

        // Verify previousCursor decodes correctly
        const decoded = Buffer.from(page2.previousCursor, "base64url").toString("utf8");
        const parsed = JSON.parse(decoded);
        expect(parsed).toHaveProperty("id");
        expect(parsed).toHaveProperty("offset");
        expect(parsed.offset).toBe(0);
      }
    });

    it("produces RFC 5988 compliant headers for search pagination", async () => {
      const sellerService = new SellerService();
      const store = new InMemoryResourceStore();
      const resourceService = new ResourceService(loadConfig({}), sellerService, store);
      const searchService = new SearchService(resourceService);

      const seller = await sellerService.createSeller({
        displayName: "Test Seller",
        walletAddress: localIssuerPublicKey,
        domain: "seller.example"
      });

      for (let i = 0; i < 15; i++) {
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

      const result = await searchService.search({ limit: 5 });
      const baseUrl = "http://api.example/v1/discovery/search?limit=5";

      const linkHeader = generateLinkHeader({
        requestUrl: baseUrl,
        nextCursor: result.nextCursor,
        previousCursor: result.previousCursor
      });

      if (linkHeader) {
        // RFC 5988: format is <URI>; rel="relation"
        expect(linkHeader).toMatch(/<http[s]?:\/\/[^>]+>; rel="(next|prev)"/);
        // Multiple links separated by comma and space
        if (linkHeader.includes(",")) {
          const links = linkHeader.split(", ");
          expect(links.length).toBeGreaterThan(1);
          links.forEach((link) => {
            expect(link).toMatch(/<http[s]?:\/\/[^>]+>; rel="/);
          });
        }
      }
    });
  });

  describe("Cursor opacity and round-trip semantics", () => {
    it("preserves opaque cursors through URL updates", async () => {
      const opaqueNextCursor =
        "eyJpZCI6InJlc291cmNlXzEyMyIsImNyZWF0ZWRBdCI6IjIwMjQtMDEtMDFUMDA6MDA6MDAuMDAwWiIsImRlcHRoIjoyNX0";
      const baseUrl = "http://api.example/resources?limit=25&network=stellar:testnet";

      const updatedUrl = updateCursorInUrl(baseUrl, opaqueNextCursor);
      const extractedCursor = new URL(updatedUrl).searchParams.get("cursor");

      expect(extractedCursor).toBe(opaqueNextCursor);
      expect(updatedUrl).toContain("limit=25");
      expect(updatedUrl).toContain("network=stellar:testnet");
    });

    it("handles cursor replacement without corruption", async () => {
      const url1 = "http://api.example/resources?cursor=old_cursor&limit=10";
      const newCursor = "new_cursor_value";

      const url2 = updateCursorInUrl(url1, newCursor);
      const extractedCursor = new URL(url2).searchParams.get("cursor");

      expect(extractedCursor).toBe(newCursor);
      expect(url2).not.toContain("old_cursor");
      expect(url2).toContain("limit=10");

      // Update again with another cursor
      const anotherCursor = "another_cursor";
      const url3 = updateCursorInUrl(url2, anotherCursor);
      const finalCursor = new URL(url3).searchParams.get("cursor");

      expect(finalCursor).toBe(anotherCursor);
      expect(url3).not.toContain("new_cursor_value");
      expect(url3).toContain("limit=10");
    });

    it("produces deterministic headers for same input", () => {
      const options = {
        requestUrl: "http://api.example/resources?limit=10",
        nextCursor: "cursor123",
        previousCursor: "cursor456"
      };

      const header1 = generateLinkHeader(options);
      const header2 = generateLinkHeader(options);

      expect(header1).toBe(header2);
    });
  });

  describe("Edge cases", () => {
    it("handles URLs with complex query strings", () => {
      const complexUrl =
        "http://api.example/resources?network=stellar:testnet&asset=USDC&sellerId=seller%3Atest&limit=25&type=http&minPrice=0.01&maxPrice=1.00";
      const cursor = "test_cursor";

      const updated = updateCursorInUrl(complexUrl, cursor);
      const url = new URL(updated);

      expect(url.searchParams.get("cursor")).toBe(cursor);
      expect(url.searchParams.get("network")).toBe("stellar:testnet");
      expect(url.searchParams.get("asset")).toBe("USDC");
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("sellerId")).toBe("seller:test"); // URL-decoded
    });

    it("returns null Link header when both cursors are null", () => {
      const linkHeader = generateLinkHeader({
        requestUrl: "http://api.example/resources",
        nextCursor: null,
        previousCursor: null
      });

      expect(linkHeader).toBeNull();
    });

    it("handles single page results deterministically", () => {
      const options = {
        requestUrl: "http://api.example/resources",
        nextCursor: null,
        previousCursor: null
      };

      const linkHeader = generateLinkHeader(options);
      expect(linkHeader).toBeNull();
    });
  });
});
