import { describe, expect, it } from "vitest";

import {
  generateLinkHeader,
  updateCursorInUrl,
  type LinkHeaderOptions
} from "./linkHeaders.js";

describe("Link Header Generation", () => {
  describe("generateLinkHeader", () => {
    it("generates next and prev links when both cursors are present", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/v1/discovery/resources?network=stellar:testnet",
        nextCursor: "next_cursor_123",
        previousCursor: "prev_cursor_456"
      };

      const result = generateLinkHeader(options);
      expect(result).toMatch(/rel="next"/);
      expect(result).toMatch(/rel="prev"/);
      expect(result).toContain("next_cursor_123");
      expect(result).toContain("prev_cursor_456");
    });

    it("generates only next link when on first page", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/v1/discovery/resources?network=stellar:testnet",
        nextCursor: "next_cursor_123",
        previousCursor: null
      };

      const result = generateLinkHeader(options);
      expect(result).toMatch(/rel="next"/);
      expect(result).not.toMatch(/rel="prev"/);
      expect(result).toContain("next_cursor_123");
    });

    it("generates only prev link when on last page", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/v1/discovery/resources?network=stellar:testnet",
        nextCursor: null,
        previousCursor: "prev_cursor_456"
      };

      const result = generateLinkHeader(options);
      expect(result).not.toMatch(/rel="next"/);
      expect(result).toMatch(/rel="prev"/);
      expect(result).toContain("prev_cursor_456");
    });

    it("returns null when both cursors are null (single page result)", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/v1/discovery/resources",
        nextCursor: null,
        previousCursor: null
      };

      const result = generateLinkHeader(options);
      expect(result).toBeNull();
    });

    it("preserves query parameters in link targets", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/v1/discovery/resources?network=stellar:testnet&asset=USDC&limit=10",
        nextCursor: "next_xyz",
        previousCursor: null
      };

      const result = generateLinkHeader(options);
      expect(result).toContain("network=stellar:testnet");
      expect(result).toContain("asset=USDC");
      expect(result).toContain("limit=10");
      expect(result).toContain("cursor=next_xyz");
    });

    it("produces RFC 5988 compliant link header format", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/resources",
        nextCursor: "abc123",
        previousCursor: "xyz789"
      };

      const result = generateLinkHeader(options);
      // RFC 5988 format: <URI>; rel="relation"
      expect(result).toMatch(/<http[s]?:\/\/[^>]+>; rel="(next|prev)"/);
      // Multiple links separated by comma
      expect(result).toContain(", ");
    });

    it("URL-encodes cursor values", () => {
      const options: LinkHeaderOptions = {
        requestUrl: "http://api.example/resources",
        nextCursor: "cursor with spaces",
        previousCursor: null
      };

      const result = generateLinkHeader(options);
      expect(result).toContain("cursor=cursor%20with%20spaces");
    });
  });

  describe("updateCursorInUrl", () => {
    it("adds cursor parameter to URL without query string", () => {
      const url = "http://api.example/resources";
      const result = updateCursorInUrl(url, "cursor123");
      expect(result).toContain("cursor=cursor123");
      expect(result).toStartWith("http://api.example/resources");
    });

    it("adds cursor parameter to URL with existing query string", () => {
      const url = "http://api.example/resources?network=stellar:testnet";
      const result = updateCursorInUrl(url, "cursor123");
      expect(result).toContain("network=stellar:testnet");
      expect(result).toContain("cursor=cursor123");
    });

    it("replaces existing cursor parameter", () => {
      const url = "http://api.example/resources?cursor=old&network=stellar:testnet";
      const result = updateCursorInUrl(url, "new_cursor");
      expect(result).toContain("network=stellar:testnet");
      expect(result).toContain("cursor=new_cursor");
      expect(result).not.toContain("cursor=old");
    });

    it("preserves parameter order when updating cursor", () => {
      const url = "http://api.example/resources?network=stellar:testnet&cursor=old&asset=USDC";
      const result = updateCursorInUrl(url, "new");
      const urlObj = new URL(result);
      const params = Array.from(urlObj.searchParams.keys());
      // The relative order of other params is preserved
      const networkIndex = params.indexOf("network");
      const assetIndex = params.indexOf("asset");
      expect(networkIndex).toBeLessThan(assetIndex);
    });

    it("URL-encodes the cursor value", () => {
      const url = "http://api.example/resources";
      const cursorWithSpecialChars = "abc+def/ghi==";
      const result = updateCursorInUrl(url, cursorWithSpecialChars);
      // The cursor should be URL-encoded in the result
      expect(result).toContain("cursor=");
      expect(decodeURIComponent(result.split("cursor=")[1]!.split("&")[0]!)).toBe(
        cursorWithSpecialChars
      );
    });

    it("handles cursors with base64url characters", () => {
      const url = "http://api.example/resources";
      const base64UrlCursor = "eyJpZCI6InJlc291cmNlXzEiLCJkZXB0aCI6MX0"; // base64url encoding
      const result = updateCursorInUrl(url, base64UrlCursor);
      expect(result).toContain(`cursor=${base64UrlCursor}`);
    });

    it("handles malformed URLs gracefully", () => {
      const url = "not a valid url";
      const result = updateCursorInUrl(url, "cursor123");
      // Should append cursor parameter even if URL parsing fails
      expect(result).toContain("cursor=cursor123");
    });

    it("round-trips cursor values without double-encoding", () => {
      const originalUrl = "http://api.example/resources?limit=25";
      const cursor1 = "dGVzdF9jdXJzb3I_"; // base64url encoded
      
      const urlWithCursor1 = updateCursorInUrl(originalUrl, cursor1);
      const extractedCursor1 = new URL(urlWithCursor1).searchParams.get("cursor");
      expect(extractedCursor1).toBe(cursor1);
      
      // Update with a different cursor and verify no double-encoding
      const cursor2 = "YW5vdGhlcl9jdXJzb3I_";
      const urlWithCursor2 = updateCursorInUrl(urlWithCursor1, cursor2);
      const extractedCursor2 = new URL(urlWithCursor2).searchParams.get("cursor");
      expect(extractedCursor2).toBe(cursor2);
    });
  });

  describe("Link header round-trip semantics", () => {
    it("preserves filter parameters when navigating pages", () => {
      const baseUrl = "http://api.example/v1/discovery/resources?network=stellar:testnet&asset=USDC&type=http&sellerId=seller123&limit=25";
      const nextCursor = "next_page_cursor";
      const prevCursor = "prev_page_cursor";

      const linkHeader = generateLinkHeader({
        requestUrl: baseUrl,
        nextCursor,
        previousCursor: prevCursor
      });

      expect(linkHeader).toBeDefined();
      const links = linkHeader!.split(", ");
      
      // Extract URLs from link header
      const nextUrl = links[0]!.match(/<([^>]+)>/)?.[1];
      const prevUrl = links[1]!.match(/<([^>]+)>/)?.[1];
      
      expect(nextUrl).toContain("network=stellar:testnet");
      expect(nextUrl).toContain("asset=USDC");
      expect(nextUrl).toContain("type=http");
      expect(nextUrl).toContain("sellerId=seller123");
      expect(nextUrl).toContain("limit=25");
      expect(nextUrl).toContain("cursor=next_page_cursor");

      expect(prevUrl).toContain("network=stellar:testnet");
      expect(prevUrl).toContain("asset=USDC");
      expect(prevUrl).toContain("cursor=prev_page_cursor");
    });

    it("opaque cursors remain unchanged through link header generation", () => {
      const opaqueNextCursor = "eyJpZCI6InJlc291cmNlXzEyMyIsImNyZWF0ZWRBdCI6IjIwMjQtMDEtMDFUMDA6MDA6MDAuMDAwWiIsImRlcHRoIjoyNX0";
      const opaquePrevCursor = "eyJpZCI6InJlc291cmNlXzEyMyIsImNyZWF0ZWRBdCI6IjIwMjQtMDEtMDFUMDA6MDA6MDAuMDAwWiIsImRlcHRoIjoyNH0";
      
      const linkHeader = generateLinkHeader({
        requestUrl: "http://api.example/resources",
        nextCursor: opaqueNextCursor,
        previousCursor: opaquePrevCursor
      });

      // Verify cursors appear exactly once and unchanged
      expect(linkHeader).toContain(`cursor=${opaqueNextCursor}`);
      expect(linkHeader).toContain(`cursor=${opaquePrevCursor}`);
      // Count occurrences: should be exactly 1 each
      const nextOccurrences = (linkHeader!.match(new RegExp(`cursor=${opaqueNextCursor}`, "g")) || []).length;
      const prevOccurrences = (linkHeader!.match(new RegExp(`cursor=${opaquePrevCursor}`, "g")) || []).length;
      expect(nextOccurrences).toBe(1);
      expect(prevOccurrences).toBe(1);
    });
  });
});
