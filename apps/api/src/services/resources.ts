import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

import { z } from "zod";

import {
  CompiledSchemaCache,
  LumenError,
  canonicalResourceUrl,
  type AppConfig,
  type JsonObject,
  type PaymentRequirement,
  type Resource,
  type ResourceSchema,
  type ResourceVersion,
  decodeCursor,
  encodeCursor,
  maxResultWindow,
  normalizeLimit,
  validatePrivilegedReason,
  validateRouteTemplate,
  type PrivilegedReason,
  type PrivilegedReasonInput
} from "@lumenbazaar/shared";
import {
  assertStellarPublicKey,
  compareExactAmounts,
  normalizeExactAmount,
  requireSupportedAsset
} from "@lumenbazaar/stellar-payments";

import { type AuditLogService } from "./audit.js";
import { InMemoryCatalogVersion } from "./discoveryCache.js";
import { type SellerService } from "./sellers.js";

const jsonObjectSchema = z.record(z.string(), z.unknown());

export const createResourceSchema = z.object({
  sellerId: z.string().min(1),
  type: z.enum(["http", "mcp"]),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(2000),
  url: z.string().url(),
  displayUrl: z.string().nullable().optional(),
  routeTemplate: z.string().min(1),
  network: z.enum(["stellar:testnet", "stellar:pubnet"]),
  payTo: z.string().min(1),
  assetCode: z.string().min(1).max(12),
  assetIssuer: z.string().min(1),
  amount: z.string().min(1),
  inputSchema: jsonObjectSchema,
  outputSchema: jsonObjectSchema,
  extensions: jsonObjectSchema.default({}),
  status: z.enum(["draft", "active", "inactive"]).default("active")
});

export const updateResourceSchema = createResourceSchema
  .partial()
  .omit({ sellerId: true })
  .extend({
    // `quarantined` is accepted by the schema only so the service can reject
    // it explicitly: sellers can never set or clear moderation state.
    status: z.enum(["draft", "active", "inactive", "quarantined"]).optional(),
    /**
     * Optimistic-concurrency precondition: the resource `version` the caller
     * read. The update only applies when it still matches the stored version.
     * Equivalent to the `If-Match` header; the header wins when both are sent.
     */
    version: z.number().int().positive().optional(),
    /**
     * Privileged-mutation reason: a stable reason code from the
     * `resource.update` allowlist, plus an optional bounded note. Required;
     * validated by the service before any state change and persisted on the
     * audit record, never on the resource itself.
     */
    reasonCode: z.string().optional(),
    reasonNote: z.string().nullable().optional()
  });

export const listResourcesSchema = z.object({
  sellerId: z.string().optional(),
  status: z.enum(["draft", "active", "inactive", "quarantined"]).optional(),
  network: z.enum(["stellar:testnet", "stellar:pubnet"]).optional(),
  asset: z.string().optional(),
  type: z.enum(["http", "mcp"]).optional(),
  minPrice: z.string().optional(),
  maxPrice: z.string().optional(),
  extension: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().optional()
});

export type CreateResourceInput = z.output<typeof createResourceSchema>;
export type UpdateResourceInput = z.output<typeof updateResourceSchema>;
export type ListResourceFilters = z.output<typeof listResourcesSchema>;

/** Hard bound on one bulk mutation request, before duplicate normalization. */
export const maxBulkResourceMutations = 50;

export const resourceStatusSchema = z.enum(["draft", "active", "inactive"]);
export type ResourceStatus = z.output<typeof resourceStatusSchema>;

/**
 * One bounded, all-or-nothing status change over resources the calling
 * seller owns. `expectedVersions` optionally pins the optimistic-concurrency
 * precondition per resource, exactly as the single-resource mutations do;
 * identifiers without a pinned version are still compare-and-swapped against
 * the version read inside the transaction. Unknown fields and unsupported
 * mutation types fail closed.
 */
export const bulkResourceMutationSchema = z
  .object({
    resourceIds: z.array(z.string().trim().min(1).max(128)).min(1).max(maxBulkResourceMutations),
    mutation: z
      .object({
        type: z.literal("set_status"),
        status: resourceStatusSchema
      })
      .strict(),
    expectedVersions: z
      .record(z.string().trim().min(1).max(128), z.number().int().positive())
      .refine((versions) => Object.keys(versions).length <= maxBulkResourceMutations, {
        message: `expectedVersions must contain at most ${maxBulkResourceMutations} entries.`
      })
      .optional()
  })
  .strict();

export type BulkResourceMutationInput = z.output<typeof bulkResourceMutationSchema>;

/**
 * Per-item reason a bulk mutation was rejected. `not_found` deliberately
 * covers both unknown identifiers and resources owned by another seller, so
 * a conflict never reveals whether another seller's resource exists, who
 * owns it, or what state it is in.
 */
export type BulkResourceConflictReason = "not_found" | "version_conflict" | "ineligible_state";

export type BulkResourceConflict = {
  resourceId: string;
  reason: BulkResourceConflictReason;
  /** Present only for the caller's own resource on a version conflict. */
  expectedVersion?: number;
  currentVersion?: number;
};

export type BulkResourceMutationItemResult = {
  resourceId: string;
  outcome: "updated" | "unchanged";
  status: ResourceStatus;
  version: number;
};

export type BulkResourceMutationResult = {
  mutation: BulkResourceMutationInput["mutation"];
  /** One outcome per normalized identifier, in sorted identifier order. */
  results: BulkResourceMutationItemResult[];
  duplicatesRemoved: number;
};

/** Store-level input: identifiers already normalized (unique, sorted). */
export type BulkSetResourceStatusInput = {
  sellerId: string;
  resourceIds: string[];
  status: ResourceStatus;
  expectedVersions: Record<string, number>;
};

/**
 * Normalize bulk identifiers deterministically: duplicates collapse to one
 * entry and the survivors are sorted, so processing order, conflict order,
 * and result order never depend on the order the caller sent.
 */
export function normalizeBulkResourceIds(resourceIds: string[]): {
  resourceIds: string[];
  duplicatesRemoved: number;
} {
  const unique = [...new Set(resourceIds)].sort((left, right) => left.localeCompare(right));
  return { resourceIds: unique, duplicatesRemoved: resourceIds.length - unique.length };
}

/**
 * Shared eligibility/conflict classification for both stores, so the
 * in-memory and Prisma paths reject exactly the same batches. Returns every
 * conflict in the (already sorted) identifier order; an empty list means the
 * whole batch may commit.
 */
