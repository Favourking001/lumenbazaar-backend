import { Prisma, PrismaClient } from "@prisma/client";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

import {
  canonicalResourceUrl,
  appendPrivilegedAudit,
  decodeCursor,
  encodeCursor,
  getTraceparent,
  isSupportedNetwork,
  LumenError,
  normalizeLimit,
  validatePrivilegedReason,
  writeOutboxEvent,
  type AppConfig,
  type CatalogEvent,
  type JsonObject,
  type PaymentRequirement,
  type Resource,
  type ResourceSchema,
  type ResourceVersion,
  type SearchDocument,
  type PrivilegedReasonInput,
  type Seller,
  type SellerApiKey,
  type SellerApiKeyScope,
  type SellerDomain,
  type SellerStatus
} from "@lumenbazaar/shared";

import {
  InMemoryCatalogEventStore,
  InMemoryResourceIndexingQueue,
  type CatalogEventStore,
  type ResourceIndexingJob,
  type ResourceIndexingQueue
} from "./cataloging.js";
import {
  InMemoryCatalogVersion,
  InMemoryDiscoveryCacheStore,
  RedisDiscoveryCacheStore,
  type DiscoveryCacheStore
} from "./discoveryCache.js";
import {
  InMemoryModerationAppealStore,
  OPEN_APPEAL_STATUSES,
  assertValidAppealTransition,
  invalidAppealTransition,
  type AppealStatus,
  type DecisionReasonCode,
  type ModerationAppeal,
  type ModerationAppealStore,
  type ModerationAppealTransition,
  type QuarantineReasonCode,
  type SubmitAppealInput,
  type TransitionAppealInput
} from "./moderationAppeals.js";
import {
  bulkResourceConflictError,
  bulkResourceConflicts,
  InMemoryResourceStore,
  assertQuarantinable,
  resourceMatchesFilters,
  resourceToMetadata,
  restoredStatusAfterQuarantine,
  type BulkSetResourceStatusInput,
  type CreateResourceInput,
  type ListResourceFilters,
  type ResourceMutationOptions,
  type ResourceStore,
  type UpdateResourceInput
} from "./resources.js";
import { InMemorySearchDocumentStore, type SearchDocumentStore } from "./search.js";
import {
  InMemorySellerApiKeyStore,
  type SellerApiKeyRecord,
  type SellerApiKeyStore
} from "./sellerApiKeys.js";
import {
  InMemorySellerStore,
  type CreateSellerInput,
  type DomainVerificationIssuance,
  type SellerStore
} from "./sellers.js";

export class PrismaSellerStore implements SellerStore {
  constructor(private readonly db: PrismaClient) {}

  async createSeller(input: CreateSellerInput) {
    try {
      return mapSeller(await this.db.seller.create({ data: input }));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new LumenError("VALIDATION_FAILED", "Seller wallet address already exists.");
      }
      throw error;
    }
  }

  async getSeller(sellerId: string) {
    const row = await this.db.seller.findUnique({ where: { id: sellerId } });
    return row === null ? undefined : mapSeller(row);
  }

  async findSellerByWallet(walletAddress: string) {
    const row = await this.db.seller.findUnique({ where: { walletAddress } });
    return row === null ? undefined : mapSeller(row);
  }

  async getDomainVerification(sellerId: string, domain: string) {
    const row = await this.db.sellerDomain.findUnique({
      where: { sellerId_domain: { sellerId, domain } }
    });
    return row === null ? undefined : mapSellerDomain(row);
  }

  async rotateDomainChallenge(
    sellerId: string,
    domain: string,
    method: SellerDomain["verificationMethod"],
    challengeToken: string,
    issuedAt: string
  ) {
    const issued = new Date(issuedAt);
    return this.db.$transaction(async (tx) => {
      const existing = await tx.sellerDomain.findUnique({
        where: { sellerId_domain: { sellerId, domain } }
      });
      const renewalPendingAt = existing?.verifiedAt ? issued : null;
      return mapSellerDomain(
        await tx.sellerDomain.upsert({
          where: { sellerId_domain: { sellerId, domain } },
          create: {
            sellerId,
            domain,
            verificationMethod: method,
            challengeToken,
            challengeIssuedAt: issued,
            renewalPendingAt
          },
          // Rotating replaces the token, invalidating every prior
          // challenge; identity and evidence timestamps are preserved.
          update: {
            verificationMethod: method,
            challengeToken,
            challengeIssuedAt: issued,
            renewalPendingAt
          }
        })
      );
    });
  }

  async markDomainVerified(sellerId: string, domain: string, issuance: DomainVerificationIssuance) {
    const verifiedAt = new Date(issuance.verifiedAt);
    const verificationExpiresAt = new Date(issuance.verificationExpiresAt);
    return this.db.$transaction(async (tx) => {
      const seller = await tx.seller.update({
        where: { id: sellerId, domain },
        data: { domainVerifiedAt: verifiedAt, domainVerificationExpiresAt: verificationExpiresAt }
      });
      await tx.sellerDomain.updateMany({
        where: { sellerId, domain },
        data: {
          verifiedAt,
          verificationExpiresAt,
          renewalPendingAt: null,
          // Consume the satisfied challenge so its evidence cannot replay.
          challengeToken: issuance.nextChallengeToken,
          challengeIssuedAt: verifiedAt
        }
      });
      return mapSeller(seller);
    });
  }

  async setSellerStatus(
    sellerId: string,
    status: SellerStatus,
    reasonInput: PrivilegedReasonInput
  ) {
    const operation = status === "suspended" ? "seller.suspend" : "seller.reinstate";
    const reason = validatePrivilegedReason(operation, reasonInput);
    // Suspension/reinstatement changes what discovery may return, so the
    // catalog version advances in the same transaction: a failed status
    // change cannot invalidate (or fail to invalidate) discovery entries.
    return this.db.$transaction(async (tx) => {
      const seller = mapSeller(
        await tx.seller.update({
          where: { id: sellerId },
          data:
            status === "suspended"
              ? { status, suspendedAt: new Date(), suspensionReason: reason.reasonCode }
              : { status, suspendedAt: null, suspensionReason: null }
        })
      );
      await appendPrivilegedAudit(
        tx,
        operation,
        sellerId,
        { actorId: "internal", actorType: "system", reason },
        "seller"
      );
      await advanceCatalogVersion(tx);
      return seller;
    });
  }
}

