import {
  MAX_REASON_NOTE_LENGTH,
  PRIVILEGED_REASON_CODES,
  SELLER_API_KEY_SCOPES,
  getReleaseCommit,
  serviceName,
  type PrivilegedOperation
} from "@lumenbazaar/shared";

type HttpMethod = "get" | "post" | "patch" | "delete";
type SchemaObject = Record<string, unknown>;

type RouteParameter = {
  name: string;
  in: "query";
  required?: boolean;
  description: string;
  schema: SchemaObject;
};

type RouteContract = {
  method: HttpMethod;
  path: string;
  operationId: string;
  summary: string;
  tags: string[];
  parameters?: RouteParameter[];
  requestBody?: SchemaObject;
  requestBodyRequired?: boolean;
  response: SchemaObject;
  responseMediaType?: string;
  /** Optional operation parameters (e.g. headers) rendered into the spec. */
  parameters?: Array<Record<string, unknown>>;
  /**
   * Set for mutations guarded by optimistic concurrency: documents the 409
   * RESOURCE_VERSION_CONFLICT response for a stale expected version.
   */
  versionConflict?: boolean;
  /** Optional schema for a 503 Service Unavailable response (e.g. readiness endpoint). */
  degradedResponse?: SchemaObject;
  /**
   * Public catalog GET: the response carries a strong ETag derived from the
   * representation and honours If-None-Match with a 304 (RFC 9110).
   */
  conditionalGet?: boolean;
  /**
   * Authorization-specific GET: the response varies by credentials, so it
   * carries no shared validator and is marked private, no-store.
   */
  privateResponse?: boolean;
  /**
   * Cursor-paginated list endpoint: the response includes RFC 5988 Link
   * headers with rel="next" and rel="prev" for navigation (issue #206).
   */
  cursorPaginated?: boolean;
};

const jsonObject: SchemaObject = {
  type: "object",
  additionalProperties: true
};

/**
 * Public, stable build/revision metadata carried by health responses so
 * clients and operators can detect mixed or incompatible replicas. Every
 * field is safe to expose unauthenticated: no host paths, secrets, or
 * environment values are included, revisions are one-way hashes, and any
 * value that cannot be determined is reported as "unknown" without
 * affecting liveness.
 */
const buildMetadataProperties: SchemaObject = {
  commit: {
    type: "string",
    description:
      'Public and stable. Source commit this build was produced from (hex object id), or "unknown" when it cannot be determined.'
  },
  build: {
    type: "string",
    description:
      'Public and stable. Deterministic build identifier derived from the API version and commit (for example "0.1.0+000ec312cbd7"), or "unknown" when the commit is unknown.'
  },
  openApiRevision: {
    type: "string",
    description:
      'Public and stable. "sha256:<hex>" revision of the canonical OpenAPI document this process serves; identical builds report identical revisions. "unknown" if it cannot be computed.'
  },
  runtimeCapabilityRevision: {
    type: "string",
    description:
      'Public and stable. "sha256:<hex>" revision of the sorted runtime capability set (registered scheme/network pairs) in this process, or "unknown" before the capability registry is built.'
  }
};

const buildMetadataFields = ["commit", "build", "openApiRevision", "runtimeCapabilityRevision"];

const livenessResponse: SchemaObject = {
  type: "object",
  required: ["ok", "service", "app", ...buildMetadataFields],
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", enum: [true] },
    service: { type: "string" },
    app: { type: "string" },
    ...buildMetadataProperties
  }
};

const versionResponse: SchemaObject = {
  type: "object",
  required: ["service", "version", ...buildMetadataFields, "environment"],
  additionalProperties: false,
  properties: {
    service: { type: "string" },
    version: { type: "string", description: "API version of this build." },
    ...buildMetadataProperties,
    environment: { type: "string", enum: ["local", "testnet", "staging", "mainnet"] }
  }
};

const readinessCheckStatus: SchemaObject = {
  type: "string",
  enum: ["ready", "unavailable", "timeout", "not_configured", "not_required"]
};

const readinessCheck: SchemaObject = {
  type: "object",
  required: ["status"],
  properties: {
    status: readinessCheckStatus,
    latencyMs: {
      type: "integer",
      minimum: 0,
      description:
        "Elapsed probe time in ms. Omitted when status is not_required or not_configured."
    },
    reason: {
      type: "string",
      description:
        "Stable, generic reason code. Never includes raw error messages, hostnames, credentials, or stack traces."
    }
  }
};

const readinessResponse: SchemaObject = {
  type: "object",
  required: ["ok", "environment", "checks", "capabilities"],
  properties: {
    ok: { type: "boolean", description: "true only when all required dependencies are ready." },
    environment: { type: "string", enum: ["local", "testnet", "staging", "mainnet"] },
    checks: {
      type: "object",
      required: [
        "database",
        "redis",
        "stellarRpc",
        "horizon",
        "signer",
        "secretProviders",
        "migrations",
        "assets"
      ],
      properties: {
        database: readinessCheck,
        redis: readinessCheck,
        stellarRpc: readinessCheck,
        horizon: readinessCheck,
        signer: readinessCheck,
        secretProviders: {
          ...readinessCheck,
          description:
            "Startup secret-provider health checks (facilitator signer, event-stream signing secret). `not_required` when no secret providers are configured; `unavailable` with a stable failure reason code when any configured provider failed its startup check."
        },
        migrations: readinessCheck,
        assets: readinessCheck
      }
    },
    capabilities: {
      type: "object",
      required: ["exact", "upto"],
      properties: {
        exact: { type: "boolean" },
        upto: { type: "boolean" }
      }
    }
  }
};

const errorResponse: SchemaObject = {
  type: "object",
  required: ["ok", "error"],
  properties: {
    ok: {
      type: "boolean",
      enum: [false]
    },
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: {
          type: "string"
        },
        message: {
          type: "string"
        },
        details: jsonObject
      }
    },
    requestId: {
      type: "string"
    }
  }
};

const rateLimitHeaders: Record<string, unknown> = {
  "x-ratelimit-limit": {
    description: "Maximum number of requests allowed in the current rate limit window.",
    schema: { type: "integer" }
  },
  "x-ratelimit-remaining": {
    description:
      "Number of requests remaining in the current rate limit window. Zero means limit reached.",
    schema: { type: "integer" }
  },
  "x-ratelimit-reset": {
    description: "ISO 8601 timestamp when the current rate limit window resets.",
    schema: { type: "string", format: "date-time" }
  },
  "retry-after": {
    description:
      "Number of seconds to wait before retrying. Only present in 429 responses. Per RFC 6585.",
    schema: { type: "integer", minimum: 1 }
  }
};

const networkQueryParameter: RouteParameter = {
  name: "network",
  in: "query",
  description: "Stellar network the resource settles on.",
  schema: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] }
};

const assetQueryParameter: RouteParameter = {
  name: "asset",
  in: "query",
  description: "Asset code the resource accepts (for example, USDC).",
  schema: { type: "string" }
};

const resourceTypeQueryParameter: RouteParameter = {
  name: "type",
  in: "query",
  description: "Resource type.",
  schema: { type: "string", enum: ["http", "mcp"] }
};

const sellerIdQueryParameter: RouteParameter = {
  name: "sellerId",
  in: "query",
  description: "Only return resources owned by this seller.",
  schema: { type: "string" }
};

const cursorQueryParameter: RouteParameter = {
  name: "cursor",
  in: "query",
  description:
    "Opaque pagination cursor from a previous response. Paging stops at the maximum result window of 1000 results; a cursor at or beyond that depth is rejected with RESULT_WINDOW_EXCEEDED.",
  schema: { type: "string" }
};

const limitQueryParameter: RouteParameter = {
  name: "limit",
  in: "query",
  description:
    "Maximum results per page. Default 25, maximum 100. A larger value is rejected with PAGE_SIZE_EXCEEDED before any database work runs. Counts toward the search query cost budget (1 per block of 10 results).",
  schema: { type: "integer", minimum: 1, maximum: 100, default: 25 }
};

const etagHeader: Record<string, unknown> = {
  description:
    "Strong ETag for the response representation: SHA-256 of the canonical JSON body, quoted per RFC 9110. Changes whenever the represented data changes.",
  schema: { type: "string" }
};

const publicCacheControlHeader: Record<string, unknown> = {
  description:
    "Cache-Control for a public catalog representation: public, max-age=60. Shared caches may store it for up to 60 seconds.",
  schema: { type: "string" }
};