export function bulkResourceConflicts(
  input: BulkSetResourceStatusInput,
  existingById: ReadonlyMap<string, Resource>
): BulkResourceConflict[] {
  const conflicts: BulkResourceConflict[] = [];
  for (const resourceId of input.resourceIds) {
    const existing = existingById.get(resourceId);
    if (existing === undefined || existing.sellerId !== input.sellerId) {
      conflicts.push({ resourceId, reason: "not_found" });
      continue;
    }
    if (
      (existing.deletedAt !== null && existing.deletedAt !== undefined) ||
      (existing.purgedAt !== null && existing.purgedAt !== undefined)
    ) {
      conflicts.push({ resourceId, reason: "ineligible_state" });
      continue;
    }
    const expectedVersion = input.expectedVersions[resourceId];
    if (expectedVersion !== undefined && expectedVersion !== existing.version) {
      conflicts.push({
        resourceId,
        reason: "version_conflict",
        expectedVersion,
        currentVersion: existing.version
      });
    }
  }
  return conflicts;
}

export function bulkResourceConflictError(conflicts: BulkResourceConflict[]): LumenError {
  return new LumenError(
    "CONFLICT",
    "Bulk resource mutation was not applied; no resource was changed.",
    { details: { conflicts } }
  );
}

export type ResourceMutationOptions = {
  /**
   * Optimistic-concurrency precondition: the resource `version` the caller
   * read. Required. The mutation only applies when it still matches the
   * stored version; otherwise the store throws RESOURCE_VERSION_CONFLICT.
   */
  expectedVersion: number;
  /**
   * Privileged-mutation reason. Required: a stable reason code from the
   * operation's allowlist plus an optional bounded note. Stores validate it
   * again at the persistence boundary and fail closed without it.
   */
  reason: PrivilegedReasonInput;
  /** Actor recorded on the privileged audit row; defaults to the system. */
  actor?: { actorId: string; actorType: "seller" | "system" };
};

export type ResourceMutationServiceOptions = {
  expectedVersion?: number | undefined;
  /** Privileged-mutation reason; required, validated before any state change. */
  reason?: PrivilegedReasonInput | undefined;
};

export type ResourceStore = {
  createResource: (input: CreateResourceInput) => Promise<Resource>;
  getResource: (resourceId: string) => Promise<Resource | undefined>;
  updateResource: (
    resourceId: string,
    input: UpdateResourceInput,
    options: ResourceMutationOptions
  ) => Promise<Resource>;
  listResources: (
    filters: ListResourceFilters
  ) => Promise<{ resources: Resource[]; nextCursor: string | null }>;
  createVersion: (resource: Resource, metadata: JsonObject) => Promise<ResourceVersion>;
  getLatestVersion: (resourceId: string) => Promise<ResourceVersion | undefined>;
  getVersion: (resourceId: string, version: number) => Promise<ResourceVersion | undefined>;
  listVersions: (resourceId: string) => Promise<ResourceVersion[]>;
  rollbackResource: (
    resourceId: string,
    patch: UpdateResourceInput,
    metadata: JsonObject,
    options: ResourceMutationOptions
  ) => Promise<{ resource: Resource; version: ResourceVersion }>;
  createSchema: (resource: Resource) => Promise<ResourceSchema>;
  createPaymentRequirement: (resource: Resource) => Promise<PaymentRequirement>;
  softDeleteResource: (
    resourceId: string,
    deletedBy: string,
    options: ResourceMutationOptions
  ) => Promise<Resource>;
  restoreResource: (resourceId: string, options: ResourceMutationOptions) => Promise<Resource>;
  listExpiredResources: (limit: number) => Promise<Array<{ id: string; restoreDeadline: Date }>>;
  purgeResource: (resourceId: string) => Promise<void>;
  /**
   * Monotonic catalog version for versioned discovery cache keys. It
   * advances exactly once per committed searchable change (resource
   * create/update/rollback/soft-delete/restore/purge and seller status
   * changes), inside the same transaction where the store has one, so a
   * failed mutation never advances it.
   */
  getCatalogVersion: () => Promise<number>;
  /**
   * Apply one status change to every listed resource, or to none of them.
   * Ownership, eligibility, and pinned versions are validated for the whole
   * batch before any write commits; any conflict rejects the batch with a
   * CONFLICT error carrying the structured per-item conflicts.
   */
  bulkSetResourceStatus: (
    input: BulkSetResourceStatusInput
  ) => Promise<BulkResourceMutationItemResult[]>;
  /**
   * Reviewer-only moderation transition into `quarantined`, remembering the
   * prior status. Rejects when already quarantined, deleted, or purged.
   */
  quarantineResource: (resourceId: string, reasonCode: string) => Promise<Resource>;
  /**
   * Restore the pre-quarantine status after an accepted appeal. Only valid
   * from `quarantined`; an unknown prior status fails closed to `inactive`.
   */
  releaseResourceQuarantine: (resourceId: string) => Promise<Resource>;
};

export type ResourceFingerprintService = {
  registerResourceFingerprint: (input: {
    resourceId: string;
    sellerId: string;
    url: string;
    network: string;
    assetCode: string;
    assetIssuer: string;
    amount: string;
    payTo: string;
  }) => Promise<{ fingerprint: { version: number; hash: string }; collisions: string[] }>;
};

export type ResourceChangeQueue = {
  addResourceIndexingJob: (job: {
    name: "resource.index";
    resourceId: string;
    versionId: string;
  }) => Promise<void>;
};

export class InMemoryResourceStore implements ResourceStore {
  constructor(
    private readonly catalogVersion: InMemoryCatalogVersion = new InMemoryCatalogVersion()
  ) {}

  async getCatalogVersion() {
    return this.catalogVersion.getCatalogVersion();
  }

  private readonly resources = new Map<string, Resource>();
  private readonly versions = new Map<string, ResourceVersion[]>();
  private readonly schemas = new Map<string, ResourceSchema[]>();
  private readonly paymentRequirements = new Map<string, PaymentRequirement[]>();

