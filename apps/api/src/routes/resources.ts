import { createHash, timingSafeEqual } from "node:crypto";

import { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";

import {
  type CursorBindingContext,
  LumenError,
  type PrivilegedReasonInput,
  type SellerApiKeyPrincipal,
  type SignedCursorCodec
} from "@lumenbazaar/shared";

import { applyPrivateNoStore, sendConditionalGet } from "../http/conditional.js";
import { createApiCursorCodec, sealRouteCursor, unsealRouteCursor } from "../http/cursors.js";
import { getFullRequestUrl, setLinkHeader } from "../http/linkHeaders.js";
import { parseBody, parseIfMatchHeader, parseParams, parseQuery } from "../http/validation.js";
import {
  type ModerationActor,
  type ModerationAppealService,
  type ReviewerActor,
  type SellerActor
} from "../services/moderationAppeals.js";
import { type ResourceService } from "../services/resources.js";

export type ResourceRouteOptions = {
  resourceService: ResourceService;
  moderationAppealService: ModerationAppealService;
  /**
   * Reviewer credential (MODERATION_REVIEWER_TOKEN). Undefined disables
   * every reviewer action over HTTP: quarantine and appeal decisions fail
   * closed, and a seller API key never substitutes for it.
   */
  reviewerToken?: string | undefined;
  cursorCodec?: SignedCursorCodec;
};

export function registerResourceRoutes(app: FastifyInstance, options: ResourceRouteOptions) {
  const cursorCodec = options.cursorCodec ?? createApiCursorCodec();

  app.get("/v1/resources", async (request, reply) => {
    const rawQuery =
      request.query !== null && typeof request.query === "object" && !Array.isArray(request.query)
        ? (request.query as Record<string, unknown>)
        : {};
    const binding: CursorBindingContext = {
      endpoint: "/v1/resources",
      filters: {
        sellerId: rawQuery.sellerId,
        network: rawQuery.network,
        asset: rawQuery.asset,
        type: rawQuery.type,
        status: rawQuery.status,
        minPrice: rawQuery.minPrice,
        maxPrice: rawQuery.maxPrice,
        extension: rawQuery.extension
      },
      sort: "createdAt:asc,id:asc"
    };
    const innerCursor = unsealRouteCursor(cursorCodec, rawQuery.cursor, binding);
    const serviceInput =
      innerCursor === undefined ? rawQuery : { ...rawQuery, cursor: innerCursor };
    const result = await options.resourceService.listResources(serviceInput);
    const response = {
      ...result,
      nextCursor: sealRouteCursor(cursorCodec, result.nextCursor, binding)
    };
    // Set RFC 5988 Link header for cursor-based pagination
    setLinkHeader(reply, {
      requestUrl: getFullRequestUrl(request),
      nextCursor: response.nextCursor,
      previousCursor: null // listResources doesn't track previousCursor yet
    });
    return sendConditionalGet(request, reply, response);
  });

  app.post("/v1/resources", async (request) =>
    options.resourceService.createResource(
      parseBody(request, z.unknown()),
      getSellerContext(request)
    )
  );

  // Registered before the parameterized routes so the literal segment is
  // never captured as a resource id. Authorization-specific: the batch is
  // scoped to the calling seller, so it is never given a shared validator.
  app.post("/v1/resources/bulk-mutations", async (request, reply) => {
    applyPrivateNoStore(reply);
    return options.resourceService.bulkMutateResources(
      parseBody(request, z.unknown()),
      getSellerContext(request)
    );
  });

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

  // Moderation: reviewers quarantine; the owning seller appeals. Appeal
  // responses are authorization-specific, never shared/public validators.
  app.post("/v1/resources/:id/quarantine", async (request, reply) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    applyPrivateNoStore(reply);
    return options.moderationAppealService.quarantineResource(
      params.id,
      requireReviewerActor(request, options.reviewerToken),
      parseBody(request, z.unknown())
    );
  });

  app.post("/v1/resources/:id/appeals", async (request, reply) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    applyPrivateNoStore(reply);
    const body = parseBody(request, z.record(z.string(), z.unknown()));
    return options.moderationAppealService.submitAppeal(params.id, requireSellerActor(request), {
      ...body,
      idempotencyKey: headerValue(request, "idempotency-key") ?? body.idempotencyKey
    });
  });

  app.get("/v1/resources/:id/appeals", async (request, reply) => {
    const params = parseParams(request, z.object({ id: z.string().min(1) }));
    applyPrivateNoStore(reply);
    const appeals = await options.moderationAppealService.listAppealsForResource(
      params.id,
      moderationActor(request, options.reviewerToken)
    );
    return { appeals };
  });

  app.get("/v1/resources/:id/appeals/:appealId", async (request, reply) => {
    const params = parseParams(
      request,
      z.object({ id: z.string().min(1), appealId: z.string().min(1) })
    );
    applyPrivateNoStore(reply);
    const result = await options.moderationAppealService.getAppeal(
      params.appealId,
      moderationActor(request, options.reviewerToken)
    );
    requireAppealBelongsToResource(result.appeal.resourceId, params.id);
    return result;
  });

  app.post("/v1/resources/:id/appeals/:appealId/withdraw", async (request, reply) => {
    const params = parseParams(
      request,
      z.object({ id: z.string().min(1), appealId: z.string().min(1) })
    );
    applyPrivateNoStore(reply);
    await requireAppealResource(options, params.appealId, params.id, requireSellerActor(request));
    return options.moderationAppealService.withdrawAppeal(
      params.appealId,
      requireSellerActor(request),
      withIdempotencyKey(request)
    );
  });

  app.post("/v1/resources/:id/appeals/:appealId/review", async (request, reply) => {
    const params = parseParams(
      request,
      z.object({ id: z.string().min(1), appealId: z.string().min(1) })
    );
    applyPrivateNoStore(reply);
    const reviewer = requireReviewerActor(request, options.reviewerToken);
    await requireAppealResource(options, params.appealId, params.id, reviewer);
    return options.moderationAppealService.startReview(
      params.appealId,
      reviewer,
      withIdempotencyKey(request)
    );
  });

  app.post("/v1/resources/:id/appeals/:appealId/decision", async (request, reply) => {
    const params = parseParams(
      request,
      z.object({ id: z.string().min(1), appealId: z.string().min(1) })
    );
    applyPrivateNoStore(reply);
    const reviewer = requireReviewerActor(request, options.reviewerToken);
    await requireAppealResource(options, params.appealId, params.id, reviewer);
    return options.moderationAppealService.decideAppeal(
      params.appealId,
      reviewer,
      withIdempotencyKey(request)
    );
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

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function withIdempotencyKey(request: FastifyRequest): Record<string, unknown> {
  const body =
    typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : {};
  const header = headerValue(request, "idempotency-key");
  return header === undefined ? body : { ...body, idempotencyKey: header };
}

/**
 * Seller actions require an authenticated seller API key: ownership of the
 * quarantined resource is part of the appeal contract, so unauthenticated
 * requests fail closed instead of using the public testnet behaviour.
 */
function requireSellerActor(request: FastifyRequest): SellerActor {
  const principal = request.sellerApiKeyPrincipal as SellerApiKeyPrincipal | undefined;
  if (principal === undefined) {
    throw new LumenError(
      "UNAUTHORIZED",
      "A seller API key is required to submit or withdraw a moderation appeal."
    );
  }
  return { kind: "seller", sellerId: principal.sellerId };
}

/**
 * Reviewer actions require the reviewer credential plus a reviewer id for
 * the audit trail. When no credential is configured they fail closed.
 * Seller API keys are never accepted here, keeping the permissions
 * separated.
 */
function requireReviewerActor(
  request: FastifyRequest,
  reviewerToken: string | undefined
): ReviewerActor {
  const presented = headerValue(request, "x-reviewer-token");
  const reviewerId = headerValue(request, "x-reviewer-id");
  if (
    reviewerToken === undefined ||
    presented === undefined ||
    reviewerId === undefined ||
    !tokensMatch(presented, reviewerToken)
  ) {
    throw new LumenError(
      "FORBIDDEN",
      "A valid reviewer credential and reviewer id are required for moderation actions."
    );
  }
  return { kind: "reviewer", reviewerId };
}

function tokensMatch(presented: string, expected: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const presentedHash = createHash("sha256").update(presented).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(presentedHash, expectedHash);
}

/** Reads accept either the owning seller or a reviewer. */
function moderationActor(
  request: FastifyRequest,
  reviewerToken: string | undefined
): ModerationActor {
  if (headerValue(request, "x-reviewer-token") !== undefined) {
    return requireReviewerActor(request, reviewerToken);
  }
  return requireSellerActor(request);
}

function requireAppealBelongsToResource(appealResourceId: string, resourceId: string) {
  if (appealResourceId !== resourceId) {
    throw new LumenError("RESOURCE_NOT_FOUND", "Moderation appeal was not found.");
  }
}

async function requireAppealResource(
  options: ResourceRouteOptions,
  appealId: string,
  resourceId: string,
  actor: ModerationActor
) {
  const { appeal } = await options.moderationAppealService.getAppeal(appealId, actor);
  requireAppealBelongsToResource(appeal.resourceId, resourceId);
}