const privateCacheControlHeader: Record<string, unknown> = {
  description:
    "Cache-Control for an authorization-specific response: private, no-store. The response varies by credentials and must not be stored by shared caches.",
  schema: { type: "string" }
};

const varyApiKeyHeader: Record<string, unknown> = {
  description:
    "Vary: X-Api-Key. The response depends on the seller API key presented, so caches must not share it across credentials.",
  schema: { type: "string" }
};

const linkHeader: Record<string, unknown> = {
  description:
    "RFC 5988 Link header for cursor-paginated list responses. Contains rel=\"next\" and/or rel=\"prev\" links to navigate pages. The next link is omitted on the last page; the prev link is omitted on the first page. All query parameters including filters are preserved in link targets.",
  schema: { type: "string" }
};

const ifNoneMatchParameter: Record<string, unknown> = {
  name: "If-None-Match",
  in: "header",
  required: false,
  description:
    'Conditional request (RFC 9110): one or more ETags, `*`, or a weak tag (`W/"..."`). When the current representation matches, the server returns 304 Not Modified with no body.',
  schema: { type: "string" }
};

const notModifiedResponse: Record<string, unknown> = {
  description:
    "Not Modified. The representation has not changed since the ETag supplied in If-None-Match. The response has no body; ETag and Cache-Control are repeated.",
  headers: {
    etag: etagHeader,
    "cache-control": publicCacheControlHeader
  }
};

const assetSchema: SchemaObject = {
  type: "object",
  required: ["code", "issuer"],
  properties: {
    code: { type: "string" },
    issuer: { type: "string" }
  }
};

const seller: SchemaObject = {
  type: "object",
  required: ["id", "displayName", "walletAddress", "domain", "domainVerifiedAt", "status"],
  properties: {
    id: { type: "string" },
    displayName: { type: "string" },
    walletAddress: { type: "string" },
    domain: { type: "string" },
    domainVerifiedAt: { type: ["string", "null"], format: "date-time" },
    domainVerificationExpiresAt: {
      type: ["string", "null"],
      format: "date-time",
      description:
        "When the current domain ownership evidence expires. Expired evidence must be renewed before sensitive catalog changes."
    },
    status: {
      type: "string",
      enum: ["active", "suspended"],
      description:
        "Seller lifecycle status. A suspended seller cannot perform write or paid-resource operations; reads and recovery operations remain available."
    },
    suspendedAt: { type: ["string", "null"], format: "date-time" },
    suspensionReason: {
      type: ["string", "null"],
      description:
        "Stable reason code recorded when the seller was suspended (see the seller.suspend allowlist); null while active. The optional note is kept on the audit record only."
    },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" }
  }
};

const sellerDomainVerificationState: SchemaObject = {
  type: "string",
  enum: ["unverified", "active", "expiring", "expired", "renewal-pending"],
  description:
    "Domain verification lifecycle state derived from persisted issue/expiry timestamps. Expired evidence is never reported as active."
};

const sellerDomainVerification: SchemaObject = {
  type: "object",
  required: [
    "sellerId",
    "domain",
    "method",
    "challengeToken",
    "challenge",
    "verified",
    "state",
    "domainVerifiedAt",
    "verificationIssuedAt",
    "verificationExpiresAt",
    "challengeIssuedAt",
    "renewalPendingAt"
  ],
  properties: {
    sellerId: { type: "string" },
    domain: { type: "string" },
    method: { type: "string", enum: ["well-known", "dns"] },
    challengeToken: {
      type: "string",
      description:
        "Current challenge token. Rotated on every challenge issue and consumed on success, so prior challenges cannot renew verification."
    },
    challenge: { type: "string" },
    verified: {
      type: "boolean",
      description: "Whether the persisted evidence is current (unexpired) right now."
    },
    state: sellerDomainVerificationState,
    domainVerifiedAt: { type: ["string", "null"], format: "date-time" },
    verificationIssuedAt: { type: ["string", "null"], format: "date-time" },
    verificationExpiresAt: { type: ["string", "null"], format: "date-time" },
    challengeIssuedAt: { type: "string", format: "date-time" },
    renewalPendingAt: { type: ["string", "null"], format: "date-time" }
  }
};

const sellerDomainVerificationStatus: SchemaObject = {
  type: "object",
  required: [
    "sellerId",
    "domain",
    "method",
    "verified",
    "state",
    "verificationIssuedAt",
    "verificationExpiresAt",
    "renewalPendingAt"
  ],
  properties: {
    sellerId: { type: "string" },
    domain: { type: "string" },
    method: { type: ["string", "null"], enum: ["well-known", "dns", null] },
    verified: { type: "boolean" },
    state: sellerDomainVerificationState,
    verificationIssuedAt: { type: ["string", "null"], format: "date-time" },
    verificationExpiresAt: { type: ["string", "null"], format: "date-time" },
    renewalPendingAt: { type: ["string", "null"], format: "date-time" }
  }
};

const resource: SchemaObject = {
  type: "object",
  required: [
    "id",
    "sellerId",
    "type",
    "name",
    "description",
    "url",
    "routeTemplate",
    "network",
    "payTo",
    "assetCode",
    "assetIssuer",
    "amount",
    "inputSchema",
    "outputSchema",
    "extensions",
    "status"
  ],
  properties: {
    id: { type: "string" },
    sellerId: { type: "string" },
    type: { type: "string", enum: ["http", "mcp"] },
    name: { type: "string" },
    description: { type: "string" },
    url: { type: "string", format: "uri" },
    displayUrl: { type: ["string", "null"] },
    routeTemplate: { type: "string" },
    network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
    payTo: { type: "string" },
    assetCode: { type: "string" },
    assetIssuer: { type: "string" },
    amount: { type: "string" },
    inputSchema: jsonObject,
    outputSchema: jsonObject,
    extensions: jsonObject,
    status: {
      type: "string",
      enum: ["draft", "active", "inactive", "quarantined"],
      description:
        "quarantined is a reviewer-set moderation state: the resource is unavailable and only an accepted moderation appeal restores its pre-quarantine status. Sellers cannot set or clear it."
    },
    quarantinedAt: { type: ["string", "null"], format: "date-time" },
    quarantineReasonCode: { type: ["string", "null"] },
    statusBeforeQuarantine: { type: ["string", "null"] },
    version: {
      type: "integer",
      minimum: 1,
      description:
        "Optimistic-concurrency version. Starts at 1 and increments atomically on every update, delete, or rollback. Mutations must supply the version they read, in the If-Match header or the version request field; a stale version is rejected with 409 RESOURCE_VERSION_CONFLICT."
    },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" }
  }
};

const resourceVersion: SchemaObject = {
  type: "object",
  required: ["id", "resourceId", "version", "metadata", "createdAt"],
  properties: {
    id: { type: "string" },
    resourceId: { type: "string" },
    version: { type: "integer", minimum: 1 },
    metadata: jsonObject,
    createdAt: { type: "string", format: "date-time" }
  }
};

const resourceVersionList: SchemaObject = {
  type: "object",
  required: ["versions"],
  properties: {
    versions: { type: "array", items: resourceVersion }
  }
};

/**
 * Optimistic-concurrency precondition for resource mutations (issue #102).
 * The caller sends the resource `version` it read; the mutation applies
 * only while the stored version still matches. The same version may also be
 * sent as the `version` field of an update body; the header wins if both
 * are sent. A missing precondition is rejected; a stale one returns 409
 * RESOURCE_VERSION_CONFLICT with expectedVersion and currentVersion.
 */
const ifMatchParameter: Record<string, unknown> = {
  name: "If-Match",
  in: "header",
  required: true,
  description:
    'Expected current resource version, as a bare integer (If-Match: 3) or a quoted strong entity tag (If-Match: "3").',
  schema: { type: "string", pattern: '^"?[1-9][0-9]*"?$' }
};

/**
 * Privileged-mutation reason fields. Every privileged mutation requires a
 * stable `reasonCode` from the operation allowlist and accepts an optional
 * bounded `reasonNote`; both are persisted on the audit record (the note
 * redacted) and never on the resource itself. A missing or invalid code is
 * rejected with 400 VALIDATION_FAILED before any state change.
 */
function reasonCodeProperty(operation: PrivilegedOperation): SchemaObject {
  return {
    type: "string",
    enum: [...PRIVILEGED_REASON_CODES[operation]],
    description: `Stable reason code for ${operation}. Required. The catch-all code "other" also requires a reasonNote.`
  };
}

const reasonNoteProperty: SchemaObject = {
  type: ["string", "null"],
  maxLength: MAX_REASON_NOTE_LENGTH,
  description:
    "Optional note explaining the action. Length-limited and redacted before it is persisted or exposed in audit records."
};

