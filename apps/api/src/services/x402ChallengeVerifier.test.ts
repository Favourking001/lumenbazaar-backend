import { describe, expect, it, vi } from "vitest";
import { X402ChallengeVerifier } from "./x402ChallengeVerifier.js";
import { encodePaymentRequiredV2 } from "@lumenbazaar/stellar-payments";

describe("X402ChallengeVerifier", () => {
  const verifier = new X402ChallengeVerifier();

  describe("Stellar Network", () => {
    it("verifies valid Stellar challenge", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {
            "payment-required": encodePaymentRequiredV2({
              x402Version: 2,
              resource: { url: "https://seller.example/route" },
              accepts: [
                {
                  scheme: "exact",
                  network: "stellar:testnet",
                  asset: "USDC:GDZST3XVCDTUJ76ZAV2HA72KYRTYKYI6YLJVMQ5DNPMJR7BKQW5EBXM:CAQAAE5BBKEWBLZX2Q5QIWZDWLKR3SXI5YLNPVIVJ2YVJKPLGOMF6LTHL",
                  amount: "0.01",
                  payTo: "GDZST3XVCDTUJ76ZAV2HA72KYRTYKYI6YLJVMQ5DNPMJR7BKQW5EBXM"
                }
              ]
            })
          }
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3XVCDTUJ76ZAV2HA72KYRTYKYI6YLJVMQ5DNPMJR7BKQW5EBXM",
        amount: "0.01",
        payTo: "GDZST3XVCDTUJ76ZAV2HA72KYRTYKYI6YLJVMQ5DNPMJR7BKQW5EBXM"
      });

      expect(result.verified).toBe(true);
      if (result.verified) {
        expect(result.network).toBe("stellar:testnet");
        expect(result.assetCode).toBe("USDC");
        expect(result.amount).toBe("0.01");
      }
    });

    it("rejects challenge with wrong network", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {
            "payment-required": encodePaymentRequiredV2({
              x402Version: 2,
              resource: { url: "https://seller.example/route" },
              accepts: [
                {
                  scheme: "exact",
                  network: "stellar:pubnet",
                  asset: "USDC:GDZST3...",
                  amount: "0.01",
                  payTo: "GDZST3..."
                }
              ]
            })
          }
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("does not support");
      }
    });

    it("rejects challenge with wrong asset code", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {
            "payment-required": encodePaymentRequiredV2({
              x402Version: 2,
              resource: { url: "https://seller.example/route" },
              accepts: [
                {
                  scheme: "exact",
                  network: "stellar:testnet",
                  asset: "EURC:GDZST3...",
                  amount: "0.01",
                  payTo: "GDZST3..."
                }
              ]
            })
          }
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("Asset code mismatch");
      }
    });

    it("rejects challenge with mismatched payTo", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {
            "payment-required": encodePaymentRequiredV2({
              x402Version: 2,
              resource: { url: "https://seller.example/route" },
              accepts: [
                {
                  scheme: "exact",
                  network: "stellar:testnet",
                  asset: "USDC:DIFFERENT...",
                  amount: "0.01",
                  payTo: "DIFFERENT..."
                }
              ]
            })
          }
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "ORIGINAL...",
        amount: "0.01",
        payTo: "ORIGINAL..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("mismatch");
      }
    });
  });

  describe("HTTP errors", () => {
    it("rejects non-402 responses", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("OK", { status: 200 });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("Expected HTTP 402");
      }
    });

    it("rejects missing PAYMENT-REQUIRED header", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {}
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("Missing PAYMENT-REQUIRED");
      }
    });

    it("rejects unreachable hosts", async () => {
      const mockFetch = vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://unreachable.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("ECONNREFUSED");
      }
    });

    it("rejects private/internal IPs", async () => {
      const result = await verifier.verifyChallengeForResource({
        baseUrl: "http://127.0.0.1:3000",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("Private or internal");
      }
    });

    it("rejects non-HTTPS URLs", async () => {
      const result = await verifier.verifyChallengeForResource({
        baseUrl: "http://seller.example",
        routeTemplate: "/route",
        network: "stellar:testnet",
        assetCode: "USDC",
        assetIssuer: "GDZST3...",
        amount: "0.01",
        payTo: "GDZST3..."
      });

      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(result.reason).toContain("HTTPS");
      }
    });
  });

  describe("EVM Networks", () => {
    it("accepts valid Base/USDC challenge (deferred verification)", async () => {
      const mockFetch = vi.fn(async () => {
        return new Response("payment required", {
          status: 402,
          headers: {
            "payment-required": "x402-v2 exact eip155:8453"
          }
        });
      });

      global.fetch = mockFetch;

      const result = await verifier.verifyChallengeForResource({
        baseUrl: "https://seller.example",
        routeTemplate: "/route",
        network: "eip155:8453",
        assetCode: "USDC",
        assetIssuer: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        amount: "0.01",
        payTo: "0x1234567890123456789012345678901234567890"
      });

      expect(result.verified).toBe(true);
      if (result.verified) {
        expect(result.network).toBe("eip155:8453");
      }
    });
  });
});