  async createResource(input: CreateResourceInput) {
    const now = new Date().toISOString();
    const resource: Resource = {
      id: `resource_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      sellerId: input.sellerId,
      type: input.type,
      name: input.name,
      description: input.description,
      url: canonicalResourceUrl(input.url),
      displayUrl: input.displayUrl ?? input.url,
      routeTemplate: input.routeTemplate,
      network: input.network,
      payTo: input.payTo,
      assetCode: input.assetCode,
      assetIssuer: input.assetIssuer,
      amount: input.amount,
      inputSchema: input.inputSchema as JsonObject,
      outputSchema: input.outputSchema as JsonObject,
      extensions: input.extensions as JsonObject,
      status: input.status,
      version: 1,
      createdAt: now,
      updatedAt: now
    };

    this.resources.set(resource.id, resource);
    this.catalogVersion.advance();
    await this.createVersion(resource, resourceToMetadata(resource));
    await this.createSchema(resource);
    await this.createPaymentRequirement(resource);

    return resource;
  }

  async getResource(resourceId: string) {
    return this.resources.get(resourceId);
  }

  async updateResource(
    resourceId: string,
    input: UpdateResourceInput,
    options: ResourceMutationOptions
  ) {
    validatePrivilegedReason("resource.update", options.reason);
    const existing = this.resources.get(resourceId);

    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }

    // Atomic compare-and-swap: the version check and the increment happen
    // synchronously, with no await between them, so no concurrent writer can
    // interleave and both succeed. The Prisma store enforces the same rule
    // with a single conditional UPDATE ... WHERE version = expected.
    assertExpectedVersion(existing, options);

    const updated: Resource = {
      ...existing,
      type: input.type ?? existing.type,
      name: input.name ?? existing.name,
      description: input.description ?? existing.description,
      url: input.url === undefined ? existing.url : canonicalResourceUrl(input.url),
      displayUrl: input.displayUrl ?? input.url ?? existing.displayUrl,
      routeTemplate: input.routeTemplate ?? existing.routeTemplate,
      network: input.network ?? existing.network,
      payTo: input.payTo ?? existing.payTo,
      assetCode: input.assetCode ?? existing.assetCode,
      assetIssuer: input.assetIssuer ?? existing.assetIssuer,
      amount: input.amount ?? existing.amount,
      inputSchema: (input.inputSchema ?? existing.inputSchema) as JsonObject,
      outputSchema: (input.outputSchema ?? existing.outputSchema) as JsonObject,
      extensions: (input.extensions ?? existing.extensions) as JsonObject,
      status: input.status ?? existing.status,
      version: existing.version + 1,
      updatedAt: new Date().toISOString()
    };

    this.resources.set(resourceId, updated);
    this.catalogVersion.advance();
    await this.createVersion(updated, resourceToMetadata(updated));

    return updated;
  }

  async listResources(filters: ListResourceFilters) {
    const limit = normalizeLimit(filters.limit);
    const cursor = decodeCursor(filters.cursor);
    if (cursor?.depth !== undefined && cursor.depth >= maxResultWindow) {
      throw new LumenError(
        "RESULT_WINDOW_EXCEEDED",
        `Result window of ${maxResultWindow} results exceeded. Narrow the filters instead of paging further.`,
        {
          details: {
            depth: cursor.depth,
            maxResultWindow
          }
        }
      );
    }
    const filtered = [...this.resources.values()]
      .filter((resource) => resourceMatchesFilters(resource, filters))
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
      );
    const startIndex =
      cursor === undefined ? 0 : filtered.findIndex((resource) => resource.id === cursor.id) + 1;
    const page = filtered.slice(Math.max(startIndex, 0), Math.max(startIndex, 0) + limit);
    const last = page.at(-1);

    return {
      resources: page,
      nextCursor:
        last === undefined || startIndex + limit >= filtered.length
          ? null
          : encodeCursor({
              id: last.id,
              createdAt: last.createdAt,
              depth: Math.max(startIndex, 0) + page.length
            })
    };
  }

  async createVersion(resource: Resource, metadata: JsonObject) {
    const existing = this.versions.get(resource.id) ?? [];
    const version: ResourceVersion = {
      id: `resource_version_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      resourceId: resource.id,
      version: existing.length + 1,
      metadata,
      createdAt: new Date().toISOString()
    };

    this.versions.set(resource.id, [...existing, version]);
    return version;
  }

  async getLatestVersion(resourceId: string) {
    return this.versions.get(resourceId)?.at(-1);
  }

  async getVersion(resourceId: string, version: number) {
    return this.versions.get(resourceId)?.find((record) => record.version === version);
  }

  async listVersions(resourceId: string) {
    return [...(this.versions.get(resourceId) ?? [])].sort(
      (left, right) => left.version - right.version
    );
  }