function reasonRequest(operation: PrivilegedOperation): SchemaObject {
  return {
    type: "object",
    required: ["reasonCode"],
    properties: {
      reasonCode: reasonCodeProperty(operation),
      reasonNote: reasonNoteProperty
    }
  };
}

const updateResourceRequest: SchemaObject = {
  type: "object",
  description:
    "Partial resource fields to update, plus the optimistic-concurrency precondition and the privileged-mutation reason. reasonCode is required; version is the expected current resource version and is required unless If-Match is sent.",
  required: ["reasonCode"],
  properties: {
    ...(resource.properties as Record<string, unknown>),
    version: {
      type: "integer",
      minimum: 1,
      description:
        "Expected current resource version. Required unless the If-Match header is sent; the header wins when both are sent."
    },
    reasonCode: reasonCodeProperty("resource.update"),
    reasonNote: reasonNoteProperty
  }
};

const rollbackResourceRequest: SchemaObject = {
  type: "object",
  required: ["version", "reasonCode"],
  properties: {
    version: {
      type: "integer",
      minimum: 1,
      description: "Historical version number to roll back to."
    },
    reasonCode: reasonCodeProperty("resource.rollback"),
    reasonNote: reasonNoteProperty
  }
};

const rollbackResourceResponse: SchemaObject = {
  type: "object",
  required: ["resource", "version"],
  properties: {
    resource,
    version: resourceVersion
  }
};

const bulkResourceMutationRequest: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["resourceIds", "mutation"],
  description:
    "One bounded status change applied to resources the calling seller owns, all-or-nothing. Ownership, eligibility, and pinned expected versions are validated for the whole batch before commit. Duplicate identifiers are normalized (deduplicated and sorted) before processing. A seller API key with the resources:write scope is required. On rejection nothing changes and error.details.conflicts lists each conflicting identifier with reason not_found (unknown identifiers and other sellers' resources, indistinguishably), version_conflict, or ineligible_state. Changed resources are versioned and queued for search reindexing through the durable indexing path.",
  properties: {
    resourceIds: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: { type: "string", minLength: 1, maxLength: 128 }
    },
    mutation: {
      type: "object",
      additionalProperties: false,
      required: ["type", "status"],
      properties: {
        type: { type: "string", enum: ["set_status"] },
        status: { type: "string", enum: ["draft", "active", "inactive"] }
      }
    },
    expectedVersions: {
      type: "object",
      maxProperties: 50,
      description:
        "Optional optimistic-concurrency precondition per resource identifier: the version read. Identifiers not listed are still compare-and-swapped against the version read inside the transaction. Keys must appear in resourceIds.",
      additionalProperties: { type: "integer", minimum: 1 }
    }
  }
};

const bulkResourceMutationResponse: SchemaObject = {
  type: "object",
  required: ["mutation", "results", "duplicatesRemoved"],
  properties: {
    mutation: {
      type: "object",
      required: ["type", "status"],
      properties: {
        type: { type: "string", enum: ["set_status"] },
        status: { type: "string", enum: ["draft", "active", "inactive"] }
      }
    },
    results: {
      type: "array",
      description: "One deterministic outcome per normalized identifier, in sorted order.",
      items: {
        type: "object",
        required: ["resourceId", "outcome", "status", "version"],
        properties: {
          resourceId: { type: "string" },
          outcome: { type: "string", enum: ["updated", "unchanged"] },
          status: { type: "string", enum: ["draft", "active", "inactive"] },
          version: { type: "integer", minimum: 1 }
        }
      }
    },
    duplicatesRemoved: { type: "integer", minimum: 0 }
  }
};

const moderationAppeal: SchemaObject = {
  type: "object",
  required: [
    "id",
    "resourceId",
    "sellerId",
    "status",
    "reasonCode",
    "statement",
    "version",
    "createdAt",
    "updatedAt"
  ],
  properties: {
    id: { type: "string" },
    resourceId: { type: "string" },
    sellerId: { type: "string" },
    status: {
      type: "string",
      enum: ["submitted", "under_review", "accepted", "rejected", "withdrawn"],
      description:
        "Appeal lifecycle. accepted, rejected, and withdrawn are terminal. Submitting, reviewing, rejecting, or withdrawing never republishes the resource; only accepted restores its pre-quarantine status."
    },
    reasonCode: {
      type: "string",
      enum: ["factual_error", "policy_misapplied", "remediated", "ownership_verified", "other"]
    },
    statement: { type: "string" },
    idempotencyKey: { type: "string" },
    reviewerId: { type: ["string", "null"] },
    decisionReasonCode: {
      type: ["string", "null"],
      enum: [
        "appeal_upheld",
        "remediation_verified",
        "policy_violation_confirmed",
        "insufficient_evidence",
        "duplicate_appeal",
        "other",
        null
      ]
    },
    decisionNote: { type: ["string", "null"] },
    decidedAt: { type: ["string", "null"], format: "date-time" },
    withdrawnAt: { type: ["string", "null"], format: "date-time" },
    version: { type: "integer", minimum: 1 },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" }
  }
};

const moderationAppealTransition: SchemaObject = {
  type: "object",
  required: ["id", "appealId", "toStatus", "actorType", "actorId", "reasonCode", "createdAt"],
  properties: {
    id: { type: "string" },
    appealId: { type: "string" },
    fromStatus: {
      type: ["string", "null"],
      enum: ["submitted", "under_review", "accepted", "rejected", "withdrawn", null]
    },
    toStatus: {
      type: "string",
      enum: ["submitted", "under_review", "accepted", "rejected", "withdrawn"]
    },
    actorType: { type: "string", enum: ["seller", "reviewer"] },
    actorId: { type: "string" },
    reasonCode: { type: "string" },
    note: { type: ["string", "null"] },
    createdAt: { type: "string", format: "date-time" }
  },
  description: "Immutable audit history entry; transitions are append-only."
};

const moderationAppealWithHistory: SchemaObject = {
  type: "object",
  required: ["appeal", "transitions"],
  properties: {
    appeal: moderationAppeal,
    transitions: { type: "array", items: moderationAppealTransition }
  }
};

const quarantineResourceRequest: SchemaObject = {
  type: "object",
  required: ["reasonCode"],
  properties: {
    reasonCode: {
      type: "string",
      enum: ["policy_violation", "duplicate_content", "unsafe_target", "suspected_fraud", "other"]
    }
  }
};

const submitAppealRequest: SchemaObject = {
  type: "object",
  required: ["reasonCode", "statement", "idempotencyKey"],
  properties: {
    reasonCode: {
      type: "string",
      enum: ["factual_error", "policy_misapplied", "remediated", "ownership_verified", "other"]
    },
    statement: { type: "string", minLength: 1, maxLength: 4000 },
    idempotencyKey: {
      type: "string",
      minLength: 8,
      maxLength: 128,
      description:
        "Replay protection: resubmitting the same key with the same payload returns the original appeal; a different payload is a 409 conflict. May also be sent as the Idempotency-Key header."
    }
  }
};

const decideAppealRequest: SchemaObject = {
  type: "object",
  required: ["decision", "reasonCode"],
  properties: {
    decision: { type: "string", enum: ["accepted", "rejected"] },
    reasonCode: {
      type: "string",
      enum: [
        "appeal_upheld",
        "remediation_verified",
        "policy_violation_confirmed",
        "insufficient_evidence",
        "duplicate_appeal",
        "other"
      ]
    },
    note: { type: "string", maxLength: 2000 },
    idempotencyKey: { type: "string", minLength: 8, maxLength: 128 }
  }
};

const appealActionRequest: SchemaObject = {
  type: "object",
  properties: {
    reasonCode: {
      type: "string",
      enum: ["factual_error", "policy_misapplied", "remediated", "ownership_verified", "other"]
    },
    note: { type: "string", maxLength: 2000 },
    idempotencyKey: { type: "string", minLength: 8, maxLength: 128 }
  }
};

const paymentRequirements: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds", "extra"],
  properties: {
    scheme: { type: "string", enum: ["exact"] },
    network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
    asset: { type: "string", description: "SEP-41 token contract ID." },
    amount: {
      type: "string",
      pattern: "^[1-9]\\d*$",
      description: "Amount in the token's atomic units."
    },
    payTo: { type: "string" },
    maxTimeoutSeconds: { type: "integer", minimum: 1 },
    extra: jsonObject
  }
};

