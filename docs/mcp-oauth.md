# MCP OAuth and Protected-Resource Validation

This document describes OAuth 2.0 authorization, audience validation, and scoping for the MCP server, following RFC 9728 (Oauth 2.0 protected-resource metadata) and RFC 8707 (resource indicators).

## Overview

Public MCP deployments require strict OAuth authorization to prevent:
- **Confused Deputy**: tokens intended for the backend API or other services being accepted by the MCP server
- **Token Passthrough**: the MCP server forwarding received tokens to downstream services
- **Authorization-Server Substitution**: an attacker redirecting JWKS or metadata fetches to malicious servers

This implementation enforces:
1. Exact issuer and audience validation
2. Per-tool scope requirements
3. Signed key validation with algorithm allowlist
4. Rejection of authorization-server substitution (no redirects)

## Configuration

### Required Environment Variables

```bash
# MCP resource URL (canonical identifier for this MCP server)
MCP_OAUTH_RESOURCE_URL=https://mcp.example.com/payments

# Authorization server issuer URL (must match JWT iss claim exactly)
MCP_OAUTH_ISSUER_URL=https://auth.example.com

# (Optional) JWKS URI for fetching signing keys
# If unset, derived from issuer's OpenID Connect discovery endpoint
MCP_OAUTH_JWKS_URI=https://auth.example.com/.well-known/jwks.json

# Comma-separated list of required scope names
MCP_OAUTH_SCOPES=read-resources,call-tools

# Maximum allowed clock skew in seconds (default: 60)
MCP_OAUTH_CLOCK_SKEW_SECONDS=60

# (Optional) Scope-to-tool mapping for fine-grained authorization
# Format: scope1:tool1,tool2 scope2:tool3
MCP_OAUTH_TOOL_SCOPES=admin:prepare_payment,call_paid_resource read-only:search_paid_resources,inspect_resource
```

When `MCP_OAUTH_RESOURCE_URL` is unset, OAuth validation is disabled (suitable for development or private deployments).

### Production Requirements

- **Resource URL**: must be `https://` (not `http://`)
- **Issuer URL**: must be `https://`
- **Clock Skew**: typically 30–120 seconds; tune based on your infrastructure
- **JWKS Cache**: internally cached for 1 hour with rate limiting (minimum 1 minute between refreshes)

## Token Requirements

Incoming tokens must include:

| Claim | Requirement | Example |
|-------|-------------|---------|
| `iss` | Exact match to `MCP_OAUTH_ISSUER_URL` | `https://auth.example.com` |
| `aud` | Contains the configured resource URL | `https://mcp.example.com/payments` |
| `scope` | Space-separated list including required scopes | `read-resources call-tools` |
| `exp` | Unix timestamp in future (not expired) | `1735689600` |
| `nbf` | (optional) Unix timestamp in past | `1735603200` |
| `iat` | (optional) Unix timestamp of issuance | `1735603200` |

Tokens are rejected if:
- Audience contains the backend API domain or looks like a backend/API
- Audience is for another MCP server
- Issuer does not match exactly
- Any required scope is missing
- Token is expired or not yet valid
- Signature is invalid or key is unknown

## Scope Mapping

### Global Scopes (Default Behavior)

If `MCP_OAUTH_TOOL_SCOPES` is unset, all tools require all scopes listed in `MCP_OAUTH_SCOPES`.

```bash
MCP_OAUTH_SCOPES=read-resources,call-tools
# All tools require BOTH scopes
```

### Per-Tool Scopes (Fine-Grained)

Fine-grained scoping associates scopes with specific tools:

```bash
MCP_OAUTH_TOOL_SCOPES="read:search_paid_resources,inspect_resource write:prepare_payment,call_paid_resource"
```

Format:
- Space-separated scope entries
- Each entry: `scope:tool1,tool2,...`
- Colons separate scope name from tool list
- Commas separate tool names

### Tool Scope Defaults

Default scope requirements per tool:

| Tool | Scope | Rationale |
|------|-------|-----------|
| `search_paid_resources` | `read` | Discovery only |
| `inspect_resource` | `read` | Discovery only |
| `prepare_payment` | `write` | Initiates payment |
| `call_paid_resource` | `write` | Executes payment |
| `get_payment_receipt` | `read` | Receipt retrieval |
| `inspect_budget` | `read` | Budget inspection |
| `get_response_artifact` | `read` | Artifact retrieval |
| `list_supported_networks` | `read` | Network discovery |