  async rollbackResource(
    resourceId: string,
    patch: UpdateResourceInput,
    metadata: JsonObject,
    options: ResourceMutationOptions
  ) {
    validatePrivilegedReason("resource.rollback", options.reason);
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }
    // Same atomic compare-and-swap as updateResource: check and increment
    // synchronously so a concurrent writer cannot slip in between.
    assertExpectedVersion(existing, options);
    const updated: Resource = {
      ...existing,
      ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
      url: canonicalResourceUrl(patch.url ?? existing.url),
      displayUrl: patch.displayUrl ?? patch.url ?? existing.displayUrl ?? existing.url,
      ...patch,
      version: existing.version + 1,
      updatedAt: new Date().toISOString()
    };
    this.resources.set(resourceId, updated);
    this.catalogVersion.advance();
    const version = await this.createVersion(updated, metadata);
    return { resource: updated, version };
  }

  async createSchema(resource: Resource) {
    const existing = this.schemas.get(resource.id) ?? [];
    const schema: ResourceSchema = {
      id: `resource_schema_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      resourceId: resource.id,
      inputSchema: resource.inputSchema,
      outputSchema: resource.outputSchema,
      createdAt: new Date().toISOString()
    };

    this.schemas.set(resource.id, [...existing, schema]);
    return schema;
  }

  async createPaymentRequirement(resource: Resource) {
    const existing = this.paymentRequirements.get(resource.id) ?? [];
    const paymentRequirement: PaymentRequirement = {
      id: `payreq_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      resourceId: resource.id,
      scheme: "exact",
      network: resource.network,
      assetCode: resource.assetCode,
      assetIssuer: resource.assetIssuer,
      amount: resource.amount,
      payTo: resource.payTo,
      createdAt: new Date().toISOString()
    };

    this.paymentRequirements.set(resource.id, [...existing, paymentRequirement]);
    return paymentRequirement;
  }

  async softDeleteResource(
    resourceId: string,
    deletedBy: string,
    options: ResourceMutationOptions
  ) {
    validatePrivilegedReason("resource.soft_delete", options.reason);
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }

    assertExpectedVersion(existing, options);

    const now = new Date();
    const { calculateRestorationDeadline } = await import("@lumenbazaar/shared");
    const restoreDeadline = calculateRestorationDeadline(now);

    const deleted: Resource = {
      ...existing,
      deletedAt: now.toISOString(),
      deletedBy,
      restoreDeadline: restoreDeadline.toISOString(),
      version: existing.version + 1,
      updatedAt: now.toISOString()
    };

    this.resources.set(resourceId, deleted);
    this.catalogVersion.advance();
    return deleted;
  }

  async restoreResource(resourceId: string, options: ResourceMutationOptions) {
    validatePrivilegedReason("resource.restore", options.reason);
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }

    assertExpectedVersion(existing, options);

    if (existing.deletedAt === null || existing.deletedAt === undefined) {
      throw new LumenError(
        "VALIDATION_FAILED",
        "Resource is not soft-deleted and cannot be restored."
      );
    }

    const restored: Resource = {
      ...existing,
      deletedAt: null,
      deletedBy: null,
      restoreDeadline: null,
      version: existing.version + 1,
      updatedAt: new Date().toISOString()
    };

    this.resources.set(resourceId, restored);
    this.catalogVersion.advance();
    return restored;
  }

  async listExpiredResources(limit: number) {
    const now = new Date();
    return [...this.resources.values()]
      .filter(
        (r) =>
          r.deletedAt !== null &&
          r.deletedAt !== undefined &&
          r.restoreDeadline !== null &&
          r.restoreDeadline !== undefined &&
          new Date(r.restoreDeadline) < now &&
          (r.purgedAt === null || r.purgedAt === undefined)
      )
      .sort((a, b) => {
        const deadlineCompare =
          new Date(a.restoreDeadline!).getTime() - new Date(b.restoreDeadline!).getTime();
        return deadlineCompare !== 0 ? deadlineCompare : a.id.localeCompare(b.id);
      })
      .slice(0, limit)
      .map((r) => ({ id: r.id, restoreDeadline: new Date(r.restoreDeadline!) }));
  }

  async purgeResource(resourceId: string) {
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      return; // Already purged or never existed
    }

    const now = new Date();
    const purged: Resource = {
      ...existing,
      purgedAt: now.toISOString(),
      deletedAt: null,
      deletedBy: null,
      restoreDeadline: null,
      updatedAt: now.toISOString()
    };

    // Tombstone catalog data
    const tombstoned: Resource = {
      ...purged,
      name: "[Purged]",
      description: "[Purged]",
      url: "https://removed/",
      displayUrl: "[Purged]",
      inputSchema: {},
      outputSchema: {},
      extensions: {}
    };

    this.resources.set(resourceId, tombstoned);
    this.catalogVersion.advance();
  }

  async bulkSetResourceStatus(input: BulkSetResourceStatusInput) {
    // Validate the whole batch and apply it in one synchronous section, with
    // no await between the checks and the writes, so no concurrent writer can
    // interleave: either every item commits or none does, mirroring the
    // Prisma store's single transaction.
    const existingById = new Map<string, Resource>();
    for (const resourceId of input.resourceIds) {
      const existing = this.resources.get(resourceId);
      if (existing !== undefined) {
        existingById.set(resourceId, existing);
      }
    }
    const conflicts = bulkResourceConflicts(input, existingById);
    if (conflicts.length > 0) {
      throw bulkResourceConflictError(conflicts);
    }

    const now = new Date().toISOString();
    const results: BulkResourceMutationItemResult[] = [];
    const changed: Resource[] = [];
    for (const resourceId of input.resourceIds) {
      const existing = existingById.get(resourceId)!;
      if (existing.status === input.status) {
        results.push({
          resourceId,
          outcome: "unchanged",
          status: existing.status,
          version: existing.version
        });
        continue;
      }
      const updated: Resource = {
        ...existing,
        status: input.status,
        version: existing.version + 1,
        updatedAt: now
      };
      this.resources.set(resourceId, updated);
      changed.push(updated);
      results.push({
        resourceId,
        outcome: "updated",
        status: updated.status,
        version: updated.version
      });
    }

    if (changed.length > 0) {
      this.catalogVersion.advance();
    }

    // Version rows are appended after the atomic section; each records the
    // status the batch committed, as a single-resource update would.
    for (const resource of changed) {
      await this.createVersion(resource, resourceToMetadata(resource));
    }
    return results;
  }

  async quarantineResource(resourceId: string, reasonCode: string) {
    return this.quarantineResourceSync(resourceId, reasonCode);
  }

  async releaseResourceQuarantine(resourceId: string) {
    return this.releaseResourceQuarantineSync(resourceId);
  }

  /**
   * Synchronous quarantine transition. The moderation appeal store calls
   * this inside its own critical section (no awaits between the appeal
   * check and the resource mutation), so concurrent decisions cannot
   * interleave in-process. The Prisma store enforces the same rule with a
   * conditional UPDATE inside a transaction.
   */
  quarantineResourceSync(resourceId: string, reasonCode: string): Resource {
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }
    assertQuarantinable(existing);
    const now = new Date().toISOString();
    const quarantined: Resource = {
      ...existing,
      status: "quarantined",
      statusBeforeQuarantine: existing.status,
      quarantineReasonCode: reasonCode,
      quarantinedAt: now,
      version: existing.version + 1,
      updatedAt: now
    };
    this.resources.set(resourceId, quarantined);
    this.catalogVersion.advance();
    return quarantined;
  }

  releaseResourceQuarantineSync(resourceId: string): Resource {
    const existing = this.resources.get(resourceId);
    if (existing === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }
    if (existing.status !== "quarantined") {
      throw new LumenError("CONFLICT", "Resource is not quarantined.", {
        details: { resourceId, status: existing.status }
      });
    }
    const now = new Date().toISOString();
    const released: Resource = {
      ...existing,
      status: restoredStatusAfterQuarantine(existing.statusBeforeQuarantine),
      statusBeforeQuarantine: null,
      quarantineReasonCode: null,
      quarantinedAt: null,
      version: existing.version + 1,
      updatedAt: now
    };
    this.resources.set(resourceId, released);
    this.catalogVersion.advance();
    return released;
  }

  /** Current stored resource, for synchronous moderation checks. */
  peekResource(resourceId: string): Resource | undefined {
    return this.resources.get(resourceId);
  }
}

export class ResourceService {
  private readonly schemaCache: CompiledSchemaCache;