const paymentPayload: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["x402Version", "accepted", "payload"],
  properties: {
    x402Version: { type: "integer", enum: [2] },
    resource: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", format: "uri" },
        description: { type: "string" },
        mimeType: { type: "string" }
      }
    },
    accepted: paymentRequirements,
    payload: {
      type: "object",
      additionalProperties: false,
      required: ["transaction"],
      properties: {
        transaction: {
          type: "string",
          contentEncoding: "base64",
          description:
            "Wallet-signed Stellar transaction envelope XDR. The transaction memo and payment " +
            "destinations must satisfy the memo and muxed-account policy: memo types none, text " +
            "(at most 28 bytes), id (uint64), hash and return (32 bytes) are accepted with a " +
            "G-address destination; muxed-account (M...) and contract (C...) destinations are " +
            "rejected with every memo type (error UNSUPPORTED_MEMO_OR_MUXED_ACCOUNT)."
        }
      }
    },
    extensions: jsonObject
  }
};

const verificationRequestProperties: Record<string, unknown> = {
  x402Version: { type: "integer", enum: [2] },
  paymentPayload,
  paymentRequirements
};

const verificationRequest: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["x402Version", "paymentPayload", "paymentRequirements"],
  properties: verificationRequestProperties
};

const verificationResponse: SchemaObject = {
  type: "object",
  required: ["isValid"],
  properties: {
    isValid: { type: "boolean" },
    invalidReason: { type: "string" },
    invalidMessage: { type: "string" },
    payer: { type: "string" },
    extensions: jsonObject,
    extensionResponses: jsonObject,
    extra: jsonObject
  }
};

const settlementResponse: SchemaObject = {
  type: "object",
  required: ["success", "transaction", "network"],
  properties: {
    success: { type: "boolean" },
    errorReason: { type: "string" },
    errorMessage: { type: "string" },
    payer: { type: "string" },
    transaction: { type: "string" },
    network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
    amount: { type: "string", pattern: "^[1-9]\\d*$" },
    extensions: jsonObject,
    extensionResponses: jsonObject,
    extra: jsonObject
  }
};

const supportedResponse: SchemaObject = {
  type: "object",
  required: ["kinds", "extensions", "signers"],
  properties: {
    kinds: {
      type: "array",
      items: {
        type: "object",
        required: ["x402Version", "scheme", "network"],
        properties: {
          x402Version: { type: "integer", enum: [2] },
          scheme: { type: "string" },
          network: { type: "string" },
          extra: jsonObject
        }
      }
    },
    extensions: { type: "array", items: { type: "string" } },
    signers: {
      type: "object",
      additionalProperties: { type: "array", items: { type: "string" } }
    }
  }
};

const paymentSessionRequired = [
  "id",
  "network",
  "buyer",
  "payTo",
  "assetCode",
  "assetIssuer",
  "assetContractId",
  "capAmount",
  "spentAmount",
  "remainingAmount",
  "contractId",
  "contractSessionId",
  "resourceHash",
  "expiresAtLedger",
  "status"
];

const paymentSessionProperties: Record<string, unknown> = {
  id: { type: "string" },
  resourceId: { type: ["string", "null"] },
  sellerId: { type: ["string", "null"] },
  network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
  buyer: { type: "string" },
  payTo: { type: "string" },
  assetCode: { type: "string" },
  assetIssuer: { type: "string" },
  assetContractId: { type: "string" },
  capAmount: { type: "string" },
  spentAmount: { type: "string" },
  remainingAmount: { type: "string" },
  contractId: { type: "string" },
  contractSessionId: { type: "string" },
  resourceHash: { type: "string" },
  expiresAtLedger: { type: "integer" },
  status: { type: "string", enum: ["open", "settled"] },
  transactionHash: { type: ["string", "null"] },
  ledger: { type: ["integer", "null"] },
  usageHash: { type: ["string", "null"] },
  createdAt: { type: "string", format: "date-time" },
  updatedAt: { type: "string", format: "date-time" }
};

const paymentSession: SchemaObject = {
  type: "object",
  required: paymentSessionRequired,
  properties: paymentSessionProperties
};

const createPaymentSessionRequest: SchemaObject = {
  type: "object",
  required: ["scheme", "network", "buyer", "asset", "capAmount", "payTo", "expiresAtLedger"],
  properties: {
    scheme: { type: "string", enum: ["upto"] },
    network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
    buyer: { type: "string" },
    asset: assetSchema,
    capAmount: { type: "string" },
    payTo: { type: "string" },
    resourceId: { type: "string" },
    sellerId: { type: "string" },
    expiresAtLedger: { type: "integer" },
    currentLedger: { type: "integer" }
  }
};

const settlePaymentSessionRequest: SchemaObject = {
  type: "object",
  required: ["amount", "usageHash"],
  properties: {
    amount: { type: "string" },
    usageHash: { type: "string" },
    currentLedger: { type: "integer" }
  }
};

const settledPaymentSession: SchemaObject = {
  type: "object",
  required: ["scheme", "id", "status", "settlementId", "transactionHash", "ledger"],
  properties: {
    ...paymentSessionProperties,
    scheme: { type: "string", enum: ["upto"] },
    settlementId: { type: "string" },
    settledAt: { type: "string", format: "date-time" }
  }
};

const conformanceRun: SchemaObject = {
  type: "object",
  required: [
    "id",
    "network",
    "suite",
    "status",
    "mode",
    "commit",
    "x402Version",
    "x402PackageVersion",
    "results",
    "startedAt",
    "completedAt"
  ],
  properties: {
    id: { type: "string" },
    network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
    suite: { type: "string", enum: ["stellar-x402"] },
    status: { type: "string", enum: ["passed", "failed"] },
    mode: {
      type: "string",
      enum: ["local", "live"],
      description:
        "Execution environment mode: 'local' for simulation/unit checks; 'live' for verified deployed runs."
    },
    commit: {
      type: "string",
      description: "Source commit SHA of the code running the conformance suite."
    },
    x402Version: {
      type: "integer",
      enum: [2],
      description: "x402 protocol specification version."
    },
    x402PackageVersion: {
      type: "string",
      description: "Installed @x402/core package version."
    },
    passedCount: { type: "integer" },
    failedCount: { type: "integer" },
    reservedCount: { type: "integer" },
    exactResults: { type: "integer" },
    results: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "name", "scheme", "endpoint", "method", "status", "passed"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          scheme: { type: "string", enum: ["exact", "upto"] },
          endpoint: { type: "string" },
          method: { type: "string", enum: ["GET", "POST"] },
          status: { type: "string", enum: ["passed", "failed", "reserved"] },
          passed: { type: "boolean" },
          durationMs: { type: "integer" },
          details: jsonObject,
          error: { type: "string" }
        }
      }
    },
    startedAt: { type: "string", format: "date-time" },
    completedAt: { type: "string", format: "date-time" },
    createdAt: { type: "string", format: "date-time" }
  }
};

const streamAccessGrant: SchemaObject = {
  type: "object",
  required: ["token", "scope", "subjectId", "expiresAt", "streamPath"],
  properties: {
    token: {
      type: "string",
      description: "Short-lived signed grant presented as a Bearer token or access_token query."
    },
    scope: { type: "string", enum: ["receipt", "seller"] },
    subjectId: { type: "string" },
    expiresAt: { type: "string", format: "date-time" },
    streamPath: { type: "string" }
  }
};

const receiptEventStream: SchemaObject = {
  type: "string",
  description:
    "Server-sent event stream. Emits `stream.ready`, `receipt.status`, optional `stream.reset`, " +
    "`stream.end`, and `: hb` heartbeat comments. Frames carry an `id` sequence and a signed " +
    "resume `cursor`; `receipt.status` data contains status metadata only and never includes " +
    "signed payment payloads, transaction signatures, or receipt evidence material."
};

const sellerApiKeyScope: SchemaObject = {
  type: "string",
  // Derived from the shared vocabulary so the spec cannot drift from the
  // scopes the API actually accepts and enforces.
  enum: [...SELLER_API_KEY_SCOPES],
  description:
    "Fine-grained seller API key scope. A key can only access seller-facing routes covered by its granted scopes; see docs/security/seller-api-key-scopes.md."
};

const sellerApiKey: SchemaObject = {
  type: "object",
  required: [
    "id",
    "sellerId",
    "name",
    "keyPrefix",
    "scopes",
    "status",
    "expiresAt",
    "createdAt",
    "updatedAt"
  ],
  properties: {
    id: { type: "string" },
    sellerId: { type: "string" },
    name: { type: "string" },
    keyPrefix: {
      type: "string",
      description: "Non-secret prefix used to locate the key by hash."
    },
    scopes: { type: "array", items: sellerApiKeyScope },
    status: { type: "string", enum: ["active", "revoked"] },
    expiresAt: { type: ["string", "null"], format: "date-time" },
    lastUsedAt: { type: ["string", "null"], format: "date-time" },
    revokedAt: { type: ["string", "null"], format: "date-time" },
    rotatedOutAt: {
      type: ["string", "null"],
      format: "date-time",
      description: "Set on rotation; the key stays valid for a bounded overlap window."
    },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" }
  }
};

