import { type FastifyReply } from "fastify";

/**
 * RFC 5988 Link header generation for cursor-paginated APIs.
 *
 * Generates standard Link headers with `rel="next"` and `rel="prev"` for
 * cursor-paginated list responses. Relations are omitted when they cannot
 * be safely produced:
 * - `next` is omitted on the last page (when nextCursor is null)
 * - `prev` is omitted on the first page (when previousCursor is null)
 * - `first` and `last` are intentionally not generated per issue #206
 *
 * Link targets preserve request URL structure (scheme, host, path, query
 * params) with only the cursor parameter modified. Active filters are
 * preserved to ensure round-trip query semantics.
 */

export type LinkHeaderOptions = {
  /** The request URL with query parameters (e.g., "http://api.example/v1/discovery/resources?network=stellar:testnet&asset=USDC") */
  requestUrl: string;
  /** Cursor for the next page. Null when on the last page. */
  nextCursor: string | null;
  /** Cursor for the previous page. Null when on the first page. */
  previousCursor: string | null;
};

/**
 * Generate an RFC 5988 Link header value from pagination cursors and the
 * request URL. Returns null when no relations can be produced (both cursors
 * are null).
 *
 * Example output:
 * `<http://api.example/resources?cursor=abc123>; rel="next", <http://api.example/resources?cursor=xyz789>; rel="prev"`
 */
export function generateLinkHeader(options: LinkHeaderOptions): string | null {
  const links: string[] = [];

  if (options.nextCursor !== null) {
    const nextUrl = updateCursorInUrl(options.requestUrl, options.nextCursor);
    links.push(`<${nextUrl}>; rel="next"`);
  }

  if (options.previousCursor !== null) {
    const prevUrl = updateCursorInUrl(options.requestUrl, options.previousCursor);
    links.push(`<${prevUrl}>; rel="prev"`);
  }

  return links.length > 0 ? links.join(", ") : null;
}

/**
 * Set the Link header on a Fastify reply, or delete it if no link relations
 * can be produced (both cursors are null).
 */
export function setLinkHeader(
  reply: FastifyReply,
  options: LinkHeaderOptions
): void {
  const linkHeader = generateLinkHeader(options);
  if (linkHeader) {
    reply.header("link", linkHeader);
  } else {
    // Delete any previously set Link header
    reply.removeHeader("link");
  }
}

/**
 * Update or add the cursor parameter in a URL, preserving all other query
 * parameters and their order.
 *
 * If cursor is already present, its value is replaced. If cursor is not
 * present, it is added at the end of the query string.
 *
 * Example:
 * Input: "http://api.example/resources?network=stellar:testnet&limit=25", cursor: "abc123"
 * Output: "http://api.example/resources?network=stellar:testnet&limit=25&cursor=abc123"
 *
 * Or if cursor already exists:
 * Input: "http://api.example/resources?cursor=old&network=stellar:testnet", cursor: "new"
 * Output: "http://api.example/resources?cursor=new&network=stellar:testnet"
 */
export function updateCursorInUrl(urlString: string, newCursor: string): string {
  try {
    const url = new URL(urlString);
    url.searchParams.set("cursor", newCursor);
    return url.toString();
  } catch {
    // Fallback: if URL parsing fails, append cursor parameter manually
    const separator = urlString.includes("?") ? "&" : "?";
    return `${urlString}${separator}cursor=${encodeURIComponent(newCursor)}`;
  }
}

/**
 * Extract the full request URL from a Fastify request, including query
 * parameters.
 *
 * Returns the URL in the format: scheme://host/path?query
 */
export function getFullRequestUrl(request: { url: string; headers: Record<string, any> }): string {
  const protocol = request.headers["x-forwarded-proto"] || "http";
  const host = request.headers["x-forwarded-host"] || request.headers.host || "localhost";
  const url = `${protocol}://${host}${request.url}`;
  return url;
}