  constructor(
    private readonly config: AppConfig,
    private readonly sellerService: SellerService,
    private readonly store: ResourceStore = new InMemoryResourceStore(),
    private readonly indexingQueue?: ResourceChangeQueue,
    private readonly auditLogService?: AuditLogService,
    private readonly fingerprintService?: ResourceFingerprintService,
    schemaCache?: CompiledSchemaCache
  ) {
    this.schemaCache = schemaCache ?? new CompiledSchemaCache(config?.catalog?.schemaCache ?? {});
  }

  /** Bounded hit/miss/rejection metrics for the compiled-schema cache. */
  schemaCacheMetrics() {
    return this.schemaCache.metrics();
  }

  async createResource(input: unknown, sellerContext?: { sellerId: string; auditable: boolean }) {
    const resource = normalizeResourceInput(
      createResourceSchema.parse(input),
      this.config,
      this.schemaCache
    );

    // Enforce seller ownership when seller context is provided (authenticated request)
    if (sellerContext?.auditable && resource.sellerId !== sellerContext.sellerId) {
      await this.auditLogService?.record({
        action: "resource.ownership_denied",
        actorType: "seller",
        actorId: sellerContext.sellerId,
        targetType: "resource",
        targetId: undefined,
        metadata: {
          reason: "Attempted to create resource for different seller",
          attemptedSellerId: resource.sellerId,
          actualSellerId: sellerContext.sellerId
        }
      });
      throw new LumenError("FORBIDDEN", "API key cannot create resources for another seller.");
    }

    const seller = await this.sellerService.getSeller(resource.sellerId);
    await this.sellerService.requireActiveSeller(resource.sellerId, "write");
    await this.sellerService.requireCurrentDomainVerification(resource.sellerId, "resource.create");
    assertSafeResourceTarget(resource.url, resource.type, resource.routeTemplate, seller.domain);
    const created = await this.store.createResource(resource);

    // Register fingerprint and detect duplicates
    const duplicates = await this.fingerprintService?.registerResourceFingerprint({
      resourceId: created.id,
      sellerId: created.sellerId,
      url: created.url,
      network: created.network,
      assetCode: created.assetCode,
      assetIssuer: created.assetIssuer,
      amount: created.amount,
      payTo: created.payTo
    });

    // Log detected duplicates for moderation
    if (duplicates && duplicates.collisions.length > 0) {
      await this.auditLogService?.record({
        action: "resource.duplicate_detected",
        actorType: "system",
        actorId: "fingerprinting",
        targetType: "resource",
        targetId: created.id,
        metadata: {
          fingerprintHash: duplicates.fingerprint.hash,
          collidingResourceIds: duplicates.collisions
        }
      });
    }

    await this.queueLatestVersion(created.id);
    return created;
  }

  async listResources(input: unknown) {
    const filters = listResourcesSchema.parse(input);
    return this.store.listResources(filters);
  }

  async getResource(resourceId: string) {
    const resource = await this.store.getResource(resourceId);

    if (resource === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }

    return resource;
  }

  async updateResource(
    resourceId: string,
    input: unknown,
    sellerContext?: { sellerId: string; auditable: boolean },
    options?: ResourceMutationServiceOptions
  ) {
    const patch = updateResourceSchema.parse(input);
    const existing = await this.getResource(resourceId);

    // Enforce seller ownership when seller context is provided (authenticated request)
    if (sellerContext?.auditable && existing.sellerId !== sellerContext.sellerId) {
      await this.auditLogService?.record({
        action: "resource.ownership_denied",
        actorType: "seller",
        actorId: sellerContext.sellerId,
        targetType: "resource",
        targetId: resourceId,
        metadata: {
          reason: "Attempted to update resource owned by different seller",
          attemptedOperation: "update",
          actualOwnerId: existing.sellerId
        }
      });
      throw new LumenError("FORBIDDEN", "API key does not own this resource.");
    }

    // Moderation state is reviewer-owned: a quarantined resource cannot be
    // edited (or republished) by its seller, and no update may move a
    // resource into quarantine. Only an accepted appeal releases it.
    if (existing.status === "quarantined" || patch.status === "quarantined") {
      throw new LumenError(
        "FORBIDDEN",
        "Quarantined resources cannot be updated; submit a moderation appeal instead.",
        { details: { resourceId, status: existing.status } }
      );
    }
    // Fail closed: no valid reason code, no mutation.
    const reason = validatePrivilegedReason("resource.update", options?.reason ?? patch);
    const expectedVersion = resolveExpectedVersion(options?.expectedVersion, patch.version);
    const normalized = normalizeResourceInput(
      mergeResourcePatch(existing, patch),
      this.config,
      this.schemaCache
    );

    const seller = await this.sellerService.getSeller(existing.sellerId);
    await this.sellerService.requireActiveSeller(existing.sellerId, "write");
    await this.sellerService.requireCurrentDomainVerification(existing.sellerId, "resource.update");
    assertSafeResourceTarget(
      normalized.url,
      normalized.type,
      normalized.routeTemplate,
      seller.domain
    );
    const updated = await this.store.updateResource(resourceId, normalized, {
      expectedVersion,
      reason,
      actor: mutationActor(sellerContext)
    });
    await this.recordPrivilegedAudit("resource.update", resourceId, sellerContext, reason);
    await this.queueLatestVersion(updated.id);
    return updated;
  }