const sellerApiKeyIssuance: SchemaObject = {
  type: "object",
  required: ["apiKey", "key"],
  properties: {
    apiKey: sellerApiKey,
    key: {
      type: "string",
      description:
        "Plaintext seller API key (lbk_...). Shown only in this response; only a SHA-256 hash is stored."
    }
  }
};

const sellerApiKeyList: SchemaObject = {
  type: "object",
  required: ["apiKeys"],
  properties: {
    apiKeys: { type: "array", items: sellerApiKey }
  }
};

const sellerApiKeyUsageOutcome: SchemaObject = {
  type: "string",
  enum: ["success", "denied", "rate_limited", "client_error", "server_error"],
  description:
    "Outcome class derived from the response status: success (2xx/3xx), denied (401/403), rate_limited (429), client_error (other 4xx), server_error (5xx)."
};

const sellerApiKeyUsageRecord: SchemaObject = {
  type: "object",
  required: [
    "id",
    "sellerId",
    "keyId",
    "method",
    "routeTemplate",
    "outcome",
    "statusCode",
    "sourceFingerprint",
    "createdAt"
  ],
  properties: {
    id: { type: "string" },
    sellerId: { type: "string" },
    keyId: {
      type: "string",
      description: "Identifier of the API key that was used; never the key secret or its hash."
    },
    method: { type: "string" },
    routeTemplate: {
      type: "string",
      description:
        "Route template (for example /v1/sellers/:sellerId/api-keys), never a concrete URL or query string."
    },
    outcome: sellerApiKeyUsageOutcome,
    statusCode: { type: "integer" },
    sourceFingerprint: {
      type: "string",
      description:
        "Keyed one-way fingerprint of the caller. Raw IP addresses, tokens, and request bodies are never stored."
    },
    createdAt: { type: "string", format: "date-time" }
  }
};

const sellerApiKeyUsageList: SchemaObject = {
  type: "object",
  required: ["usage", "nextCursor"],
  properties: {
    usage: { type: "array", items: sellerApiKeyUsageRecord },
    nextCursor: { type: ["string", "null"] }
  }
};

const sellerApiKeyUsageSummary: SchemaObject = {
  type: "object",
  required: ["sellerId", "from", "to", "total", "byOutcome", "byKey", "byRoute"],
  properties: {
    sellerId: { type: "string" },
    from: { type: "string", format: "date-time" },
    to: { type: "string", format: "date-time" },
    total: { type: "integer", minimum: 0 },
    byOutcome: {
      type: "array",
      items: {
        type: "object",
        required: ["outcome", "count"],
        properties: {
          outcome: sellerApiKeyUsageOutcome,
          count: { type: "integer", minimum: 0 }
        }
      }
    },
    byKey: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        required: ["keyId", "count", "lastSeenAt"],
        properties: {
          keyId: { type: "string" },
          count: { type: "integer", minimum: 0 },
          lastSeenAt: { type: ["string", "null"], format: "date-time" }
        }
      }
    },
    byRoute: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        required: ["method", "routeTemplate", "count", "lastSeenAt"],
        properties: {
          method: { type: "string" },
          routeTemplate: { type: "string" },
          count: { type: "integer", minimum: 0 },
          lastSeenAt: { type: ["string", "null"], format: "date-time" }
        }
      }
    },
    firstSeenAt: { type: ["string", "null"], format: "date-time" },
    lastSeenAt: { type: ["string", "null"], format: "date-time" }
  }
};

const usageKeyIdQueryParameter: RouteParameter = {
  name: "keyId",
  in: "query",
  description: "Only return usage recorded for this API key identifier.",
  schema: { type: "string" }
};

const usageFromQueryParameter: RouteParameter = {
  name: "from",
  in: "query",
  description: "Only return usage at or after this timestamp.",
  schema: { type: "string", format: "date-time" }
};

const usageToQueryParameter: RouteParameter = {
  name: "to",
  in: "query",
  description: "Only return usage at or before this timestamp.",
  schema: { type: "string", format: "date-time" }
};