export class PrismaResourceStore implements ResourceStore {
  constructor(private readonly db: PrismaClient) {}

  async getCatalogVersion() {
    const row = await this.db.catalogVersion.findUnique({ where: { id: catalogVersionRowId } });
    if (row === null) {
      // Row is seeded by migration; before the first searchable change the
      // version is 0 and the first advance creates the row at 1.
      return 0;
    }
    const version = Number(row.version);
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error("Stored catalog version is not a safe non-negative integer.");
    }
    return version;
  }

  async createResource(input: CreateResourceInput) {
    return runTransactionWithRetry(this.db, { operation: "resource.create" }, async (tx) => {
      const resource = mapResource(await tx.resource.create({ data: resourceCreateData(input) }));
      await tx.resourceVersion.create({
        data: { resourceId: resource.id, version: 1, metadata: json(resourceToMetadata(resource)) }
      });
      await tx.resourceSchema.create({ data: resourceSchemaData(resource) });
      await tx.paymentRequirement.create({ data: paymentRequirementData(resource) });
      await advanceCatalogVersion(tx);
      return resource;
    });
  }

  async getResource(resourceId: string) {
    const row = await this.db.resource.findUnique({ where: { id: resourceId } });
    return row === null ? undefined : mapResource(row);
  }

  async updateResource(
    resourceId: string,
    input: UpdateResourceInput,
    options: ResourceMutationOptions
  ) {
    const reason = validatePrivilegedReason("resource.update", options.reason);
    return runTransactionWithRetry(this.db, { operation: "resource.update" }, async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      assertPrismaExpectedVersion(current.version, resourceId, options);

      // Atomic compare-and-swap: the version predicate and the increment are
      // a single conditional UPDATE, so two concurrent writers with the same
      // expected version cannot both succeed — exactly one row matches.
      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: options.expectedVersion },
        data: { ...resourceUpdateData(input), version: { increment: 1 } }
      });
      if (matched.count === 0) {
        const fresh = await tx.resource.findUnique({ where: { id: resourceId } });
        throw new LumenError(
          "RESOURCE_VERSION_CONFLICT",
          "Resource was modified by another writer.",
          {
            details: {
              expectedVersion: options.expectedVersion,
              currentVersion: fresh?.version ?? current.version,
              resourceId
            }
          }
        );
      }
      const resource = mapResource(
        await tx.resource.findUniqueOrThrow({ where: { id: resourceId } })
      );
      await tx.resourceVersion.create({
        data: {
          resourceId,
          version: resource.version,
          metadata: json(resourceToMetadata(resource))
        }
      });
      await tx.resourceSchema.create({ data: resourceSchemaData(resource) });
      await tx.paymentRequirement.create({ data: paymentRequirementData(resource) });
      await tx.searchDocument.updateMany({
        where: { resourceId },
        data: { stale: true }
      });
      await appendPrivilegedAudit(tx, "resource.update", resourceId, {
        actorId: options.actor?.actorId ?? "internal",
        actorType: options.actor?.actorType ?? "system",
        reason
      });
      await advanceCatalogVersion(tx);
      return resource;
    });
  }

  async listResources(filters: ListResourceFilters) {
    const resources = (
      await this.db.resource.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
    )
      .map(mapResource)
      .filter((resource) => resourceMatchesFilters(resource, filters));
    const limit = normalizeLimit(filters.limit);
    const cursor = decodeCursor(filters.cursor);
    const startIndex =
      cursor === undefined ? 0 : resources.findIndex((resource) => resource.id === cursor.id) + 1;
    const page = resources.slice(Math.max(startIndex, 0), Math.max(startIndex, 0) + limit);
    const last = page.at(-1);
    return {
      resources: page,
      nextCursor:
        last === undefined || startIndex + limit >= resources.length
          ? null
          : encodeCursor({ id: last.id, createdAt: last.createdAt })
    };
  }

  async createVersion(resource: Resource, metadata: JsonObject) {
    const latest = await this.db.resourceVersion.aggregate({
      where: { resourceId: resource.id },
      _max: { version: true }
    });
    return mapResourceVersion(
      await this.db.resourceVersion.create({
        data: {
          resourceId: resource.id,
          version: (latest._max.version ?? 0) + 1,
          metadata: json(metadata)
        }
      })
    );
  }

  async getLatestVersion(resourceId: string) {
    const row = await this.db.resourceVersion.findFirst({
      where: { resourceId },
      orderBy: { version: "desc" }
    });
    return row === null ? undefined : mapResourceVersion(row);
  }

  async getVersion(resourceId: string, version: number) {
    const row = await this.db.resourceVersion.findFirst({
      where: { resourceId, version }
    });
    return row === null ? undefined : mapResourceVersion(row);
  }

  async listVersions(resourceId: string) {
    const rows = await this.db.resourceVersion.findMany({
      where: { resourceId },
      orderBy: { version: "asc" }
    });
    return rows.map(mapResourceVersion);
  }

  async rollbackResource(
    resourceId: string,
    patch: UpdateResourceInput,
    metadata: JsonObject,
    options: ResourceMutationOptions
  ) {
    const reason = validatePrivilegedReason("resource.rollback", options.reason);
    return runTransactionWithRetry(this.db, { operation: "resource.rollback" }, async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      assertPrismaExpectedVersion(current.version, resourceId, options);

      // Atomic compare-and-swap, as in updateResource.
      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: options.expectedVersion },
        data: { ...resourceUpdateData(patch), version: { increment: 1 } }
      });
      if (matched.count === 0) {
        const fresh = await tx.resource.findUnique({ where: { id: resourceId } });
        throw new LumenError(
          "RESOURCE_VERSION_CONFLICT",
          "Resource was modified by another writer.",
          {
            details: {
              expectedVersion: options.expectedVersion,
              currentVersion: fresh?.version ?? current.version,
              resourceId
            }
          }
        );
      }
      const resource = mapResource(
        await tx.resource.findUniqueOrThrow({ where: { id: resourceId } })
      );
      const version = mapResourceVersion(
        await tx.resourceVersion.create({
          data: {
            resourceId,
            version: resource.version,
            metadata: json(metadata)
          }
        })
      );
      await tx.resourceSchema.create({ data: resourceSchemaData(resource) });
      await tx.paymentRequirement.create({ data: paymentRequirementData(resource) });
      await tx.searchDocument.updateMany({
        where: { resourceId },
        data: { stale: true }
      });
      await appendPrivilegedAudit(tx, "resource.rollback", resourceId, {
        actorId: options.actor?.actorId ?? "internal",
        actorType: options.actor?.actorType ?? "system",
        reason
      });
      await advanceCatalogVersion(tx);
      return { resource, version };
    });
  }

  async createSchema(resource: Resource) {
    return mapResourceSchema(
      await this.db.resourceSchema.create({ data: resourceSchemaData(resource) })
    );
  }

  async createPaymentRequirement(resource: Resource) {
    return mapPaymentRequirement(
      await this.db.paymentRequirement.create({ data: paymentRequirementData(resource) })
    );
  }

  async softDeleteResource(
    resourceId: string,
    deletedBy: string,
    options: ResourceMutationOptions
  ) {
    const reason = validatePrivilegedReason("resource.soft_delete", options.reason);
    return runTransactionWithRetry(this.db, { operation: "resource.soft_delete" }, async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      assertPrismaExpectedVersion(current.version, resourceId, options);

      const { calculateRestorationDeadline } = await import("@lumenbazaar/shared");
      const now = new Date();
      const restoreDeadline = calculateRestorationDeadline(now);

      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: options.expectedVersion },
        data: {
          deletedAt: now,
          deletedBy,
          restoreDeadline,
          version: { increment: 1 }
        }
      });

      if (matched.count === 0) {
        const fresh = await tx.resource.findUnique({ where: { id: resourceId } });
        throw new LumenError(
          "RESOURCE_VERSION_CONFLICT",
          "Resource was modified by another writer.",
          {
            details: {
              expectedVersion: options.expectedVersion,
              currentVersion: fresh?.version ?? current.version,
              resourceId
            }
          }
        );
      }

      const resource = mapResource(
        await tx.resource.findUniqueOrThrow({ where: { id: resourceId } })
      );
      await appendPrivilegedAudit(tx, "resource.soft_delete", resourceId, {
        actorId: options.actor?.actorId ?? deletedBy,
        actorType: options.actor?.actorType ?? "system",
        reason
      });
      await advanceCatalogVersion(tx);
      return resource;
    });
  }

  async restoreResource(resourceId: string, options: ResourceMutationOptions) {
    const reason = validatePrivilegedReason("resource.restore", options.reason);
    return runTransactionWithRetry(this.db, { operation: "resource.restore" }, async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      assertPrismaExpectedVersion(current.version, resourceId, options);

      if (current.deletedAt === null) {
        throw new LumenError(
          "VALIDATION_FAILED",
          "Resource is not soft-deleted and cannot be restored."
        );
      }

      if (current.purgedAt !== null) {
        throw new LumenError(
          "RESOURCE_PURGED",
          "Resource has been permanently purged and cannot be restored."
        );
      }

      const { isWithinRestorationWindow } = await import("@lumenbazaar/shared");
      if (!isWithinRestorationWindow(current.restoreDeadline)) {
        throw new LumenError(
          "RESTORE_WINDOW_EXPIRED",
          "Restoration window has expired. Resource can no longer be restored."
        );
      }

      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: options.expectedVersion },
        data: {
          deletedAt: null,
          deletedBy: null,
          restoreDeadline: null,
          version: { increment: 1 }
        }
      });

      if (matched.count === 0) {
        const fresh = await tx.resource.findUnique({ where: { id: resourceId } });
        throw new LumenError(
          "RESOURCE_VERSION_CONFLICT",
          "Resource was modified by another writer.",
          {
            details: {
              expectedVersion: options.expectedVersion,
              currentVersion: fresh?.version ?? current.version,
              resourceId
            }
          }
        );
      }

      const resource = mapResource(
        await tx.resource.findUniqueOrThrow({ where: { id: resourceId } })
      );
      await appendPrivilegedAudit(tx, "resource.restore", resourceId, {
        actorId: options.actor?.actorId ?? "internal",
        actorType: options.actor?.actorType ?? "system",
        reason
      });
      await advanceCatalogVersion(tx);
      return resource;
    });
  }

  async listExpiredResources(limit: number) {
    const now = new Date();
    const expired = await this.db.resource.findMany({
      where: {
        deletedAt: { not: null },
        restoreDeadline: { lt: now },
        purgedAt: null
      },
      orderBy: [{ restoreDeadline: "asc" }, { id: "asc" }],
      take: limit,
      select: { id: true, restoreDeadline: true }
    });

    return expired.map((r) => ({
      id: r.id,
      restoreDeadline: r.restoreDeadline!
    }));
  }

  async purgeResource(resourceId: string) {
    await runTransactionWithRetry(this.db, { operation: "resource.purge" }, async (tx) => {
      const resource = await tx.resource.findUnique({ where: { id: resourceId } });
      if (resource === null || resource.purgedAt !== null) {
        return; // Already purged or never existed
      }

      // Tombstone the resource to preserve record for settlement evidence
      // but redact sensitive catalog data
      await tx.resource.update({
        where: { id: resourceId },
        data: {
          purgedAt: new Date(),
          name: "[Purged]",
          description: "[Purged]",
          url: "https://removed/",
          displayUrl: "[Purged]",
          inputSchema: {},
          outputSchema: {},
          extensions: {},
          deletedAt: null,
          deletedBy: null,
          restoreDeadline: null
        }
      });

      // Mark search document as stale to trigger reindexing
      await tx.searchDocument.updateMany({
        where: { resourceId },
        data: { stale: true }
      });
      await advanceCatalogVersion(tx);
    });
  }

  async bulkSetResourceStatus(input: BulkSetResourceStatusInput) {
    // One transaction for the whole batch: every identifier is validated
    // (ownership, eligibility, pinned version) before the first write, and
    // each write is a conditional UPDATE guarded by the seller and the
    // version read here. Any conflict — including a concurrent writer
    // landing between validation and commit — throws and rolls the entire
    // batch back, so a bulk mutation is all-or-nothing. Identifiers arrive
    // sorted, which also fixes the row-lock acquisition order across
    // concurrent batches.
    return this.db.$transaction(async (tx) => {
      const rows = await tx.resource.findMany({
        where: { id: { in: input.resourceIds } }
      });
      const existingById = new Map(rows.map((row) => [row.id, mapResource(row)]));
      const conflicts = bulkResourceConflicts(input, existingById);
      if (conflicts.length > 0) {
        throw bulkResourceConflictError(conflicts);
      }

      const results = [];
      for (const resourceId of input.resourceIds) {
        const existing = existingById.get(resourceId)!;
        if (existing.status === input.status) {
          results.push({
            resourceId,
            outcome: "unchanged" as const,
            status: existing.status,
            version: existing.version
          });
          continue;
        }

        const matched = await tx.resource.updateMany({
          where: { id: resourceId, sellerId: input.sellerId, version: existing.version },
          data: { status: input.status, version: { increment: 1 } }
        });
        if (matched.count === 0) {
          const fresh = await tx.resource.findUnique({ where: { id: resourceId } });
          throw bulkResourceConflictError([
            fresh === null || fresh.sellerId !== input.sellerId
              ? { resourceId, reason: "not_found" }
              : {
                  resourceId,
                  reason: "version_conflict",
                  expectedVersion: input.expectedVersions[resourceId] ?? existing.version,
                  currentVersion: fresh.version
                }
          ]);
        }

        const resource = mapResource(
          await tx.resource.findUniqueOrThrow({ where: { id: resourceId } })
        );
        const version = await tx.resourceVersion.create({
          data: {
            resourceId,
            version: resource.version,
            metadata: json(resourceToMetadata(resource))
          }
        });
        // Search indexing through the existing durable path, inside the same
        // transaction as the status change: the search document is marked
        // stale (as a single-resource update does) and a resource.indexed
        // outbox event is written for the relay, so neither can be lost if
        // the process dies after commit. The service additionally queues the
        // indexing job for the new version, as it does for single updates.
        await tx.searchDocument.updateMany({
          where: { resourceId },
          data: { stale: true }
        });
        await writeOutboxEvent(tx, {
          aggregateType: "resource",
          aggregateId: resourceId,
          eventType: "resource.indexed",
          payload: {
            resourceId,
            versionId: version.id,
            sellerId: input.sellerId
          }
        });
        await appendPrivilegedAudit(tx, "resource.bulk_status_update", resourceId, {
          actorId: input.sellerId,
          actorType: "seller",
          reason: { reasonCode: "seller_request" }
        });
        results.push({
          resourceId,
          outcome: "updated" as const,
          status: resource.status,
          version: resource.version
        });
      }
      if (results.some((result) => result.outcome === "updated")) {
        await advanceCatalogVersion(tx);
      }
      return results;
    });
  }

  async quarantineResource(resourceId: string, reasonCode: string) {
    return this.db.$transaction(async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      assertQuarantinable(mapResource(current));
      // Conditional update: only a still-unquarantined row at the version we
      // read can transition, so concurrent quarantines cannot both win.
      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: current.version, status: { not: "quarantined" } },
        data: {
          status: "quarantined",
          statusBeforeQuarantine: current.status,
          quarantineReasonCode: reasonCode,
          quarantinedAt: new Date(),
          version: { increment: 1 }
        }
      });
      if (matched.count === 0) {
        throw new LumenError("CONFLICT", "Resource is already quarantined.", {
          details: { resourceId }
        });
      }
      await tx.searchDocument.updateMany({ where: { resourceId }, data: { stale: true } });
      await advanceCatalogVersion(tx);
      return mapResource(await tx.resource.findUniqueOrThrow({ where: { id: resourceId } }));
    });
  }

  async releaseResourceQuarantine(resourceId: string) {
    return this.db.$transaction(async (tx) => {
      const current = await tx.resource.findUnique({ where: { id: resourceId } });
      if (current === null) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      if (current.status !== "quarantined") {
        throw new LumenError("CONFLICT", "Resource is not quarantined.", {
          details: { resourceId, status: current.status }
        });
      }
      const matched = await tx.resource.updateMany({
        where: { id: resourceId, version: current.version, status: "quarantined" },
        data: {
          status: restoredStatusAfterQuarantine(current.statusBeforeQuarantine),
          statusBeforeQuarantine: null,
          quarantineReasonCode: null,
          quarantinedAt: null,
          version: { increment: 1 }
        }
      });
      if (matched.count === 0) {
        throw new LumenError("CONFLICT", "Resource is no longer quarantined.", {
          details: { resourceId }
        });
      }
      await tx.searchDocument.updateMany({ where: { resourceId }, data: { stale: true } });
      await advanceCatalogVersion(tx);
      return mapResource(await tx.resource.findUniqueOrThrow({ where: { id: resourceId } }));
    });
  }
}