  /**
   * Apply one bounded status change to multiple resources the calling seller
   * owns, all-or-nothing. Unlike the single-resource mutations, a seller
   * identity is mandatory here: without one, ownership of the batch cannot
   * be established, so the request fails closed instead of falling back to
   * the unauthenticated testnet behaviour. The store validates ownership,
   * eligibility, and pinned versions for the whole batch inside its
   * transaction before committing any item; a rejected batch changes
   * nothing and reports structured per-item conflicts that never reveal
   * another seller's resources.
   */
  async bulkMutateResources(
    input: unknown,
    sellerContext?: { sellerId: string; auditable: boolean }
  ): Promise<BulkResourceMutationResult> {
    if (sellerContext?.auditable !== true) {
      throw new LumenError(
        "UNAUTHORIZED",
        "A seller API key is required for bulk resource mutations."
      );
    }
    const request = bulkResourceMutationSchema.parse(input);
    const normalized = normalizeBulkResourceIds(request.resourceIds);
    const expectedVersions = request.expectedVersions ?? {};
    const unknownVersionIds = Object.keys(expectedVersions)
      .filter((resourceId) => !normalized.resourceIds.includes(resourceId))
      .sort((left, right) => left.localeCompare(right));
    if (unknownVersionIds.length > 0) {
      throw new LumenError(
        "VALIDATION_FAILED",
        "expectedVersions must only pin versions for identifiers in resourceIds.",
        { details: { resourceIds: unknownVersionIds } }
      );
    }

    await this.sellerService.requireActiveSeller(sellerContext.sellerId, "write");

    let results: BulkResourceMutationItemResult[];
    try {
      results = await this.store.bulkSetResourceStatus({
        sellerId: sellerContext.sellerId,
        resourceIds: normalized.resourceIds,
        status: request.mutation.status,
        expectedVersions
      });
    } catch (error) {
      if (error instanceof LumenError && error.code === "CONFLICT") {
        await this.auditLogService?.record({
          action: "resource.bulk_mutation_rejected",
          actorType: "seller",
          actorId: sellerContext.sellerId,
          targetType: "resource",
          targetId: undefined,
          metadata: {
            status: request.mutation.status,
            resourceIds: normalized.resourceIds,
            conflicts: error.details?.conflicts ?? []
          }
        });
      }
      throw error;
    }

    // Search indexing follows the same durable path as a single-resource
    // update: the store marks each changed resource's search document stale
    // inside its transaction, and the new version is queued for indexing
    // here. Unchanged resources keep their version and are not requeued.
    for (const result of results) {
      if (result.outcome === "updated") {
        await this.queueLatestVersion(result.resourceId);
      }
    }

    await this.auditLogService?.record({
      action: "resource.bulk_status_update",
      actorType: "seller",
      actorId: sellerContext.sellerId,
      targetType: "resource",
      targetId: undefined,
      metadata: {
        status: request.mutation.status,
        resourceIds: normalized.resourceIds,
        updated: results.filter((result) => result.outcome === "updated").length,
        unchanged: results.filter((result) => result.outcome === "unchanged").length,
        duplicatesRemoved: normalized.duplicatesRemoved
      }
    });

    return {
      mutation: request.mutation,
      results,
      duplicatesRemoved: normalized.duplicatesRemoved
    };
  }

  async deleteResource(
    resourceId: string,
    sellerContext?: { sellerId: string; auditable: boolean },
    options?: ResourceMutationServiceOptions
  ) {
    const existing = await this.getResource(resourceId);

    // Enforce seller ownership when seller context is provided (authenticated request)
    if (sellerContext?.auditable && existing.sellerId !== sellerContext.sellerId) {
      await this.auditLogService?.record({
        action: "resource.ownership_denied",
        actorType: "seller",
        actorId: sellerContext.sellerId,
        targetType: "resource",
        targetId: resourceId,
        metadata: {
          reason: "Attempted to delete resource owned by different seller",
          attemptedOperation: "delete",
          actualOwnerId: existing.sellerId
        }
      });
      throw new LumenError("FORBIDDEN", "API key does not own this resource.");
    }

    const reason = validatePrivilegedReason("resource.soft_delete", options?.reason);
    const expectedVersion = resolveExpectedVersion(options?.expectedVersion, undefined);
    const deleterId = sellerContext?.sellerId ?? "unknown";

    const softDeleted = await this.store.softDeleteResource(resourceId, deleterId, {
      expectedVersion,
      reason,
      actor: mutationActor(sellerContext)
    });

    await this.auditLogService?.record({
      action: "resource.soft_delete",
      actorType: sellerContext === undefined ? "system" : "seller",
      actorId: deleterId,
      targetType: "resource",
      targetId: resourceId,
      metadata: {
        reasonCode: reason.reasonCode,
        reasonNote: reason.reasonNote,
        restoreDeadline: softDeleted.restoreDeadline
      }
    });

    return softDeleted;
  }

  async restoreResource(
    resourceId: string,
    sellerContext?: { sellerId: string; auditable: boolean },
    options?: ResourceMutationServiceOptions
  ) {
    const existing = await this.getResource(resourceId);

    // Enforce seller ownership
    if (sellerContext?.auditable && existing.sellerId !== sellerContext.sellerId) {
      await this.auditLogService?.record({
        action: "resource.ownership_denied",
        actorType: "seller",
        actorId: sellerContext.sellerId,
        targetType: "resource",
        targetId: resourceId,
        metadata: {
          reason: "Attempted to restore resource owned by different seller",
          attemptedOperation: "restore",
          actualOwnerId: existing.sellerId
        }
      });
      throw new LumenError("FORBIDDEN", "API key does not own this resource.");
    }

    const reason = validatePrivilegedReason("resource.restore", options?.reason);

    // Verify resource is soft-deleted
    if (existing.deletedAt === null || existing.deletedAt === undefined) {
      throw new LumenError(
        "VALIDATION_FAILED",
        "Resource is not soft-deleted and cannot be restored."
      );
    }

    // Check if already purged
    if (existing.purgedAt !== null && existing.purgedAt !== undefined) {
      throw new LumenError(
        "RESOURCE_PURGED",
        "Resource has been permanently purged and cannot be restored."
      );
    }

    // Check restoration window
    const { isWithinRestorationWindow } = await import("@lumenbazaar/shared");
    if (
      !isWithinRestorationWindow(
        existing.restoreDeadline ? new Date(existing.restoreDeadline) : null
      )
    ) {
      throw new LumenError(
        "RESTORE_WINDOW_EXPIRED",
        "Restoration window has expired. Resource can no longer be restored."
      );
    }

    const expectedVersion = resolveExpectedVersion(options?.expectedVersion, undefined);
    const restored = await this.store.restoreResource(resourceId, {
      expectedVersion,
      reason,
      actor: mutationActor(sellerContext)
    });

    await this.auditLogService?.record({
      action: "resource.restore",
      actorType: sellerContext === undefined ? "system" : "seller",
      actorId: sellerContext?.sellerId ?? "internal",
      targetType: "resource",
      targetId: resourceId,
      metadata: {
        reasonCode: reason.reasonCode,
        reasonNote: reason.reasonNote,
        restoredAt: new Date().toISOString()
      }
    });

    return restored;
  }

  async listResourceVersions(resourceId: string) {
    await this.getResource(resourceId);
    return this.store.listVersions(resourceId);
  }

  async getResourceVersion(resourceId: string, version: number) {
    await this.getResource(resourceId);
    const found = await this.store.getVersion(resourceId, version);
    if (found === undefined) {
      throw new LumenError("RESOURCE_VERSION_NOT_FOUND", "Resource version was not found.");
    }
    return found;
  }

