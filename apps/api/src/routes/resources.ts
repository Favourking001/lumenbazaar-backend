import { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import { type PrivilegedReasonInput, type SellerApiKeyPrincipal } from "@lumenbazaar/shared";

import { applyPrivateNoStore, sendConditionalGet } from "../http/conditional.js";
import { parseBody, parseIfMatchHeader, parseParams, parseQuery } from "../http/validation.js";
import { type ResourceService } from "../services/resources.js";

export type ResourceRouteOptions = {
  resourceService: ResourceService;
};

export function registerResourceRoutes(app: FastifyInstance, options: ResourceRouteOptions) {
  app.get("/v1/resources", async (request, reply) =>
    sendConditionalGet(request, reply, await options.resourceService.listResources(request.query))
  );

  app.post("/v1/resources", async (request) =>
    options.resourceService.createResource(
      parseBody(request, z.unknown()),
      getSellerContext(request)
    )
  );

  app.get("/v1/resources/:id", async (request, reply) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    return sendConditionalGet(request, reply, await options.resourceService.getResource(params.id));
  });

  app.patch("/v1/resources/:id", async (request) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    return options.resourceService.updateResource(
      params.id,
      parseBody(request, z.unknown()),
      getSellerContext(request),
      { expectedVersion: parseIfMatchHeader(request) }
    );
  });

  app.delete("/v1/resources/:id", async (request) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    return options.resourceService.deleteResource(params.id, getSellerContext(request), {
      expectedVersion: parseIfMatchHeader(request),
      reason: parseReason(request)
    });
  });

  // Authorization-specific: version history is owner-scoped when a seller
  // API key is presented, so it is never given a shared/public validator.
  app.get("/v1/resources/:id/versions", async (request, reply) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    applyPrivateNoStore(reply);
    return options.resourceService.listResourceVersions(params.id);
  });

  app.get("/v1/resources/:id/versions/:version", async (request, reply) => {
    const params = parseParams(
      request,
      z.object({ id: z.string().min(1), version: z.coerce.number().int().positive() })
    );
    applyPrivateNoStore(reply);
    return options.resourceService.getResourceVersion(params.id, params.version);
  });

  app.post("/v1/resources/:id/rollback", async (request) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    const body = parseBody(
      request,
      z.object({
        version: z.number().int().positive(),
        reasonCode: z.string().optional(),
        reasonNote: z.string().nullable().optional()
      })
    );
    return options.resourceService.rollbackResource(
      params.id,
      body.version,
      getSellerContext(request),
      { expectedVersion: parseIfMatchHeader(request), reason: body }
    );
  });

  app.post("/v1/resources/:id/restore", async (request) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    return options.resourceService.restoreResource(params.id, getSellerContext(request), {
      expectedVersion: parseIfMatchHeader(request),
      reason: parseReason(request)
    });
  });

  // Authorization-specific: seller-scoped list, never a shared/public validator.
  app.get("/v1/sellers/:sellerId/resources", async (request, reply) => {
    const params = parseParams(request, z.object({ sellerId: z.string().min(1) }));
    const query = parseQuery(request, z.record(z.string(), z.unknown()));
    applyPrivateNoStore(reply);
    return options.resourceService.listResources({ ...query, sellerId: params.sellerId });
  });
}

const reasonBodySchema = z.object({
  reasonCode: z.string().optional(),
  reasonNote: z.string().nullable().optional()
});

/**
 * Privileged-mutation reason for body-optional routes (DELETE, restore):
 * `reasonCode`/`reasonNote` in the JSON body, or the `x-reason-code` /
 * `x-reason-note` headers for clients that cannot send a DELETE body.
 * Validation against the operation allowlist happens in the service.
 */
function parseReason(request: FastifyRequest): PrivilegedReasonInput {
  const body = request.body !== null && typeof request.body === "object" ? request.body : undefined;
  if (body !== undefined) {
    const parsed = reasonBodySchema.parse(body);
    if (parsed.reasonCode !== undefined || parsed.reasonNote !== undefined) {
      return parsed;
    }
  }
  const header = (name: string) => {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return { reasonCode: header("x-reason-code"), reasonNote: header("x-reason-note") };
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