export class PrismaSellerApiKeyStore implements SellerApiKeyStore {
  constructor(private readonly db: PrismaClient) {}

  async create(input: {
    sellerId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    scopes: SellerApiKeyScope[];
    expiresAt: Date | null;
  }) {
    return mapSellerApiKey(
      await this.db.sellerApiKey.create({
        data: {
          sellerId: input.sellerId,
          name: input.name,
          keyPrefix: input.keyPrefix,
          keyHash: input.keyHash,
          scopes: input.scopes as unknown as Prisma.InputJsonValue,
          expiresAt: input.expiresAt
        }
      })
    );
  }

  async list(sellerId: string) {
    const rows = await this.db.sellerApiKey.findMany({
      where: { sellerId },
      orderBy: { createdAt: "desc" }
    });
    return rows.map(mapSellerApiKey);
  }

  async get(keyId: string) {
    const row = await this.db.sellerApiKey.findUnique({ where: { id: keyId } });
    return row === null ? undefined : mapSellerApiKey(row);
  }

  async findByPrefix(keyPrefix: string) {
    const rows = await this.db.sellerApiKey.findMany({ where: { keyPrefix } });
    return rows.map(mapSellerApiKey);
  }

  async markRevoked(keyId: string, revokedAt: Date) {
    return mapSellerApiKey(
      await this.db.sellerApiKey.update({
        where: { id: keyId },
        data: { status: "revoked", revokedAt }
      })
    );
  }

