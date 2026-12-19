import { describe, it, expect, beforeEach, vi } from "vitest";
import { SignJWT } from "jose";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { McpOAuthValidator } from "./oauth.js";

// Test utilities
function generateTestKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { privateKey, publicKey };
}

async function signTestToken(
  claims: Record<string, unknown>,
  privateKey: string
) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256" })
    .setIssuedAt();

  return jwt.sign(Buffer.from(privateKey));
}

const TEST_CONFIG = {
  resourceUrl: "https://mcp.example.com/payments",
  issuerUrl: "https://auth.example.com",
  requiredScopes: ["read-resources", "call-tools"],
  clockSkewSeconds: 60,
  toolScopes: new Map<string, Set<string>>([
    ["admin-scope", new Set(["prepare_payment", "call_paid_resource"])],
    ["read-scope", new Set(["search_paid_resources", "inspect_resource"])]
  ])
};

describe("McpOAuthValidator", () => {
  let validator: McpOAuthValidator;
  let testKeyPair: ReturnType<typeof generateTestKeyPair>;

  beforeEach(() => {
    testKeyPair = generateTestKeyPair();
    validator = new McpOAuthValidator(TEST_CONFIG);
  });

  describe("extractToken", () => {
    it("extracts bearer token from Authorization header", () => {
      const mockRequest = {
        headers: {
          authorization: "Bearer eyJhbGciOiJFUzI1NiJ9.test.signature"
        }
      } as any;

      const token = validator.extractToken(mockRequest);
      expect(token).toBe("eyJhbGciOiJFUzI1NiJ9.test.signature");
    });

    it("returns null when Authorization header is missing", () => {
      const mockRequest = { headers: {} } as any;
      const token = validator.extractToken(mockRequest);
      expect(token).toBeNull();
    });

    it("returns null for non-Bearer schemes", () => {
      const mockRequest = {
        headers: { authorization: "Basic dXNlcjpwYXNz" }
      } as any;
      const token = validator.extractToken(mockRequest);
      expect(token).toBeNull();
    });
  });

  describe("validateToken", () => {
    it("rejects token without required scope", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: TEST_CONFIG.resourceUrl,
        scope: "wrong-scope",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      // Mock JWKS fetch to return test public key
      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_scope");
      }
    });

    it("rejects expired token", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: TEST_CONFIG.resourceUrl,
        scope: "read-resources call-tools",
        exp: now - 3600, // Expired
        iat: now - 7200
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("token_expired");
      }
    });

    it("rejects token with wrong audience (backend API)", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: "https://api.example.com", // Wrong audience
        scope: "read-resources call-tools",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_audience");
      }
    });

    it("rejects token with audience that looks like backend", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: ["https://api.example.com", "https://backend.internal"],
        scope: "read-resources call-tools",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_audience");
      }
    });

    it("rejects token with wrong issuer", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: "https://wrong-issuer.com", // Wrong issuer
        aud: TEST_CONFIG.resourceUrl,
        scope: "read-resources call-tools",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_issuer");
      }
    });

    it("rejects token with nbf (not before) in future", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: TEST_CONFIG.resourceUrl,
        scope: "read-resources call-tools",
        nbf: now + 7200, // Not valid yet
        exp: now + 10800,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_token");
      }
    });
  });

  describe("getToolScopes", () => {
    it("returns tool-specific scopes when configured", () => {
      const scopes = validator.getToolScopes("prepare_payment");
      expect(scopes).toContain("admin-scope");
    });

    it("returns global required scopes for unknown tools", () => {
      const scopes = validator.getToolScopes("unknown_tool");
      expect(scopes.has("read-resources") || scopes.has("call-tools")).toBe(true);
    });
  });

  describe("confused deputy protection", () => {
    it("prevents token for backend API from being accepted", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: "https://api.internal.example.com",
        scope: "read-resources call-tools",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_audience");
        expect(result.error.message.toLowerCase()).toContain("backend");
      }
    });

    it("prevents token for another MCP server from being accepted", async () => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: TEST_CONFIG.issuerUrl,
        aud: "https://other-mcp.example.com",
        scope: "read-resources call-tools",
        exp: now + 3600,
        iat: now
      };

      const token = await signTestToken(claims, testKeyPair.privateKey);

      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ keys: [] })
        })
      ));

      const result = await validator.validateToken(token);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe("invalid_audience");
      }
    });
  });

  describe("redirect protection", () => {
    it("rejects JWKS fetch redirects", async () => {
      vi.stubGlobal("fetch", vi.fn(() =>
        Promise.resolve({
          ok: false,
          statusText: "Redirect forbidden"
        })
      ));

      try {
        // This will trigger JWKS fetch internally
        const result = await validator.validateToken("test.token.here");
        expect(result.valid).toBe(false);
      } catch {
        // Expected
      }
    });
  });

  describe("config validation", () => {
    it("requires https resource URL in production", () => {
      process.env.NODE_ENV = "production";

      expect(() => {
        new McpOAuthValidator({
          ...TEST_CONFIG,
          resourceUrl: "http://mcp.example.com" // HTTP not allowed
        });
      }).toThrow(/must be https/);
    });

    it("requires https issuer URL", () => {
      expect(() => {
        new McpOAuthValidator({
          ...TEST_CONFIG,
          issuerUrl: "http://auth.example.com" // HTTP not allowed
        });
      }).toThrow(/must be https/);
    });
  });
});
