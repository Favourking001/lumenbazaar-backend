# RFC 5988 Link Headers for Cursor-Paginated APIs

This document describes the implementation of RFC 5988 Link headers for cursor-based pagination in LumenBazaar APIs. See issue #206.

## Overview

Cursor-based pagination endpoints now return RFC 5988 Link headers with `rel="next"` and `rel="prev"` to enable standard pagination navigation. These headers allow clients to discover pagination links without parsing the response body or reconstructing URLs.

## Specification

### Header Format

The Link header follows RFC 5988 format:

```
Link: <URI>; rel="next", <URI>; rel="prev"
```

Example:
```
Link: <https://api.example/v1/discovery/resources?network=stellar:testnet&cursor=abc123>; rel="next", <https://api.example/v1/discovery/resources?network=stellar:testnet&cursor=xyz789>; rel="prev"
```

### Link Relations

#### `rel="next"`

- **Present**: When a next page exists (nextCursor is not null)
- **Absent**: On the last page
- **Target**: URL with cursor parameter pointing to the next page of results

#### `rel="prev"`

- **Present**: When a previous page exists (previousCursor is not null)
- **Absent**: On the first page
- **Target**: URL with cursor parameter pointing to the previous page of results

### No `rel="first"` or `rel="last"`

Per issue #206 scope, `rel="first"` and `rel="last"` relations are intentionally not generated. Clients should restart pagination from the beginning without a cursor to reach the first page.

## Supported Endpoints

The following endpoints include RFC 5988 Link headers:

### Discovery API

- `GET /v1/discovery/resources` - Browse discoverable resources
- `GET /v1/discovery/search` - Search resources by query and filters

### Resources API

- `GET /v1/resources` - List resources

## Query Semantics

All query parameters from the original request are preserved in link targets. This ensures:

- **Filter stability**: Filters (network, asset, type, sellerId, etc.) remain consistent across pages
- **Sort stability**: Sort order is deterministic per cursor depth and creation order
- **Exact round-trip**: Navigating forward and backward through Link header targets produces consistent results

### Example

Request:
```
GET /v1/discovery/resources?network=stellar:testnet&asset=USDC&type=http&limit=25
```

Response Link header (first page):
```
Link: <https://api.example/v1/discovery/resources?network=stellar:testnet&asset=USDC&type=http&limit=25&cursor=abc123>; rel="next"
```

The cursor parameter is added or replaced while preserving all other parameters.

## Cursor Encoding

Cursors are opaque, base64url-encoded JSON objects. They must be URL-encoded when placed in link targets. The implementation ensures:

- **Single encoding**: Cursors are encoded exactly once
- **No double-encoding**: Navigating pages via Link headers does not corrupt cursor values
- **Lossless round-trip**: A cursor extracted from a Link header can be used in the next request without modification

### Cursor Structure

```json
{
  "id": "resource_123",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "depth": 25
}
```

- `id`: Resource ID marking the last item on the current page
- `createdAt`: ISO 8601 timestamp for stable sort
- `depth`: Number of results returned before this cursor (for result-window enforcement)

## Implementation Details

### Services

#### DiscoveryService

```typescript
export type DiscoveryBrowseResult = {
  resources: Resource[];
  nextCursor: string | null;
  previousCursor: string | null;
  partialResults: false;
};
```

#### SearchService

```typescript
export type SearchResult = {
  // ... other fields
  nextCursor: string | null;
  previousCursor: string | null;
};
```

### HTTP Layer

#### linkHeaders.ts

Utility functions for Link header generation:

```typescript
export function generateLinkHeader(options: LinkHeaderOptions): string | null
export function setLinkHeader(reply: FastifyReply, options: LinkHeaderOptions): void
export function updateCursorInUrl(urlString: string, newCursor: string): string
export function getFullRequestUrl(request: { url: string; headers: Record<string, any> }): string
```

#### Route Integration

Discovery routes (`apps/api/src/routes/discovery.ts`):

```typescript
app.get("/v1/discovery/resources", async (request, reply) => {
  const result = await options.discoveryService.browse(request.query);
  setLinkHeader(reply, {
    requestUrl: getFullRequestUrl(request),
    nextCursor: result.nextCursor,
    previousCursor: result.previousCursor
  });
  return sendConditionalGet(request, reply, result);
});
```

### OpenAPI Documentation

The OpenAPI specification documents the Link header:

- `cursorPaginated: true` flag marks list endpoints
- `linkHeader` schema is included in response headers
- Response schema includes `previousCursor` field for all cursor-paginated endpoints

## Client Usage

### Follow the Next Link

```bash
curl -i "https://api.example/v1/discovery/resources?limit=25"
# Response includes: Link: <...?cursor=abc123>; rel="next"

# Follow the next link
curl -i "https://api.example/v1/discovery/resources?limit=25&cursor=abc123"
```

### Parse Link Header

Standard Link header parsing (RFC 5988):

```javascript
function parseLink(headerValue) {
  const links = {};
  if (!headerValue) return links;
  
  const parts = headerValue.split(",");
  parts.forEach((part) => {
    const urlMatch = part.match(/<([^>]+)>/);
    const relMatch = part.match(/rel="([^"]+)"/);
    if (urlMatch && relMatch) {
      links[relMatch[1]] = urlMatch[1];
    }
  });
  return links;
}

const response = await fetch("https://api.example/v1/discovery/resources?limit=25");
const links = parseLink(response.headers.get("link"));
if (links.next) {
  console.log("Next page:", links.next);
}
```

### Pagination Loop

```javascript
async function* paginate(initialUrl) {
  let url = initialUrl;
  
  while (url) {
    const response = await fetch(url);
    const data = await response.json();
    yield data.resources;
    
    const links = parseLink(response.headers.get("link"));
    url = links.next || null;
  }
}

for await (const resources of paginate("https://api.example/v1/discovery/resources")) {
  console.log(resources);
}
```

## Validation

### Test Coverage

- Unit tests: `apps/api/src/http/linkHeaders.test.ts`
  - Link header generation
  - URL cursor updates
  - RFC 5988 format compliance
  - Cursor opacity and round-trip semantics

- Route tests: `apps/api/src/routes/discovery.test.ts`, `apps/api/src/routes/search.test.ts`
  - Discovery browse pagination
  - Search pagination with previousCursor
  - Filter preservation
  - Deterministic results

- Integration tests: `apps/api/src/http/linkHeaders.integration.test.ts`
  - End-to-end pagination scenarios
  - Complex query preservation
  - Cursor encoding and decoding
  - Edge cases

### Verification Checklist

- [x] Link targets round-trip the same query semantics (filters preserved)
- [x] Opaque cursors are encoded exactly once (no double-encoding)
- [x] First, middle, and last pages have deterministic headers
- [x] OpenAPI spec documents the behavior
- [x] Focused unit and integration test coverage

## References

- [RFC 5988 - Web Linking](https://tools.ietf.org/html/rfc5988)
- [Issue #206 - Add canonical Link headers for cursor-paginated APIs](https://github.com/LumenRoute/lumenbazaar-backend/issues/206)
- [RFC 9110 - HTTP Semantics](https://tools.ietf.org/html/rfc9110) (conditional GET support)