  async markRotatedOut(keyId: string, rotatedOutAt: Date) {
    return mapSellerApiKey(
      await this.db.sellerApiKey.update({
        where: { id: keyId },
        data: { rotatedOutAt }
      })
    );
  }

  async touchLastUsed(keyId: string, lastUsedAt: Date) {
    await this.db.sellerApiKey.updateMany({
      where: { id: keyId },
      data: { lastUsedAt }
    });
  }
}

export class PrismaSellerApiKeyUsageStore implements SellerApiKeyUsageStore {
  constructor(private readonly db: PrismaClient) {}

  async create(input: Omit<SellerApiKeyUsageRecord, "id">) {
    return mapSellerApiKeyUsage(
      await this.db.sellerApiKeyUsage.create({
        data: { ...input, createdAt: new Date(input.createdAt) }
      })
    );
  }

  async list(query: SellerApiKeyUsageListQuery) {
    const rows = await this.db.sellerApiKeyUsage.findMany({
      where: {
        sellerId: query.sellerId,
        ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
        ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
        ...(query.from === undefined && query.to === undefined
          ? {}
          : {
              createdAt: {
                ...(query.from === undefined ? {} : { gte: query.from }),
                ...(query.to === undefined ? {} : { lte: query.to })
              }
            }),
        ...(query.cursor?.createdAt === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(query.cursor.createdAt) } },
                {
                  createdAt: new Date(query.cursor.createdAt),
                  id: { lt: query.cursor.id }
                }
              ]
            })
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit
    });
    return rows.map(mapSellerApiKeyUsage);
  }

  async summarize(query: SellerApiKeyUsageSummaryQuery) {
    const where = {
      sellerId: query.sellerId,
      ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
      createdAt: { gte: query.from, lte: query.to }
    };
    const [total, outcomeGroups, keyGroups, routeGroups, bounds] = await Promise.all([
      this.db.sellerApiKeyUsage.count({ where }),
      this.db.sellerApiKeyUsage.groupBy({
        by: ["outcome"],
        where,
        _count: { _all: true }
      }),
      this.db.sellerApiKeyUsage.groupBy({
        by: ["keyId"],
        where,
        _count: { _all: true },
        _max: { createdAt: true },
        orderBy: { _count: { keyId: "desc" } },
        take: MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS
      }),
      this.db.sellerApiKeyUsage.groupBy({
        by: ["method", "routeTemplate"],
        where,
        _count: { _all: true },
        _max: { createdAt: true },
        orderBy: { _count: { routeTemplate: "desc" } },
        take: MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS
      }),
      this.db.sellerApiKeyUsage.aggregate({
        where,
        _min: { createdAt: true },
        _max: { createdAt: true }
      })
    ]);
    return {
      total,
      byOutcome: outcomeGroups.map((group) => ({
        outcome: group.outcome as SellerApiKeyUsageOutcome,
        count: group._count._all
      })),
      byKey: keyGroups.map((group) => ({
        keyId: group.keyId,
        count: group._count._all,
        lastSeenAt: group._max.createdAt?.toISOString() ?? null
      })),
      byRoute: routeGroups.map((group) => ({
        method: group.method,
        routeTemplate: group.routeTemplate,
        count: group._count._all,
        lastSeenAt: group._max.createdAt?.toISOString() ?? null
      })),
      firstSeenAt: bounds._min.createdAt?.toISOString() ?? null,
      lastSeenAt: bounds._max.createdAt?.toISOString() ?? null
    };
  }

  async deleteOlderThan(cutoff: Date, limit: number) {
    const expired = await this.db.sellerApiKeyUsage.findMany({
      where: { createdAt: { lt: cutoff } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit,
      select: { id: true }
    });
    if (expired.length === 0) {
      return 0;
    }
    const result = await this.db.sellerApiKeyUsage.deleteMany({
      where: { id: { in: expired.map((row) => row.id) } }
    });
    return result.count;
  }
}