  /**
   * Roll back a resource to a historical version. The historical version is
   * never modified; rollback creates a new immutable version containing the
   * restored data and queues it for reindexing.
   */
  async rollbackResource(
    resourceId: string,
    targetVersion: number,
    sellerContext?: { sellerId: string; auditable: boolean },
    options?: ResourceMutationServiceOptions
  ) {
    const existing = await this.getResource(resourceId);

    // Enforce seller ownership when seller context is provided (authenticated request)
    if (sellerContext?.auditable && existing.sellerId !== sellerContext.sellerId) {
      await this.auditLogService?.record({
        action: "resource.ownership_denied",
        actorType: "seller",
        actorId: sellerContext.sellerId,
        targetType: "resource",
        targetId: resourceId,
        metadata: {
          reason: "Attempted to rollback resource owned by different seller",
          attemptedOperation: "rollback",
          targetVersion: targetVersion,
          actualOwnerId: existing.sellerId
        }
      });
      throw new LumenError("FORBIDDEN", "API key does not own this resource.");
    }

    // Rollback would restore a pre-quarantine status, bypassing moderation.
    if (existing.status === "quarantined") {
      throw new LumenError(
        "FORBIDDEN",
        "Quarantined resources cannot be rolled back; submit a moderation appeal instead.",
        { details: { resourceId, status: existing.status } }
      );
    }

    const reason = validatePrivilegedReason("resource.rollback", options?.reason);
    await this.sellerService.requireActiveSeller(existing.sellerId, "write");
    await this.sellerService.requireCurrentDomainVerification(
      existing.sellerId,
      "resource.rollback"
    );

    const expectedVersion = resolveExpectedVersion(options?.expectedVersion, undefined);

    const target = await this.store.getVersion(resourceId, targetVersion);
    if (target === undefined) {
      throw new LumenError("RESOURCE_VERSION_NOT_FOUND", "Resource version was not found.");
    }

    const latest = await this.store.getLatestVersion(resourceId);
    if (latest === undefined || target.version >= latest.version) {
      throw new LumenError("CONFLICT", "Can only roll back to an older historical version.");
    }

    const metadata: JsonObject = {
      ...target.metadata,
      rolledBackFromVersion: target.version,
      rolledBackAt: new Date().toISOString()
    };

    const { resource, version } = await this.store.rollbackResource(
      resourceId,
      target.metadata as unknown as UpdateResourceInput,
      metadata,
      { expectedVersion, reason, actor: mutationActor(sellerContext) }
    );
    await this.recordPrivilegedAudit("resource.rollback", resourceId, sellerContext, reason, {
      targetVersion
    });
    await this.queueLatestVersion(resource.id);
    return { resource, version };
  }

  getStore() {
    return this.store;
  }

  /** Expose safe reason metadata (code + redacted note) on the audit log. */
  private async recordPrivilegedAudit(
    action: "resource.update" | "resource.rollback",
    resourceId: string,
    sellerContext: { sellerId: string; auditable: boolean } | undefined,
    reason: PrivilegedReason,
    extra: Record<string, unknown> = {}
  ) {
    await this.auditLogService?.record({
      action,
      actorType: sellerContext === undefined ? "system" : "seller",
      actorId: sellerContext?.sellerId ?? "internal",
      targetType: "resource",
      targetId: resourceId,
      metadata: { reasonCode: reason.reasonCode, reasonNote: reason.reasonNote, ...extra }
    });
  }

  private async queueLatestVersion(resourceId: string) {
    const version = await this.store.getLatestVersion(resourceId);
    if (version !== undefined) {
      await this.indexingQueue?.addResourceIndexingJob({
        name: "resource.index",
        resourceId,
        versionId: version.id
      });
    }
  }
}

function mutationActor(sellerContext: { sellerId: string } | undefined) {
  return sellerContext === undefined
    ? { actorId: "internal", actorType: "system" as const }
    : { actorId: sellerContext.sellerId, actorType: "seller" as const };
}

function normalizeResourceInput<T extends CreateResourceInput | (Resource & UpdateResourceInput)>(
  input: T,
  config: AppConfig,
  schemaCache: CompiledSchemaCache
): T {
  assertStellarPublicKey(input.payTo, "payTo");
  if (input.type === "mcp") {
    validateMcpRouteTemplate(input.routeTemplate);
  } else {
    validateRouteTemplate(input.routeTemplate, input.inputSchema as JsonObject);
  }
  // Validated before caching and reused only for the identical canonical
  // revision; invalid schemas throw and are never retained.
  schemaCache.compile(input.inputSchema, "Input schema");
  schemaCache.compile(input.outputSchema, "Output schema");
  assertCatalogJsonSafe(input.extensions as JsonObject, "Resource extensions", 32 * 1024);
  const amount = normalizeExactAmount(input.amount);
  const assetCode = input.assetCode.toUpperCase();
  requireSupportedAsset(config, input.network, assetCode, input.assetIssuer);

  return {
    ...input,
    url: canonicalResourceUrl(input.url),
    displayUrl: input.displayUrl ?? input.url,
    amount,
    assetCode
  };
}

export function resourceMatchesFilters(resource: Resource, filters: ListResourceFilters) {
  return (
    (filters.sellerId === undefined || resource.sellerId === filters.sellerId) &&
    (filters.status === undefined || resource.status === filters.status) &&
    (filters.network === undefined || resource.network === filters.network) &&
    (filters.asset === undefined || resource.assetCode === filters.asset.toUpperCase()) &&
    (filters.type === undefined || resource.type === filters.type) &&
    (filters.minPrice === undefined ||
      compareExactAmounts(resource.amount, filters.minPrice) >= 0) &&
    (filters.maxPrice === undefined ||
      compareExactAmounts(resource.amount, filters.maxPrice) <= 0) &&
    (filters.extension === undefined ||
      Boolean(resource.extensions[filters.extension as keyof typeof resource.extensions]))
  );
}