export const apiRouteContracts: RouteContract[] = [
  {
    method: "get",
    path: "/health",
    operationId: "getHealth",
    summary:
      "Liveness probe — returns 200 while the process is running, with public build and revision metadata. Performs no I/O.",
    tags: ["metadata"],
    response: livenessResponse
  },
  {
    method: "get",
    path: "/ready",
    operationId: "getReadiness",
    summary:
      "Readiness probe — actively checks all dependencies and returns 503 if any required dependency is unavailable.",
    tags: ["metadata"],
    response: readinessResponse,
    degradedResponse: readinessResponse
  },
  {
    method: "get",
    path: "/version",
    operationId: "getVersion",
    summary: "Return backend version, public build and revision metadata, and environment.",
    tags: ["metadata"],
    response: versionResponse
  },
  {
    method: "get",
    path: "/v1/networks",
    operationId: "listNetworks",
    summary: "List configured Stellar networks and assets.",
    tags: ["metadata"],
    response: jsonObject
  },
  {
    method: "get",
    path: "/v1/supported",
    operationId: "listSupportedPaymentSchemes",
    summary: "List supported x402 payment schemes.",
    tags: ["facilitator"],
    response: supportedResponse
  },
  {
    method: "post",
    path: "/v1/verify",
    operationId: "verifyPayment",
    summary:
      "Verify an exact Stellar x402 payment payload. The transaction memo and payment destinations are checked against the memo and muxed-account policy before verification.",
    tags: ["facilitator"],
    requestBody: verificationRequest,
    response: verificationResponse
  },
  {
    method: "post",
    path: "/v1/settle",
    operationId: "settlePayment",
    summary:
      "Settle a previously verified exact Stellar x402 payment. The transaction memo and payment destinations are checked against the memo and muxed-account policy before settlement.",
    tags: ["facilitator"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["x402Version", "paymentPayload", "paymentRequirements"],
      properties: verificationRequestProperties
    },
    response: settlementResponse
  },
  {
    method: "get",
    path: "/v1/receipts/{receiptId}",
    operationId: "getReceipt",
    summary: "Fetch a settlement receipt.",
    tags: ["facilitator"],
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/receipts/{receiptId}/stream-access",
    operationId: "createReceiptStreamAccessGrant",
    summary: "Mint a short-lived grant for a receipt status event stream.",
    tags: ["facilitator"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        ttlSeconds: { type: "integer", minimum: 1, maximum: 900, default: 300 }
      }
    },
    requestBodyRequired: false,
    response: streamAccessGrant
  },
  {
    method: "get",
    path: "/v1/receipts/{receiptId}/stream",
    operationId: "streamReceiptStatusEvents",
    summary: "Stream authorized receipt status updates until the receipt reaches a final state.",
    tags: ["facilitator"],
    response: receiptEventStream,
    responseMediaType: "text/event-stream"
  },
  {
    method: "post",
    path: "/v1/payment-sessions",
    operationId: "createPaymentSession",
    summary: "Create a capped Stellar upto payment session.",
    tags: ["facilitator"],
    requestBody: createPaymentSessionRequest,
    response: paymentSession
  },
  {
    method: "get",
    path: "/v1/payment-sessions/{sessionId}",
    operationId: "getPaymentSession",
    summary: "Fetch a capped payment session.",
    tags: ["facilitator"],
    response: paymentSession
  },
  {
    method: "post",
    path: "/v1/payment-sessions/{sessionId}/settle",
    operationId: "settlePaymentSession",
    summary: "Settle a capped payment session up to its authorized amount.",
    tags: ["facilitator"],
    requestBody: settlePaymentSessionRequest,
    response: settledPaymentSession
  },
  {
    method: "post",
    path: "/v1/sellers",
    operationId: "createSeller",
    summary: "Create a seller profile.",
    tags: ["sellers"],
    requestBody: {
      type: "object",
      required: ["displayName", "walletAddress", "domain"],
      properties: {
        displayName: { type: "string" },
        walletAddress: { type: "string" },
        domain: { type: "string" }
      }
    },
    response: seller
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}",
    operationId: "getSeller",
    summary: "Fetch a seller profile.",
    tags: ["sellers"],
    response: seller
  },
  {
    method: "post",
    path: "/v1/sellers/{sellerId}/stream-access",
    operationId: "createSellerStreamAccessGrant",
    summary: "Mint a short-lived seller stream grant from a wallet signature.",
    tags: ["sellers"],
    requestBody: {
      type: "object",
      required: ["walletAddress", "expiresAt", "signature"],
      additionalProperties: false,
      properties: {
        walletAddress: { type: "string" },
        expiresAt: {
          type: "string",
          format: "date-time",
          description: "Requested grant expiry; must be within 900 seconds of the server clock."
        },
        signature: {
          type: "string",
          description:
            "SEP-53 signature by the seller wallet over the canonical stream access message."
        }
      }
    },
    response: streamAccessGrant
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/receipts/stream",
    operationId: "streamSellerReceiptStatusEvents",
    summary: "Stream authorized receipt status updates for one seller.",
    tags: ["sellers"],
    response: receiptEventStream,
    responseMediaType: "text/event-stream"
  },
  {
    method: "post",
    path: "/v1/sellers/{sellerId}/verify-domain",
    operationId: "verifySellerDomain",
    summary:
      "Rotate a seller domain verification/renewal challenge, or complete it with evidence. Evidence is time-bounded and must be renewed before expiry.",
    tags: ["sellers"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        method: { type: "string", enum: ["well-known", "dns"], default: "well-known" },
        evidence: {
          type: "string",
          description:
            "Published challenge evidence. Only the current (unrotated) challenge can verify or renew."
        }
      }
    },
    response: sellerDomainVerification
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/domain-verification",
    operationId: "getSellerDomainVerification",
    summary:
      "Read the seller domain verification lifecycle state and issue/expiry timestamps without rotating the challenge.",
    tags: ["sellers"],
    response: sellerDomainVerificationStatus
  },
  {
    method: "post",
    path: "/v1/sellers/{sellerId}/api-keys",
    operationId: "createSellerApiKey",
    summary: "Issue a scoped seller API key; the plaintext key is returned exactly once.",
    tags: ["sellers"],
    requestBody: {
      type: "object",
      required: ["name", "scopes"],
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        scopes: { type: "array", minItems: 1, items: sellerApiKeyScope },
        expiresInDays: {
          type: "integer",
          minimum: 1,
          maximum: 365,
          description: "Optional key lifetime in days."
        }
      }
    },
    response: sellerApiKeyIssuance
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/api-keys",
    operationId: "listSellerApiKeys",
    summary: "List seller API key metadata; plaintext keys and hashes are never returned.",
    tags: ["sellers"],
    response: sellerApiKeyList
  },
  {
    method: "post",
    path: "/v1/sellers/{sellerId}/api-keys/{keyId}/rotate",
    operationId: "rotateSellerApiKey",
    summary: "Rotate a seller API key; the previous key stays valid for a bounded overlap window.",
    tags: ["sellers"],
    requestBody: jsonObject,
    requestBodyRequired: false,
    response: {
      type: "object",
      required: ["apiKey", "key", "overlapSeconds", "previousKeyId"],
      properties: {
        ...(sellerApiKeyIssuance.properties as Record<string, unknown>),
        overlapSeconds: { type: "integer" },
        previousKeyId: { type: "string" }
      }
    }
  },
  {
    method: "delete",
    path: "/v1/sellers/{sellerId}/api-keys/{keyId}",
    operationId: "revokeSellerApiKey",
    summary: "Immediately revoke a seller API key; revocation is terminal.",
    tags: ["sellers"],
    response: sellerApiKey
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/api-keys/usage",
    operationId: "listSellerApiKeyUsage",
    summary:
      "List seller API key usage audit records, newest first. Requires a seller API key with the seller:read scope for this seller; records reference keys by identifier only and never contain key material, raw IP addresses, tokens, or request bodies.",
    tags: ["sellers"],
    parameters: [
      usageKeyIdQueryParameter,
      {
        name: "outcome",
        in: "query",
        description: "Only return usage with this outcome class.",
        schema: sellerApiKeyUsageOutcome
      },
      usageFromQueryParameter,
      usageToQueryParameter,
      cursorQueryParameter,
      {
        name: "limit",
        in: "query",
        description: "Maximum records per page. Default 25, maximum 100.",
        schema: { type: "integer", minimum: 1, maximum: 100, default: 25 }
      }
    ],
    privateResponse: true,
    response: sellerApiKeyUsageList
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/api-keys/usage/summary",
    operationId: "summarizeSellerApiKeyUsage",
    summary:
      "Summarize seller API key usage by outcome, key, and route template over a window of at most 366 days (default: the last 30 days). Requires a seller API key with the seller:read scope for this seller.",
    tags: ["sellers"],
    parameters: [usageKeyIdQueryParameter, usageFromQueryParameter, usageToQueryParameter],
    privateResponse: true,
    response: sellerApiKeyUsageSummary
  },
  {
    method: "get",
    path: "/v1/resources",
    operationId: "listResources",
    summary: "List catalog resources.",
    tags: ["resources"],
    conditionalGet: true,
    cursorPaginated: true,
    response: {
      type: "object",
      required: ["resources", "nextCursor", "previousCursor"],
      properties: {
        resources: {
          type: "array",
          items: resource
        },
        nextCursor: { type: ["string", "null"] },
        previousCursor: { type: ["string", "null"] }
      }
    }
  },
  {
    method: "post",
    path: "/v1/resources",
    operationId: "createResource",
    summary: "Create a paid resource owned by a seller.",
    tags: ["resources"],
    requestBody: resource,
    response: resource
  },
  {
    method: "post",
    path: "/v1/resources/bulk-mutations",
    operationId: "bulkMutateResources",
    summary:
      "Apply one bounded status change to up to 50 owned resources, all-or-nothing. A rejected batch changes nothing and returns 409 CONFLICT with per-item conflicts in error.details.conflicts.",
    tags: ["resources"],
    privateResponse: true,
    requestBody: bulkResourceMutationRequest,
    response: bulkResourceMutationResponse
  },
  {
    method: "get",
    path: "/v1/resources/{id}",
    operationId: "getResource",
    summary: "Fetch a paid resource by ID.",
    tags: ["resources"],
    conditionalGet: true,
    response: resource
  },
  {
    method: "patch",
    path: "/v1/resources/{id}",
    operationId: "updateResource",
    summary:
      "Update mutable paid resource fields. Requires an optimistic-concurrency precondition (the version read, in the If-Match header or the version body field; a stale version returns 409 RESOURCE_VERSION_CONFLICT) and a privileged-mutation reasonCode.",
    tags: ["resources"],
    parameters: [ifMatchParameter],
    versionConflict: true,
    requestBody: updateResourceRequest,
    response: resource
  },
  {
    method: "delete",
    path: "/v1/resources/{id}",
    operationId: "deleteResource",
    summary:
      "Soft-delete a paid resource. Requires an optimistic-concurrency precondition (the version read, in the If-Match header; a stale version returns 409 RESOURCE_VERSION_CONFLICT) and a privileged-mutation reasonCode, in the JSON body or the x-reason-code header.",
    tags: ["resources"],
    parameters: [ifMatchParameter],
    versionConflict: true,
    requestBody: reasonRequest("resource.soft_delete"),
    requestBodyRequired: false,
    response: resource
  },
  {
    method: "get",
    path: "/v1/resources/{id}/versions",
    operationId: "listResourceVersions",
    summary: "List the immutable version history of a resource.",
    tags: ["resources"],
    privateResponse: true,
    response: resourceVersionList
  },
  {
    method: "get",
    path: "/v1/resources/{id}/versions/{version}",
    operationId: "getResourceVersion",
    summary: "Fetch a specific historical version of a resource.",
    tags: ["resources"],
    privateResponse: true,
    response: resourceVersion
  },
  {
    method: "post",
    path: "/v1/resources/{id}/rollback",
    operationId: "rollbackResource",
    summary:
      "Roll back a resource to a historical version, creating a new immutable version. Requires an optimistic-concurrency precondition (the version read, in the If-Match header; a stale version returns 409 RESOURCE_VERSION_CONFLICT) and a privileged-mutation reasonCode.",
    tags: ["resources"],
    parameters: [ifMatchParameter],
    versionConflict: true,
    requestBody: rollbackResourceRequest,
    response: rollbackResourceResponse
  },
  {
    method: "post",
    path: "/v1/resources/{id}/restore",
    operationId: "restoreResource",
    summary:
      "Restore a soft-deleted resource within its restoration window. Requires an optimistic-concurrency precondition (the version read, in the If-Match header; a stale version returns 409 RESOURCE_VERSION_CONFLICT) and a privileged-mutation reasonCode, in the JSON body or the x-reason-code header.",
    tags: ["resources"],
    parameters: [ifMatchParameter],
    versionConflict: true,
    requestBody: reasonRequest("resource.restore"),
    requestBodyRequired: false,
    response: resource
  },
  {
    method: "get",
    path: "/v1/sellers/{sellerId}/resources",
    operationId: "listSellerResources",
    summary: "List resources owned by a seller.",
    tags: ["resources"],
    privateResponse: true,
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/resources/{id}/quarantine",
    operationId: "quarantineResource",
    summary:
      "Reviewer only: quarantine a resource, making it unavailable until an accepted appeal. Requires the reviewer credential (x-reviewer-token) and x-reviewer-id; fails closed when no reviewer credential is configured. Seller API keys are never accepted.",
    tags: ["resources"],
    privateResponse: true,
    requestBody: quarantineResourceRequest,
    response: resource
  },
  {
    method: "post",
    path: "/v1/resources/{id}/appeals",
    operationId: "submitResourceAppeal",
    summary:
      "Owning seller only (seller API key, resources:write): appeal a quarantined resource. Submission does not republish the resource. One open appeal per resource; replaying the idempotency key returns the original appeal.",
    tags: ["resources"],
    privateResponse: true,
    requestBody: submitAppealRequest,
    response: moderationAppeal
  },
  {
    method: "get",
    path: "/v1/resources/{id}/appeals",
    operationId: "listResourceAppeals",
    summary: "List moderation appeals for a resource. Owning seller or reviewer only.",
    tags: ["resources"],
    privateResponse: true,
    response: {
      type: "object",
      required: ["appeals"],
      properties: { appeals: { type: "array", items: moderationAppeal } }
    }
  },
  {
    method: "get",
    path: "/v1/resources/{id}/appeals/{appealId}",
    operationId: "getResourceAppeal",
    summary:
      "Fetch a moderation appeal with its immutable transition history. Owning seller or reviewer only.",
    tags: ["resources"],
    privateResponse: true,
    response: moderationAppealWithHistory
  },
  {
    method: "post",
    path: "/v1/resources/{id}/appeals/{appealId}/withdraw",
    operationId: "withdrawResourceAppeal",
    summary: "Owning seller only: withdraw an open appeal. The resource stays quarantined.",
    tags: ["resources"],
    privateResponse: true,
    requestBody: appealActionRequest,
    requestBodyRequired: false,
    response: moderationAppeal
  },
  {
    method: "post",
    path: "/v1/resources/{id}/appeals/{appealId}/review",
    operationId: "reviewResourceAppeal",
    summary: "Reviewer only: mark an open appeal under review. The resource stays quarantined.",
    tags: ["resources"],
    privateResponse: true,
    requestBody: appealActionRequest,
    requestBodyRequired: false,
    response: moderationAppeal
  },
  {
    method: "post",
    path: "/v1/resources/{id}/appeals/{appealId}/decision",
    operationId: "decideResourceAppeal",
    summary:
      "Reviewer only: accept or reject an open appeal. Accepted restores the pre-quarantine status; rejected leaves the resource quarantined. Concurrent decisions: exactly one wins, the other receives 409 (or the original result when replaying its idempotency key).",
    tags: ["resources"],
    privateResponse: true,
    requestBody: decideAppealRequest,
    response: moderationAppeal
  },
  {
    method: "get",
    path: "/v1/discovery/resources",
    operationId: "browseDiscoveryResources",
    summary: "Browse discoverable paid resources.",
    tags: ["discovery"],
    parameters: [
      networkQueryParameter,
      assetQueryParameter,
      resourceTypeQueryParameter,
      sellerIdQueryParameter,
      {
        name: "minPrice",
        in: "query",
        description: "Only return resources priced at or above this amount.",
        schema: { type: "string" }
      },
      {
        name: "maxPrice",
        in: "query",
        description: "Only return resources priced at or below this amount.",
        schema: { type: "string" }
      },
      {
        name: "extension",
        in: "query",
        description: "Only return resources carrying this extension key.",
        schema: { type: "string" }
      },
      cursorQueryParameter,
      limitQueryParameter
    ],
    conditionalGet: true,
    cursorPaginated: true,
    response: jsonObject
  },
  {
    method: "get",
    path: "/v1/discovery/search",
    operationId: "searchDiscoveryResources",
    summary:
      "Search paid resources by query and filters. Queries are scored against a deterministic cost budget (maximum 50) before execution; over-budget queries are rejected with QUERY_TOO_COMPLEX. See docs/api/search-query-limits.md.",
    tags: ["discovery"],
    parameters: [
      {
        name: "q",
        in: "query",
        description:
          "Free-text query. Maximum 200 characters and 20 terms; each term costs 2 against the query cost budget.",
        schema: { type: "string", maxLength: 200 }
      },
      networkQueryParameter,
      assetQueryParameter,
      resourceTypeQueryParameter,
      sellerIdQueryParameter,
      cursorQueryParameter,
      limitQueryParameter
    ],
    conditionalGet: true,
    cursorPaginated: true,
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/discovery/validate",
    operationId: "validateDiscoveryMetadata",
    summary: "Validate Bazaar discovery metadata without cataloging it.",
    tags: ["discovery"],
    requestBody: jsonObject,
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/discovery/catalog",
    operationId: "catalogDiscoveryMetadata",
    summary: "Catalog valid Bazaar discovery metadata.",
    tags: ["discovery"],
    requestBody: jsonObject,
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/sellers/{sellerId}/catalog",
    operationId: "catalogResourceForSeller",
    summary: "Catalog a resource for a seller using an authenticated API key.",
    tags: ["discovery", "sellers"],
    requestBody: jsonObject,
    response: jsonObject
  },
  {
    method: "post",
    path: "/v1/conformance/runs",
    operationId: "createConformanceRun",
    summary: "Run backend x402 conformance checks and persist the result.",
    tags: ["conformance"],
    requestBody: {
      type: "object",
      properties: {
        network: { type: "string", enum: ["stellar:testnet", "stellar:pubnet"] },
        includeReserved: { type: "boolean", default: true },
        mode: {
          type: "string",
          enum: ["local", "live"],
          default: "local",
          description:
            "Execution mode label: 'local' for simulation/unit checks; 'live' for verified deployed runs."
        }
      }
    },
    response: conformanceRun
  },
  {
    method: "get",
    path: "/v1/conformance/runs",
    operationId: "listConformanceRuns",
    summary: "List persisted conformance runs.",
    tags: ["conformance"],
    response: {
      type: "array",
      items: conformanceRun
    }
  },
  {
    method: "get",
    path: "/v1/conformance/runs/{runId}",
    operationId: "getConformanceRun",
    summary: "Fetch a persisted conformance run.",
    tags: ["conformance"],
    response: conformanceRun
  }
];