function mapSellerApiKeyUsage(
  row: Prisma.SellerApiKeyUsageGetPayload<object>
): SellerApiKeyUsageRecord {
  return {
    id: row.id,
    sellerId: row.sellerId,
    keyId: row.keyId,
    method: row.method,
    routeTemplate: row.routeTemplate,
    outcome: row.outcome as SellerApiKeyUsageOutcome,
    statusCode: row.statusCode,
    sourceFingerprint: row.sourceFingerprint,
    createdAt: row.createdAt.toISOString()
  };
}

export class PrismaCatalogEventStore implements CatalogEventStore {
  constructor(private readonly db: PrismaClient) {}

  async createCatalogEvent(
    input: Omit<CatalogEvent, "id" | "createdAt">,
    tx?: Prisma.TransactionClient
  ) {
    // Use provided transaction client if available, otherwise use root client
    const client = tx ?? this.db;
    return mapCatalogEvent(
      await client.catalogEvent.create({
        data: { ...input, metadata: json(input.metadata) }
      })
    );
  }
}

export class PrismaSearchDocumentStore implements SearchDocumentStore {
  constructor(private readonly db: PrismaClient) {}

  async get(resourceId: string) {
    const row = await this.db.searchDocument.findUnique({ where: { resourceId } });
    return row === null ? undefined : mapSearchDocument(row);
  }

  async upsert(document: SearchDocument) {
    return mapSearchDocument(
      await this.db.searchDocument.upsert({
        where: { resourceId: document.resourceId },
        create: {
          id: document.id,
          resourceId: document.resourceId,
          sellerId: document.sellerId,
          body: document.body,
          ranking: json(document.ranking),
          indexedAt: new Date(document.indexedAt ?? document.updatedAt),
          stale: document.stale
        },
        update: {
          sellerId: document.sellerId,
          body: document.body,
          ranking: json(document.ranking),
          indexedAt: new Date(document.indexedAt ?? document.updatedAt),
          stale: document.stale
        }
      })
    );
  }
}

class BullMqResourceIndexingQueue implements ResourceIndexingQueue {
  constructor(private readonly queue: Queue<ResourceIndexingJob>) {}

