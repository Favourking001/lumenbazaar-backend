import { jwtVerify, importJWKS, type JWTClaimsSet } from "jose";
import type { IncomingMessage } from "node:http";

export type McpOAuthConfig = {
  resourceUrl: string;
  issuerUrl: string;
  jwksUri?: string;
  requiredScopes: string[];
  clockSkewSeconds: number;
  toolScopes: Map<string, Set<string>>;
};

export type OAuthToken = {
  iss: string;
  aud: string | string[];
  scope: string;
  exp: number;
  nbf?: number;
  iat?: number;
};

export type OAuthValidationError =
  | { code: "missing_token"; message: string }
  | { code: "invalid_token"; message: string }
  | { code: "invalid_issuer"; message: string }
  | { code: "invalid_audience"; message: string }
  | { code: "invalid_scope"; message: string }
  | { code: "token_expired"; message: string }
  | { code: "invalid_signature"; message: string };

export class McpOAuthValidator {
  private jwksCache: { keys: ReturnType<typeof importJWKS>; fetchedAt: number } | null = null;
  private readonly jwksCacheTtl = 3600000; // 1 hour
  private lastJwksRefresh = 0;
  private readonly jwksRefreshMinInterval = 60000; // 1 minute minimum between refreshes

  constructor(private config: McpOAuthConfig) {
    if (!config.resourceUrl.startsWith("https://") && process.env.NODE_ENV === "production") {
      throw new Error("MCP_OAUTH_RESOURCE_URL must be https:// in production");
    }
    if (config.issuerUrl && !config.issuerUrl.startsWith("https://")) {
      throw new Error("MCP_OAUTH_ISSUER_URL must be https://");
    }
  }

  /**
   * Extract bearer token from Authorization header.
   * Rejects tokens in query string per RFC 6750 section 2.3.
   */
  extractToken(request: IncomingMessage): string | null {
    const auth = request.headers.authorization;
    if (!auth) return null;

    if (typeof auth !== "string") return null;

    const match = auth.match(/^Bearer\s+(.+)$/);
    return match ? match[1] : null;
  }

  /**
   * Validate an OAuth token against configured issuer, audience, scopes, and expiry.
   * Rejects tokens intended for other audiences (backend API, other MCP servers, etc.)
   */
  async validateToken(token: string, requiredToolScopes?: Set<string>): Promise<
    | { valid: true; claims: OAuthToken }
    | { valid: false; error: OAuthValidationError }
  > {
    try {
      // Fetch and cache JWKS
      const jwks = await this.getJwks();

      // Verify signature and decode claims
      const result = await jwtVerify(token, jwks, {
        algorithms: ["ES256", "RS256", "PS256"], // Reject "none" and HS* algorithms
        issuer: this.config.issuerUrl
      });

      const claims = result.payload as JWTClaimsSet & OAuthToken;

      // Validate expiry with clock skew
      const now = Math.floor(Date.now() / 1000);
      if (claims.exp !== undefined) {
        if (now > claims.exp + this.config.clockSkewSeconds) {
          return {
            valid: false,
            error: { code: "token_expired", message: "Token has expired" }
          };
        }
      }

      // Validate nbf (not before)
      if (claims.nbf !== undefined && now < claims.nbf - this.config.clockSkewSeconds) {
        return {
          valid: false,
          error: { code: "invalid_token", message: "Token is not yet valid" }
        };
      }

      // Validate audience: must contain exactly the configured resource URL
      const aud = claims.aud;
      const audArray = typeof aud === "string" ? [aud] : aud ?? [];
      if (!audArray.includes(this.config.resourceUrl)) {
        return {
          valid: false,
          error: {
            code: "invalid_audience",
            message: `Token audience does not match resource URL. Expected: ${this.config.resourceUrl}, got: ${audArray.join(", ")}`
          }
        };
      }

      // Validate that audience doesn't contain backend API or other MCP servers
      // (prevent confused deputy and token passthrough attacks)
      if (
        audArray.some((a) =>
          a.match(
            /(api\..*|backend|mcp-server|\/api|\/backend|\d+\.\d+\.\d+\.\d+)/i
          )
        )
      ) {
        return {
          valid: false,
          error: {
            code: "invalid_audience",
            message: "Token audience appears to be for a backend service, not this MCP server"
          }
        };
      }

      // Validate scope
      const tokenScopes = (claims.scope ?? "")
        .split(/\s+/)
        .filter(Boolean);
      const requiredScopes = requiredToolScopes ?? new Set(this.config.requiredScopes);

      for (const required of requiredScopes) {
        if (!tokenScopes.includes(required)) {
          return {
            valid: false,
            error: {
              code: "invalid_scope",
              message: `Missing required scope: ${required}. Token scopes: ${tokenScopes.join(", ")}`
            }
          };
        }
      }

      return { valid: true, claims };
    } catch (error) {
      if (error instanceof Error) {
        if (error.message.includes("invalid signature")) {
          return {
            valid: false,
            error: { code: "invalid_signature", message: "Token signature is invalid" }
          };
        }
        if (error.message.includes("issuer")) {
          return {
            valid: false,
            error: { code: "invalid_issuer", message: `Issuer mismatch: ${error.message}` }
          };
        }
      }
      return {
        valid: false,
        error: { code: "invalid_token", message: "Token validation failed" }
      };
    }
  }

