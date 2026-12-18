import { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import {
  type CursorBindingContext,
  type SellerApiKeyPrincipal,
  type SignedCursorCodec
} from "@lumenbazaar/shared";

import { sendConditionalGet } from "../http/conditional.js";
import { createApiCursorCodec, sealRouteCursor, unsealRouteCursor } from "../http/cursors.js";
import { getFullRequestUrl, setLinkHeader } from "../http/linkHeaders.js";
import { parseBody } from "../http/validation.js";
import { type CatalogService } from "../services/cataloging.js";
import { type CatalogValidationService } from "../services/catalogValidation.js";
import { type DiscoveryService } from "../services/discovery.js";
import { type SearchService } from "../services/search.js";

export type DiscoveryRouteOptions = {
  catalogValidationService: CatalogValidationService;
  catalogService: CatalogService;
  discoveryService: DiscoveryService;
  searchService: SearchService;
  cursorCodec?: SignedCursorCodec;
};

export function registerDiscoveryRoutes(app: FastifyInstance, options: DiscoveryRouteOptions) {
  const cursorCodec = options.cursorCodec ?? createApiCursorCodec();

  app.get("/v1/discovery/resources", async (request, reply) => {
    const rawQuery = asQueryRecord(request.query);
    const binding = discoveryBrowseBinding(rawQuery);
    const innerCursor = unsealRouteCursor(cursorCodec, rawQuery.cursor, binding);
    const serviceInput =
      innerCursor === undefined ? rawQuery : { ...rawQuery, cursor: innerCursor };
    const result = await options.discoveryService.browse(serviceInput);
    const response = {
      ...result,
      nextCursor: sealRouteCursor(cursorCodec, result.nextCursor, binding),
      previousCursor: sealRouteCursor(cursorCodec, result.previousCursor, binding)
    };
    // Set RFC 5988 Link header for cursor-based pagination
    setLinkHeader(reply, {
      requestUrl: getFullRequestUrl(request),
      nextCursor: response.nextCursor,
      previousCursor: response.previousCursor
    });
    return sendConditionalGet(request, reply, response);
  });

  app.get("/v1/discovery/search", async (request, reply) => {
    const rawQuery = asQueryRecord(request.query);
    const binding = discoverySearchBinding(rawQuery);
    const innerCursor = unsealRouteCursor(cursorCodec, rawQuery.cursor, binding);
    const serviceInput =
      innerCursor === undefined ? rawQuery : { ...rawQuery, cursor: innerCursor };
    const result = await options.searchService.search(serviceInput);
    const response = {
      ...result,
      nextCursor: sealRouteCursor(cursorCodec, result.nextCursor, binding),
      previousCursor: sealRouteCursor(cursorCodec, result.previousCursor, binding)
    };
    // Set RFC 5988 Link header for cursor-based pagination
    setLinkHeader(reply, {
      requestUrl: getFullRequestUrl(request),
      nextCursor: response.nextCursor,
      previousCursor: response.previousCursor
    });
    return sendConditionalGet(request, reply, response);
  });

  app.post("/v1/discovery/validate", async (request) =>
    options.catalogValidationService.validate(parseBody(request, z.unknown()))
  );

  app.post("/v1/discovery/catalog", async (request) =>
    options.catalogService.catalog(parseBody(request, z.unknown()))
  );

  // Authenticated seller catalog endpoint
  app.post("/v1/sellers/:sellerId/catalog", async (request) =>
    options.catalogService.catalog(parseBody(request, z.unknown()), getSellerContext(request))
  );
}

function getSellerContext(
  request: FastifyRequest
): { sellerId: string; auditable: boolean } | undefined {
  const principal = request.sellerApiKeyPrincipal as SellerApiKeyPrincipal | undefined;
  if (principal === undefined) {
    return undefined;
  }
  return {
    sellerId: principal.sellerId,
    auditable: true
  };
}

function asQueryRecord(query: unknown): Record<string, unknown> {
  if (query !== null && typeof query === "object" && !Array.isArray(query)) {
    return query as Record<string, unknown>;
  }
  return {};
}

function discoveryBrowseBinding(query: Record<string, unknown>): CursorBindingContext {
  return {
    endpoint: "/v1/discovery/resources",
    filters: {
      network: query.network,
      asset: query.asset,
      type: query.type,
      sellerId: query.sellerId,
      minPrice: query.minPrice,
      maxPrice: query.maxPrice,
      extension: query.extension
    },
    sort: "createdAt:asc,id:asc"
  };
}

function discoverySearchBinding(query: Record<string, unknown>): CursorBindingContext {
  const q = typeof query.q === "string" ? query.q.trim() : query.q;
  return {
    endpoint: "/v1/discovery/search",
    filters: {
      q,
      network: query.network,
      asset: query.asset,
      type: query.type,
      sellerId: query.sellerId
    },
    sort: "score:desc,name:asc,id:asc"
  };
}