  async addResourceIndexingJob(job: ResourceIndexingJob) {
    const traceparent = getTraceparent();
    const data = traceparent === undefined ? job : { ...job, traceparent };
    await this.queue.add(job.name, data, {
      jobId: `resource-index-${job.resourceId}-${job.versionId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: false
    });
  }
}

/**
 * Prisma moderation appeal store. Every operation runs in one transaction
 * and transitions use a conditional UPDATE on (status, version), so two
 * concurrent decisions cannot both win: the loser's update matches no row
 * and is reported as a conflict. Acceptance releases the resource
 * quarantine in the same transaction. Transition rows are insert-only.
 */
export class PrismaModerationAppealStore implements ModerationAppealStore {
  constructor(private readonly db: PrismaClient) {}

  async quarantineResource(resourceId: string, reasonCode: QuarantineReasonCode) {
    return new PrismaResourceStore(this.db).quarantineResource(resourceId, reasonCode);
  }

  async submitAppeal(resourceId: string, sellerId: string, input: SubmitAppealInput) {
    try {
      return await this.db.$transaction(async (tx) => {
        const replay = await tx.resourceModerationAppeal.findUnique({
          where: { sellerId_idempotencyKey: { sellerId, idempotencyKey: input.idempotencyKey } }
        });
        if (replay !== null) {
          if (
            replay.resourceId !== resourceId ||
            replay.reasonCode !== input.reasonCode ||
            replay.statement !== input.statement
          ) {
            throw new LumenError(
              "CONFLICT",
              "Idempotency key was already used for a different appeal submission."
            );
          }
          return { appeal: mapModerationAppeal(replay), replayed: true };
        }
        const resource = await tx.resource.findUnique({ where: { id: resourceId } });
        if (resource === null) {
          throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
        }
        if (resource.sellerId !== sellerId) {
          throw new LumenError("FORBIDDEN", "Seller does not own this resource.");
        }
        if (resource.status !== "quarantined") {
          throw new LumenError("CONFLICT", "Only a quarantined resource can be appealed.", {
            details: { resourceId, status: resource.status }
          });
        }
        const open = await tx.resourceModerationAppeal.findFirst({
          where: { resourceId, status: { in: [...OPEN_APPEAL_STATUSES] } }
        });
        if (open !== null) {
          throw new LumenError("CONFLICT", "An open appeal already exists for this resource.", {
            details: { resourceId }
          });
        }
        const appeal = await tx.resourceModerationAppeal.create({
          data: {
            resourceId,
            sellerId,
            status: "submitted",
            reasonCode: input.reasonCode,
            statement: input.statement,
            idempotencyKey: input.idempotencyKey
          }
        });
        await tx.resourceModerationAppealTransition.create({
          data: {
            appealId: appeal.id,
            fromStatus: null,
            toStatus: "submitted",
            actorType: "seller",
            actorId: sellerId,
            reasonCode: input.reasonCode,
            idempotencyKey: input.idempotencyKey
          }
        });
        // Deliberately no resource mutation: submission never republishes.
        return { appeal: mapModerationAppeal(appeal), replayed: false };
      });
    } catch (error) {
      // The partial unique index (one open appeal per resource) and the
      // idempotency unique index are the backstop for racing submissions.
      if (isUniqueViolation(error)) {
        throw new LumenError(
          "CONFLICT",
          "An open appeal already exists for this resource, or the idempotency key was reused."
        );
      }
      throw error;
    }
  }

  async transitionAppeal(appealId: string, input: TransitionAppealInput) {
    try {
      return await this.db.$transaction(async (tx) => {
        const current = await tx.resourceModerationAppeal.findUnique({
          where: { id: appealId }
        });
        if (current === null) {
          throw new LumenError("RESOURCE_NOT_FOUND", "Moderation appeal was not found.", {
            details: { appealId }
          });
        }
        if (input.idempotencyKey !== undefined) {
          const replay = await tx.resourceModerationAppealTransition.findUnique({
            where: {
              appealId_idempotencyKey: { appealId, idempotencyKey: input.idempotencyKey }
            }
          });
          if (replay !== null) {
            if (replay.toStatus !== input.toStatus || replay.actorId !== input.actorId) {
              throw new LumenError(
                "CONFLICT",
                "Idempotency key was already used for a different appeal transition."
              );
            }
            return { appeal: mapModerationAppeal(current), replayed: true };
          }
        }
        const fromStatus = assertValidAppealTransition(current.status, input.toStatus);
        const now = new Date();
        const matched = await tx.resourceModerationAppeal.updateMany({
          where: { id: appealId, status: fromStatus, version: current.version },
          data: {
            status: input.toStatus,
            version: { increment: 1 },
            ...(input.actorType === "reviewer" ? { reviewerId: input.actorId } : {}),
            ...(input.toStatus === "accepted" || input.toStatus === "rejected"
              ? {
                  decisionReasonCode: input.reasonCode,
                  decisionNote: input.note ?? null,
                  decidedAt: now
                }
              : {}),
            ...(input.toStatus === "withdrawn" ? { withdrawnAt: now } : {})
          }
        });
        if (matched.count === 0) {
          const fresh = await tx.resourceModerationAppeal.findUnique({
            where: { id: appealId }
          });
          throw invalidAppealTransition(fresh?.status ?? current.status, input.toStatus);
        }
        await tx.resourceModerationAppealTransition.create({
          data: {
            appealId,
            fromStatus,
            toStatus: input.toStatus,
            actorType: input.actorType,
            actorId: input.actorId,
            reasonCode: input.reasonCode,
            note: input.note ?? null,
            idempotencyKey: input.idempotencyKey ?? null
          }
        });
        if (input.toStatus === "accepted") {
          const resource = await tx.resource.findUnique({
            where: { id: current.resourceId }
          });
          if (resource === null || resource.status !== "quarantined") {
            throw new LumenError("CONFLICT", "Resource is no longer quarantined.", {
              details: { resourceId: current.resourceId, status: resource?.status ?? null }
            });
          }
          const released = await tx.resource.updateMany({
            where: { id: resource.id, version: resource.version, status: "quarantined" },
            data: {
              status: restoredStatusAfterQuarantine(resource.statusBeforeQuarantine),
              statusBeforeQuarantine: null,
              quarantineReasonCode: null,
              quarantinedAt: null,
              version: { increment: 1 }
            }
          });
          if (released.count === 0) {
            throw new LumenError("CONFLICT", "Resource is no longer quarantined.", {
              details: { resourceId: current.resourceId }
            });
          }
          await tx.searchDocument.updateMany({
            where: { resourceId: resource.id },
            data: { stale: true }
          });
        }
        const appeal = await tx.resourceModerationAppeal.findUniqueOrThrow({
          where: { id: appealId }
        });
        return { appeal: mapModerationAppeal(appeal), replayed: false };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new LumenError(
          "CONFLICT",
          "Idempotency key was already used for a different appeal transition."
        );
      }
      throw error;
    }
  }

  async getAppeal(appealId: string) {
    const row = await this.db.resourceModerationAppeal.findUnique({ where: { id: appealId } });
    return row === null ? undefined : mapModerationAppeal(row);
  }

  async listAppealsForResource(resourceId: string) {
    const rows = await this.db.resourceModerationAppeal.findMany({
      where: { resourceId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }]
    });
    return rows.map(mapModerationAppeal);
  }

  async listTransitions(appealId: string) {
    const rows = await this.db.resourceModerationAppealTransition.findMany({
      where: { appealId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }]
    });
    return rows.map(mapModerationAppealTransition);
  }

  async resourceSellerId(resourceId: string) {
    const row = await this.db.resource.findUnique({
      where: { id: resourceId },
      select: { sellerId: true }
    });
    return row?.sellerId;
  }
}

function mapModerationAppeal(
  row: Prisma.ResourceModerationAppealGetPayload<object>
): ModerationAppeal {
  return {
    id: row.id,
    resourceId: row.resourceId,
    sellerId: row.sellerId,
    status: row.status as AppealStatus,
    reasonCode: row.reasonCode as ModerationAppeal["reasonCode"],
    statement: row.statement,
    idempotencyKey: row.idempotencyKey,
    reviewerId: row.reviewerId,
    decisionReasonCode: row.decisionReasonCode as DecisionReasonCode | null,
    decisionNote: row.decisionNote,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

function mapModerationAppealTransition(
  row: Prisma.ResourceModerationAppealTransitionGetPayload<object>
): ModerationAppealTransition {
  return {
    id: row.id,
    appealId: row.appealId,
    fromStatus: row.fromStatus as AppealStatus | null,
    toStatus: row.toStatus as AppealStatus,
    actorType: row.actorType as ModerationAppealTransition["actorType"],
    actorId: row.actorId,
    reasonCode: row.reasonCode,
    note: row.note,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt.toISOString()
  };
}

export function createCatalogPersistence(config: AppConfig) {
  if (
    process.env.VITEST !== undefined ||
    process.env.NODE_ENV === "test" ||
    config.nodeEnv !== "production" ||
    config.lumenEnv === "local"
  ) {
    // Resource and seller stores share one catalog version so a seller
    // suspension invalidates discovery entries exactly like a resource
    // mutation does.
    const catalogVersion = new InMemoryCatalogVersion();
    const resourceStore = new InMemoryResourceStore(catalogVersion);
    return {
      sellerStore: new InMemorySellerStore(catalogVersion) as SellerStore,
      sellerApiKeyStore: new InMemorySellerApiKeyStore() as SellerApiKeyStore,
      resourceStore: resourceStore as ResourceStore,
      moderationAppealStore: new InMemoryModerationAppealStore(
        resourceStore
      ) as ModerationAppealStore,
      eventStore: new InMemoryCatalogEventStore() as CatalogEventStore,
      searchDocumentStore: new InMemorySearchDocumentStore() as SearchDocumentStore,
      indexingQueue: new InMemoryResourceIndexingQueue() as ResourceIndexingQueue,
      discoveryCacheStore: new InMemoryDiscoveryCacheStore() as DiscoveryCacheStore,
      close: async () => undefined
    };
  }

  const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<ResourceIndexingJob>("resource-indexing", { connection: redis });
  // Separate fail-fast client for the discovery cache: unlike the BullMQ
  // connection it must never queue commands while Redis is down, so a cache
  // read degrades to a miss instead of blocking discovery.
  const discoveryCacheRedis = new Redis(config.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1
  });
  return {
    sellerStore: new PrismaSellerStore(db) as SellerStore,
    sellerApiKeyStore: new PrismaSellerApiKeyStore(db) as SellerApiKeyStore,
    sellerApiKeyUsageStore: new PrismaSellerApiKeyUsageStore(db) as SellerApiKeyUsageStore,
    resourceStore: new PrismaResourceStore(db) as ResourceStore,
    moderationAppealStore: new PrismaModerationAppealStore(db) as ModerationAppealStore,
    eventStore: new PrismaCatalogEventStore(db) as CatalogEventStore,
    searchDocumentStore: new PrismaSearchDocumentStore(db) as SearchDocumentStore,
    indexingQueue: new BullMqResourceIndexingQueue(queue) as ResourceIndexingQueue,
    discoveryCacheStore: new RedisDiscoveryCacheStore(discoveryCacheRedis) as DiscoveryCacheStore,
    close: async () => {
      await queue.close();
      await redis.quit();
      if (discoveryCacheRedis.status === "wait" || discoveryCacheRedis.status === "end") {
        discoveryCacheRedis.disconnect();
      } else {
        await discoveryCacheRedis.quit();
      }
      await db.$disconnect();
    }
  };
}

function resourceCreateData(input: CreateResourceInput): Prisma.ResourceUncheckedCreateInput {
  return {
    ...input,
    url: canonicalResourceUrl(input.url),
    displayUrl: input.displayUrl ?? input.url,
    amount: input.amount,
    inputSchema: json(input.inputSchema as JsonObject),
    outputSchema: json(input.outputSchema as JsonObject),
    extensions: json(input.extensions as JsonObject)
  };
}

function resourceUpdateData(input: UpdateResourceInput): Prisma.ResourceUncheckedUpdateInput {
  // The `version` field of an update payload is the optimistic-concurrency
  // precondition, never a value to write: the store increments the stored
  // version itself, atomically, only when the precondition matches.
  // (The payload is written field-by-field below, so `version` is never
  // copied onto the row.)
  return {
    ...(input.type === undefined ? {} : { type: input.type }),
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.url === undefined
      ? {}
      : { url: canonicalResourceUrl(input.url), displayUrl: input.displayUrl ?? input.url }),
    ...(input.routeTemplate === undefined ? {} : { routeTemplate: input.routeTemplate }),
    ...(input.network === undefined ? {} : { network: input.network }),
    ...(input.payTo === undefined ? {} : { payTo: input.payTo }),
    ...(input.assetCode === undefined ? {} : { assetCode: input.assetCode }),
    ...(input.assetIssuer === undefined ? {} : { assetIssuer: input.assetIssuer }),
    ...(input.amount === undefined ? {} : { amount: input.amount }),
    ...(input.inputSchema === undefined
      ? {}
      : { inputSchema: json(input.inputSchema as JsonObject) }),
    ...(input.outputSchema === undefined
      ? {}
      : { outputSchema: json(input.outputSchema as JsonObject) }),
    ...(input.extensions === undefined ? {} : { extensions: json(input.extensions as JsonObject) }),
    ...(input.status === undefined ? {} : { status: input.status })
  };
}

function resourceSchemaData(resource: Resource): Prisma.ResourceSchemaUncheckedCreateInput {
  return {
    resourceId: resource.id,
    inputSchema: json(resource.inputSchema),
    outputSchema: json(resource.outputSchema)
  };
}

function paymentRequirementData(resource: Resource): Prisma.PaymentRequirementUncheckedCreateInput {
  return {
    resourceId: resource.id,
    scheme: "exact",
    network: resource.network,
    assetCode: resource.assetCode,
    assetIssuer: resource.assetIssuer,
    amount: resource.amount,
    payTo: resource.payTo
  };
}

function mapSeller(row: Prisma.SellerGetPayload<object>): Seller {
  return {
    ...row,
    status: row.status as Seller["status"],
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    suspensionReason: row.suspensionReason,
    domainVerifiedAt: row.domainVerifiedAt?.toISOString() ?? null,
    domainVerificationExpiresAt: row.domainVerificationExpiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

function mapSellerDomain(row: Prisma.SellerDomainGetPayload<object>): SellerDomain {
  return {
    ...row,
    verificationMethod: row.verificationMethod as SellerDomain["verificationMethod"],
    challengeIssuedAt: row.challengeIssuedAt.toISOString(),
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    verificationExpiresAt: row.verificationExpiresAt?.toISOString() ?? null,
    renewalPendingAt: row.renewalPendingAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

function mapResource(row: Prisma.ResourceGetPayload<object>): Resource {
  if (!isSupportedNetwork(row.network)) {
    throw new Error("Stored resource network is not supported.");
  }
  return {
    ...row,
    type: row.type as Resource["type"],
    network: row.network,
    amount: row.amount.toString(),
    inputSchema: row.inputSchema as JsonObject,
    outputSchema: row.outputSchema as JsonObject,
    extensions: row.extensions as JsonObject,
    status: row.status as Resource["status"],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
    deletedBy: row.deletedBy,
    restoreDeadline: row.restoreDeadline?.toISOString() ?? null,
    purgedAt: row.purgedAt?.toISOString() ?? null,
    quarantinedAt: row.quarantinedAt?.toISOString() ?? null,
    quarantineReasonCode: row.quarantineReasonCode,
    statusBeforeQuarantine: row.statusBeforeQuarantine
  };
}

function mapResourceVersion(row: Prisma.ResourceVersionGetPayload<object>): ResourceVersion {
  return { ...row, metadata: row.metadata as JsonObject, createdAt: row.createdAt.toISOString() };
}

function mapResourceSchema(row: Prisma.ResourceSchemaGetPayload<object>): ResourceSchema {
  return {
    ...row,
    inputSchema: row.inputSchema as JsonObject,
    outputSchema: row.outputSchema as JsonObject,
    createdAt: row.createdAt.toISOString()
  };
}

function mapPaymentRequirement(
  row: Prisma.PaymentRequirementGetPayload<object>
): PaymentRequirement {
  if (!isSupportedNetwork(row.network)) {
    throw new Error("Stored payment requirement network is not supported.");
  }
  return {
    ...row,
    scheme: row.scheme as PaymentRequirement["scheme"],
    network: row.network,
    amount: row.amount.toString(),
    createdAt: row.createdAt.toISOString()
  };
}

function mapCatalogEvent(row: Prisma.CatalogEventGetPayload<object>): CatalogEvent {
  return {
    ...row,
    type: row.type as CatalogEvent["type"],
    metadata: row.metadata as JsonObject,
    createdAt: row.createdAt.toISOString()
  };
}

function mapSearchDocument(row: Prisma.SearchDocumentGetPayload<object>): SearchDocument {
  return {
    ...row,
    ranking: row.ranking as JsonObject,
    indexedAt: row.indexedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

function mapSellerApiKey(row: Prisma.SellerApiKeyGetPayload<object>): SellerApiKeyRecord {
  return {
    id: row.id,
    sellerId: row.sellerId,
    name: row.name,
    keyPrefix: row.keyPrefix,
    keyHash: row.keyHash,
    // Least-privilege migration: unknown stored scopes are dropped and an
    // empty/legacy scope list normalizes to read-only defaults instead of
    // failing the request or silently granting new capabilities.
    scopes: normalizeSellerApiKeyScopes(row.scopes as unknown),
    status: row.status as SellerApiKey["status"],
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    rotatedOutAt: row.rotatedOutAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

function json(value: JsonObject) {
  return value as Prisma.InputJsonValue;
}

function assertPrismaExpectedVersion(
  currentVersion: number,
  resourceId: string,
  options: ResourceMutationOptions | undefined
): void {
  const expectedVersion = options?.expectedVersion;
  if (expectedVersion === undefined) {
    throw new LumenError(
      "VALIDATION_FAILED",
      "An expected resource version is required for this mutation."
    );
  }
  if (expectedVersion !== currentVersion) {
    throw new LumenError("RESOURCE_VERSION_CONFLICT", "Resource was modified by another writer.", {
      details: { expectedVersion, currentVersion, resourceId }
    });
  }
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

const catalogVersionRowId = "catalog";

/**
 * Advance the monotonic catalog version inside a mutation transaction.
 * The upsert takes the singleton row lock, so concurrent searchable changes
 * serialize and each committed transaction leaves a strictly greater
 * version; a rolled-back transaction leaves the version untouched. This is
 * the last write in each mutation transaction, keeping lock ordering
 * (resource/seller row, then catalog version row) consistent.
 */
async function advanceCatalogVersion(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "CatalogVersion" ("id", "version", "updatedAt")
    VALUES (${catalogVersionRowId}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO UPDATE
      SET "version" = "CatalogVersion"."version" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
  `;
}