  /**
   * Get scopes required for a specific tool.
   * Returns all configured required scopes if no tool-specific scopes are set.
   */
  getToolScopes(toolName: string): Set<string> {
    // Check tool-specific scopes first
    for (const [scope, tools] of this.config.toolScopes.entries()) {
      if (tools.has(toolName)) {
        return new Set([scope]);
      }
    }
    // Fallback to global required scopes
    return new Set(this.config.requiredScopes);
  }

  private async getJwks() {
    const now = Date.now();

    // Return cached JWKS if still valid
    if (this.jwksCache && now - this.jwksCache.fetchedAt < this.jwksCacheTtl) {
      return this.jwksCache.keys;
    }

    // Rate limit JWKS refreshes to avoid hammering the auth server
    if (now - this.lastJwksRefresh < this.jwksRefreshMinInterval) {
      if (this.jwksCache) {
        return this.jwksCache.keys;
      }
      throw new Error("JWKS not available and refresh rate limited");
    }

    // Fetch JWKS from configured URI or discover from issuer
    const jwksUri = this.config.jwksUri || `${this.config.issuerUrl}/.well-known/openid-configuration`;

    try {
      let keys;
      if (this.config.jwksUri) {
        // Direct JWKS URI
        const response = await fetch(this.config.jwksUri, {
          redirect: "error" // Reject redirects to prevent authorization-server substitution
        });
        if (!response.ok) {
          throw new Error(`JWKS fetch failed: ${response.statusText}`);
        }
        const jwksData = (await response.json()) as { keys: unknown[] };
        keys = await importJWKS(jwksData);
      } else {
        // Discover JWKS URI from OpenID Connect discovery
        const discoveryResponse = await fetch(
          `${this.config.issuerUrl}/.well-known/openid-configuration`,
          { redirect: "error" }
        );
        if (!discoveryResponse.ok) {
          throw new Error(`OpenID discovery failed: ${discoveryResponse.statusText}`);
        }
        const discovery = (await discoveryResponse.json()) as { jwks_uri?: string };
        if (!discovery.jwks_uri) {
          throw new Error("No jwks_uri in OpenID configuration");
        }

        const jwksResponse = await fetch(discovery.jwks_uri, {
          redirect: "error"
        });
        if (!jwksResponse.ok) {
          throw new Error(`JWKS fetch failed: ${jwksResponse.statusText}`);
        }
        const jwksData = (await jwksResponse.json()) as { keys: unknown[] };
        keys = await importJWKS(jwksData);
      }

      this.jwksCache = { keys, fetchedAt: now };
      this.lastJwksRefresh = now;
      return keys;
    } catch (error) {
      this.lastJwksRefresh = now;
      throw error;
    }
  }
}

/**
 * Publish RFC 9728 protected-resource metadata endpoint.
 */
export function buildProtectedResourceMetadata(
  config: McpOAuthConfig
): Record<string, unknown> {
  return {
    resource_server: {
      resource: config.resourceUrl,
      scopes_supported: config.requiredScopes,
      bearer_methods_supported: ["header"]
    },
    authorization_servers: [
      {
        issuer: config.issuerUrl,
        authorization_endpoint: `${config.issuerUrl}/authorize`,
        token_endpoint: `${config.issuerUrl}/token`,
        ...(config.jwksUri ? { jwks_uri: config.jwksUri } : {})
      }
    ]
  };
}