export const apiOpenApiSpec = buildOpenApiSpec();

export function buildOpenApiSpec(
  options: {
    commit?: string;
    version?: string;
    x402PackageVersion?: string;
  } = {}
) {
  const commit = options.commit ?? getReleaseCommit();
  const version = options.version ?? "0.1.0";
  const x402PackageVersion = options.x402PackageVersion ?? "2.28.0";

  const paths: Record<string, Record<string, unknown>> = {};

  for (const contract of apiRouteContracts) {
    const pathItem = (paths[contract.path] ??= {});
    const responseHeaders: Record<string, unknown> = {
      ...rateLimitHeaders,
      ...(contract.conditionalGet === true
        ? { etag: etagHeader, "cache-control": publicCacheControlHeader }
        : {}),
      ...(contract.privateResponse === true
        ? { "cache-control": privateCacheControlHeader, vary: varyApiKeyHeader }
        : {}),
      ...(contract.cursorPaginated === true
        ? { link: linkHeader }
        : {})
    };
    pathItem[contract.method] = {
      operationId: contract.operationId,
      summary: contract.summary,
      tags: contract.tags,
      ...(contract.parameters === undefined ? {} : { parameters: contract.parameters }),
      ...(contract.parameters === undefined && contract.conditionalGet !== true
        ? {}
        : {
            parameters: [
              ...(contract.parameters ?? []),
              ...(contract.conditionalGet === true ? [ifNoneMatchParameter] : [])
            ]
          }),
      ...(contract.requestBody === undefined
        ? {}
        : {
            requestBody: {
              required: contract.requestBodyRequired ?? true,
              content: {
                "application/json": {
                  schema: contract.requestBody
                }
              }
            }
          }),
      responses: {
        "200": {
          description:
            contract.responseMediaType === "text/event-stream"
              ? "Server-sent event stream"
              : "Successful response",
          headers: responseHeaders,
          content: {
            [contract.responseMediaType ?? "application/json"]: {
              schema: contract.response
            }
          }
        },
        ...(contract.conditionalGet === true ? { "304": notModifiedResponse } : {}),
        ...(contract.versionConflict === undefined
          ? {}
          : {
              "409": {
                description:
                  "Version conflict. The resource was modified by another writer after the version the caller read. The error body uses code RESOURCE_VERSION_CONFLICT and carries expectedVersion and currentVersion in details; re-read the resource and retry with the current version.",
                headers: rateLimitHeaders,
                content: {
                  "application/json": {
                    schema: errorResponse
                  }
                }
              }
            }),
        ...(contract.degradedResponse === undefined
          ? {}
          : {
              "503": {
                description:
                  "Service Unavailable. One or more required dependencies are not ready. Response body has the same shape as 200 with ok: false.",
                content: {
                  "application/json": {
                    schema: contract.degradedResponse
                  }
                }
              }
            }),
        "429": {
          description:
            "Rate limit exceeded. The client must wait before retrying. See Retry-After header.",
          headers: rateLimitHeaders,
          content: {
            "application/json": {
              schema: errorResponse
            }
          }
        },
        default: {
          description: "Error response",
          headers: rateLimitHeaders,
          content: {
            "application/json": {
              schema: errorResponse
            }
          }
        }
      }
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "LumenBazaar Backend API",
      version,
      description: "Facilitator, seller catalog, discovery, and conformance APIs for LumenBazaar.",
      "x-release": {
        commit,
        version,
        protocol: "stellar-x402",
        x402Version: 2,
        x402PackageVersion
      },
      "x-compatibility": {
        protocol: "x402",
        x402Version: 2,
        x402PackageVersion,
        supportedSchemes: ["exact", "upto"],
        networks: ["stellar:testnet", "stellar:pubnet"]
      },
      "x-rate-limiting": {
        description:
          "The API implements distributed rate limiting across all replicas using Redis. Each endpoint scope has different limits per 60-second window.",
        scopes: {
          facilitator:
            "Payment verification and settlement endpoints (verify, settle): 60 requests per minute per API key or IP",
          seller:
            "Seller management endpoints (create, verify domain): 30 requests per minute per API key or IP",
          discovery:
            "Resource discovery and catalog endpoints: 120 requests per minute per API key or IP"
        },
        headers: [
          "x-ratelimit-limit: Maximum requests in current window",
          "x-ratelimit-remaining: Requests remaining in current window",
          "x-ratelimit-reset: ISO 8601 timestamp when window resets",
          "retry-after: Seconds to wait before retrying (429 responses only, RFC 6585)"
        ],
        identification:
          "Authenticated seller API keys are identified by their key ID; other requests use the x-api-key header value if present, otherwise by request IP address (x-forwarded-for not trusted)",
        behavior:
          "During Redis unavailability, rate limiting degrades to in-memory per-instance limits, prioritizing availability over perfect enforcement"
      }
    },
    servers: [
      {
        url: "http://localhost:3000",
        description: "Local development"
      }
    ],
    tags: [...new Set(apiRouteContracts.flatMap((contract) => contract.tags))].map((name) => ({
      name
    })),
    paths,
    components: {
      headers: {
        "X-RateLimit-Limit": rateLimitHeaders["x-ratelimit-limit"],
        "X-RateLimit-Remaining": rateLimitHeaders["x-ratelimit-remaining"],
        "X-RateLimit-Reset": rateLimitHeaders["x-ratelimit-reset"],
        "Retry-After": rateLimitHeaders["retry-after"],
        ETag: etagHeader,
        "Cache-Control": publicCacheControlHeader,
        Vary: varyApiKeyHeader
      }
    },
    "x-docs-consumption": {
      source: `${serviceName}/docs/api/openapi.json`,
      markdown: `${serviceName}/docs/api/openapi.md`,
      conformance: `${serviceName}/docs/api/conformance.json`,
      conformanceMarkdown: `${serviceName}/docs/api/conformance.md`,
      checksums: `${serviceName}/docs/api/checksums.json`
    }
  };
}