export function assertSafeResourceTarget(
  urlValue: string,
  resourceType: Resource["type"],
  routeTemplate: string,
  sellerDomain: string
) {
  const url = new URL(urlValue);
  const hostname = url.hostname.toLowerCase();
  const normalizedDomain = sellerDomain.toLowerCase();
  if (url.protocol !== "https:") {
    throw new LumenError("CATALOG_VALIDATION_FAILED", "Resource URL must use HTTPS.");
  }
  if (
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new LumenError(
      "CATALOG_VALIDATION_FAILED",
      "Resource URL must not contain credentials, query parameters, or fragments."
    );
  }
  if (
    isIP(hostname) !== 0 ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    !(hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`))
  ) {
    throw new LumenError(
      "CATALOG_VALIDATION_FAILED",
      "Resource URL must use the verified seller domain and cannot target a local address."
    );
  }
  const pathSegments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (resourceType === "mcp") {
    const toolName = routeTemplate.split("/").at(-1);
    if (toolName === undefined || pathSegments.at(-1) !== toolName) {
      throw new LumenError(
        "ROUTE_TEMPLATE_INVALID",
        "MCP resource URL must end with the declared tool name."
      );
    }
    return;
  }

  const templateSegments = routeTemplate.split("/").filter(Boolean);
  const matches =
    templateSegments.length === pathSegments.length &&
    templateSegments.every((segment, index) => {
      const value = pathSegments[index];
      return /^\{[A-Za-z][A-Za-z0-9_]*\}$/u.test(segment)
        ? value !== undefined && value.length > 0
        : segment === value;
    });
  if (!matches) {
    throw new LumenError(
      "ROUTE_TEMPLATE_INVALID",
      "Resource URL path must match the declared route template."
    );
  }
}

function validateMcpRouteTemplate(routeTemplate: string) {
  if (!/^mcp:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_-]+$/u.test(routeTemplate)) {
    throw new LumenError(
      "ROUTE_TEMPLATE_INVALID",
      "MCP route template must use mcp://server/tool format."
    );
  }
}

export function assertCatalogJsonSafe(value: JsonObject, label: string, maxBytes: number) {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > maxBytes) {
    throw new LumenError("CATALOG_VALIDATION_FAILED", `${label} exceeds ${maxBytes} bytes.`);
  }

  let nodes = 0;
  const visit = (current: unknown, depth: number): void => {
    nodes += 1;
    if (depth > 12 || nodes > 2_000) {
      throw new LumenError(
        "CATALOG_VALIDATION_FAILED",
        `${label} exceeds catalog complexity limits.`
      );
    }
    if (Array.isArray(current)) {
      current.forEach((entry) => visit(entry, depth + 1));
    } else if (typeof current === "object" && current !== null) {
      Object.values(current).forEach((entry) => visit(entry, depth + 1));
    }
  };
  visit(value, 0);
}

/**
 * Resolve the optimistic-concurrency precondition for a resource mutation.
 * The `If-Match` header wins over the `version` body field when both are
 * sent. A mutation without any precondition is rejected: silent overwrites
 * of a newer version are exactly what issue #102 removes.
 */
export function resolveExpectedVersion(
  headerVersion: number | undefined,
  bodyVersion: number | undefined
): number {
  const expectedVersion = headerVersion ?? bodyVersion;
  if (expectedVersion === undefined) {
    throw new LumenError(
      "VALIDATION_FAILED",
      'An expected resource version is required. Send the version you read in the If-Match header (for example: If-Match: "3") or as the version field of the request body.'
    );
  }
  return expectedVersion;
}

/**
 * Compare-and-swap guard shared by the in-memory store: reject a stale
 * write with a typed conflict carrying both versions so the caller can
 * re-read and retry.
 */
export function assertExpectedVersion(
  existing: Resource,
  options: ResourceMutationOptions | undefined
): void {
  const expectedVersion = options?.expectedVersion;
  if (expectedVersion === undefined) {
    throw new LumenError(
      "VALIDATION_FAILED",
      "An expected resource version is required for this mutation."
    );
  }
  if (expectedVersion !== existing.version) {
    throw new LumenError("RESOURCE_VERSION_CONFLICT", "Resource was modified by another writer.", {
      details: { expectedVersion, currentVersion: existing.version, resourceId: existing.id }
    });
  }
}

function mergeResourcePatch(existing: Resource, patch: UpdateResourceInput): Resource {
  return {
    ...existing,
    type: patch.type ?? existing.type,
    name: patch.name ?? existing.name,
    description: patch.description ?? existing.description,
    url: patch.url ?? existing.url,
    displayUrl: patch.url ?? existing.displayUrl ?? existing.url,
    routeTemplate: patch.routeTemplate ?? existing.routeTemplate,
    network: patch.network ?? existing.network,
    payTo: patch.payTo ?? existing.payTo,
    assetCode: patch.assetCode ?? existing.assetCode,
    assetIssuer: patch.assetIssuer ?? existing.assetIssuer,
    amount: patch.amount ?? existing.amount,
    inputSchema: (patch.inputSchema ?? existing.inputSchema) as JsonObject,
    outputSchema: (patch.outputSchema ?? existing.outputSchema) as JsonObject,
    extensions: (patch.extensions ?? existing.extensions) as JsonObject,
    status: patch.status ?? existing.status
  };
}

export function resourceToMetadata(resource: Resource): JsonObject {
  return {
    type: resource.type,
    name: resource.name,
    description: resource.description,
    url: resource.url,
    routeTemplate: resource.routeTemplate,
    network: resource.network,
    payTo: resource.payTo,
    assetCode: resource.assetCode,
    assetIssuer: resource.assetIssuer,
    amount: resource.amount,
    inputSchema: resource.inputSchema,
    outputSchema: resource.outputSchema,
    extensions: resource.extensions,
    status: resource.status
  };
}

/** Fail closed: only a live, non-quarantined resource can be quarantined. */
export function assertQuarantinable(resource: Resource): void {
  if (resource.status === "quarantined") {
    throw new LumenError("CONFLICT", "Resource is already quarantined.", {
      details: { resourceId: resource.id, status: resource.status }
    });
  }
  if (
    (resource.deletedAt !== null && resource.deletedAt !== undefined) ||
    (resource.purgedAt !== null && resource.purgedAt !== undefined)
  ) {
    throw new LumenError("CONFLICT", "A deleted resource cannot be quarantined.", {
      details: { resourceId: resource.id }
    });
  }
}

/**
 * Status an accepted appeal restores. Anything unrecognized (including a
 * missing or itself-quarantined prior status) fails closed to `inactive`
 * so an appeal can never publish more than was there before quarantine.
 */
export function restoredStatusAfterQuarantine(
  prior: string | null | undefined
): "draft" | "active" | "inactive" {
  return prior === "draft" || prior === "active" || prior === "inactive" ? prior : "inactive";
}