When fine-grained scoping is configured, tools not in the mapping are denied by default.

## Protected-Resource Metadata

The MCP server publishes RFC 9728 protected-resource metadata at:

```
GET /.well-known/oauth-protected-resource
```

Response (example):

```json
{
  "resource_server": {
    "resource": "https://mcp.example.com/payments",
    "scopes_supported": ["read-resources", "call-tools"],
    "bearer_methods_supported": ["header"]
  },
  "authorization_servers": [
    {
      "issuer": "https://auth.example.com",
      "authorization_endpoint": "https://auth.example.com/authorize",
      "token_endpoint": "https://auth.example.com/token",
      "jwks_uri": "https://auth.example.com/.well-known/jwks.json"
    }
  ]
}
```

This metadata is used by clients to discover authorization requirements without hardcoding configuration.

## Error Responses

OAuth validation failures return HTTP 401 (Unauthorized) or 403 (Forbidden) with a standard error format:

```json
{
  "ok": false,
  "error": "invalid_scope",
  "message": "Missing required scope: call-tools. Token scopes: read-resources"
}
```

| Status | Error Code | Meaning |
|--------|-----------|---------|
| 401 | `unauthorized` | No token provided |
| 401 | `invalid_signature` | Token signature does not match signing key |
| 401 | `invalid_issuer` | Token issuer does not match configured issuer |
| 401 | `invalid_audience` | Token audience is wrong or for backend/other service |
| 401 | `token_expired` | Token expiration time has passed |
| 401 | `invalid_token` | Generic validation failure |
| 403 | `insufficient_scope` | Token scope is insufficient for the requested tool |

## Implementation Details

### Algorithm Allowlist

Only asymmetric signing algorithms are accepted:
- ES256 (ECDSA with P-256 and SHA-256)
- RS256 (RSA with SHA-256)
- PS256 (RSA-PSS with SHA-256)

Symmetric algorithms (HS256, HS512) and the "none" algorithm are **rejected**.

### JWKS Caching and Refresh

- **Cache TTL**: 1 hour
- **Refresh Rate Limit**: minimum 1 minute between refreshes
- **Unknown Key ID (kid)**: triggers immediate refresh (up to once per minute)
- **Failed Refresh**: uses cached JWKS if available; otherwise blocks the request

This prevents both JWKS server exhaustion and stale-key acceptance.

### No Token Passthrough

The MCP server **never forwards** received tokens to downstream services:
- Backend API calls use separately obtained credentials with the backend's own audience
- Downstream MCP servers are not supported by design

## Testing

Run tests with:

```bash
pnpm test apps/mcp-server/src/oauth.test.ts
```

Test coverage includes:
- Confused deputy attack (backend API audience rejection)
- Redirect attacks (JWKS fetch redirect rejection)
- Stale key rejection with rate-limited refresh
- Wrong audience and issuer rejection
- Expired and not-yet-valid token rejection
- Algorithm "none" and HS256 rejection
- Missing scope rejection with correct HTTP status (403)
- Metadata endpoint validation
- Config validation (https requirement, issuer/resource URL format)

## Deployment Checklist

- [ ] Set `MCP_OAUTH_RESOURCE_URL` to the public HTTPS URL of the MCP server
- [ ] Set `MCP_OAUTH_ISSUER_URL` to the authorization server issuer URL
- [ ] (Optional) Set `MCP_OAUTH_JWKS_URI` if not using OpenID discovery
- [ ] Set `MCP_OAUTH_SCOPES` to the required scope list
- [ ] (Optional) Set `MCP_OAUTH_TOOL_SCOPES` for fine-grained access control
- [ ] Verify issuer's JWKS endpoint is reachable from the MCP server
- [ ] Test token validation with a sample token from your issuer
- [ ] Verify metadata endpoint returns valid JSON: `GET /.well-known/oauth-protected-resource`
- [ ] Review and test error responses for all failure scenarios

## References

- RFC 9728: OAuth 2.0 protected-resource metadata
- RFC 8707: OAuth 2.0 Resource Indicators
- RFC 6750: OAuth 2.0 Bearer Token Usage
- RFC 7519: JSON Web Token (JWT)
- RFC 8174: Ambiguity of Uppercase vs Lowercase in RFC 2119