export function renderOpenApiMarkdown(spec: ReturnType<typeof buildOpenApiSpec> = apiOpenApiSpec) {
  const releaseInfo = spec.info["x-release"] as
    | {
        commit?: string;
        version?: string;
        x402Version?: number;
        x402PackageVersion?: string;
        protocol?: string;
      }
    | undefined;

  const lines = [
    "# LumenBazaar Backend API",
    "",
    "Generated from `apps/api/src/openapi.ts`. Do not edit this file manually.",
    "",
    `OpenAPI version: ${spec.openapi}`,
    `API version: ${spec.info.version}`,
    `Source commit: \`${releaseInfo?.commit ?? "unspecified"}\``,
    `x402 protocol version: ${releaseInfo?.x402Version ?? 2}`,
    `x402 package version: \`${releaseInfo?.x402PackageVersion ?? "2.28.0"}\``,
    "",
    "## Compatibility & Release",
    "",
    `- Source commit: \`${releaseInfo?.commit ?? "unspecified"}\``,
    `- Protocol version: x402 v${releaseInfo?.x402Version ?? 2}`,
    `- Core package: \`@x402/core@${releaseInfo?.x402PackageVersion ?? "2.28.0"}\``,
    `- Supported schemes: \`exact\`, \`upto\``,
    `- Supported networks: \`stellar:testnet\`, \`stellar:pubnet\``,
    "",
    "## Build and revision metadata",
    "",
    "`GET /health` and `GET /version` carry public, stable build and revision metadata so " +
      "clients and operators can detect mixed or incompatible replicas. The same build always " +
      "reports the same values:",
    "",
    '- `commit` — source commit the build was produced from (hex object id), or `"unknown"`.',
    "- `build` — deterministic build identifier derived from the API version and commit " +
      '(for example `"0.1.0+000ec312cbd7"`), or `"unknown"` when the commit is unknown.',
    '- `openApiRevision` — `"sha256:<hex>"` revision of the canonical OpenAPI document the ' +
      'process serves, or `"unknown"` if it cannot be computed.',
    '- `runtimeCapabilityRevision` — `"sha256:<hex>"` revision of the sorted runtime ' +
      'capability set (registered scheme/network pairs) in the process, or `"unknown"` ' +
      "before the capability registry is built.",
    "",
    "These fields are public and stable: they never contain host paths, secrets, or " +
      "environment values, and revisions are one-way hashes. Metadata generation performs " +
      "no I/O and is fail-closed — a field that cannot be determined is reported as " +
      '`"unknown"` and never affects the `/health` liveness result.',
    "",
    "## Endpoints",
    "",
    "| Method | Path | Summary |",
    "| --- | --- | --- |"
  ];

  for (const contract of apiRouteContracts) {
    lines.push(`| ${contract.method.toUpperCase()} | \`${contract.path}\` | ${contract.summary} |`);
  }

  lines.push(
    "",
    "## Conditional requests",
    "",
    "Public catalog reads (`GET /v1/resources`, `GET /v1/resources/{id}`, `GET /v1/discovery/resources`, " +
      "`GET /v1/discovery/search`) return a strong `ETag` (SHA-256 of the canonical response body) and " +
      "`Cache-Control: public, max-age=60`. Send the ETag back in `If-None-Match` (including `*` or a weak " +
      '`W/"..."` tag, or several tags) and the server returns `304 Not Modified` with no body, repeating the ' +
      "`ETag` and `Cache-Control` headers, when the representation is unchanged. The ETag changes whenever the " +
      "represented data changes.",
    "",
    "Authorization-specific reads (`GET /v1/resources/{id}/versions`, " +
      "`GET /v1/resources/{id}/versions/{version}`, `GET /v1/sellers/{sellerId}/resources`) carry no ETag " +
      "and return `Cache-Control: private, no-store` with `Vary: X-Api-Key`, so shared caches never store or " +
      "share a response that varies by credentials.",
    "",
    "## Docs Repo Consumption",
    "",
    "- Import `docs/api/openapi.json` for machine-readable API contracts.",
    "- Import `docs/api/openapi.md` for a human-readable endpoint summary.",
    "- Import `docs/api/conformance.json` for testnet & pubnet conformance definitions.",
    "- Import `docs/api/checksums.json` for SHA-256 release artifact checksums."
  );

  return `${lines.join("\n")}\n`;
}
