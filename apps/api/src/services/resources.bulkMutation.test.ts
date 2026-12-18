import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { buildApiApp } from "../app.js";
import { AuditLogService, InMemoryAuditLogStore } from "./audit.js";
import { PrismaResourceStore } from "./catalogPersistence.js";
import { InMemoryResourceIndexingQueue } from "./cataloging.js";
import { InMemoryResourceStore, maxBulkResourceMutations, ResourceService } from "./resources.js";
import { InMemorySellerApiKeyStore, SellerApiKeyService } from "./sellerApiKeys.js";
import { SellerService } from "./sellers.js";

function resourceInput(sellerId: string, name: string, status: "active" | "inactive" = "active") {
  return {
    sellerId,
    type: "http",
    name,
    description: "Returns current weather for a city.",
    url: "https://seller.example/weather/Lagos",
    routeTemplate: "/weather/{city}",
    network: "stellar:testnet",
    payTo: localIssuerPublicKey,
    assetCode: "usdc",
    assetIssuer: localIssuerPublicKey,
    amount: "0.05",
    inputSchema: { type: "object", properties: { city: { type: "string" } } },
    outputSchema: { type: "object" },
    extensions: {},
    status
  };
}

async function setup() {
  const sellerService = new SellerService();
  const store = new InMemoryResourceStore();
  const indexingQueue = new InMemoryResourceIndexingQueue();
  const auditStore = new InMemoryAuditLogStore();
  const resourceService = new ResourceService(
    loadConfig({ STELLAR_TESTNET_USDC_ISSUER: localIssuerPublicKey }),
    sellerService,
    store,
    indexingQueue,
    new AuditLogService(auditStore)
  );
  const seller = await sellerService.createSeller({
    displayName: "Bulk Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  const otherSeller = await sellerService.createSeller({
    displayName: "Other Seller",
    walletAddress: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    domain: "other.example"
  });
  const context = { sellerId: seller.id, auditable: true };
  return {
    sellerService,
    store,
    indexingQueue,
    auditStore,
    resourceService,
    seller,
    otherSeller,
    context
  };
}

describe("bulk resource mutations", () => {
  it("applies one status change to owned resources with deterministic outcomes", async () => {
    const { resourceService, indexingQueue, auditStore, seller, context } = await setup();
    const first = await resourceService.createResource(resourceInput(seller.id, "One"));
    const second = await resourceService.createResource(resourceInput(seller.id, "Two"));
    const alreadyInactive = await resourceService.createResource(
      resourceInput(seller.id, "Three", "inactive")
    );
    indexingQueue.jobs.length = 0;

    const result = await resourceService.bulkMutateResources(
      {
        // Duplicates and caller order must not affect the outcome order.
        resourceIds: [second.id, first.id, second.id, alreadyInactive.id],
        mutation: { type: "set_status", status: "inactive" },
        expectedVersions: { [first.id]: 1, [second.id]: 1 }
      },
      context
    );

    const sortedIds = [first.id, second.id, alreadyInactive.id].sort((a, b) => a.localeCompare(b));
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.results.map((entry) => entry.resourceId)).toEqual(sortedIds);
    expect(result.results).toContainEqual({
      resourceId: first.id,
      outcome: "updated",
      status: "inactive",
      version: 2
    });
    expect(result.results).toContainEqual({
      resourceId: alreadyInactive.id,
      outcome: "unchanged",
      status: "inactive",
      version: 1
    });
    await expect(resourceService.getResource(first.id)).resolves.toMatchObject({
      status: "inactive",
      version: 2
    });
    // Only changed resources are queued for reindexing, with their new version.
    expect(indexingQueue.jobs.map((job) => job.resourceId).sort()).toEqual(
      [first.id, second.id].sort()
    );
    const latest = await resourceService.getStore().getLatestVersion(first.id);
    expect(indexingQueue.jobs).toContainEqual({
      name: "resource.index",
      resourceId: first.id,
      versionId: latest?.id
    });
    expect(latest?.metadata).toMatchObject({ status: "inactive" });
    await expect(auditStore.list()).resolves.toContainEqual(
      expect.objectContaining({ action: "resource.bulk_status_update", actorId: seller.id })
    );
  });

  it("fails mixed ownership without mutating any resource or leaking the other seller", async () => {
    const { resourceService, indexingQueue, seller, otherSeller, context } = await setup();
    const own = await resourceService.createResource(resourceInput(seller.id, "Own"));
    const foreign = await resourceService.createResource({
      ...resourceInput(otherSeller.id, "Foreign"),
      url: "https://other.example/weather/Lagos"
    });
    indexingQueue.jobs.length = 0;

    const failure = await resourceService
      .bulkMutateResources(
        {
          resourceIds: [own.id, foreign.id, "resource_missing"],
          mutation: { type: "set_status", status: "inactive" }
        },
        context
      )
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "CONFLICT", statusCode: 409 });
    const details = (failure as { details?: { conflicts?: unknown } }).details;
    // Unknown and foreign identifiers are indistinguishable, and no owner
    // or state of the other seller's resource is revealed.
    expect(details?.conflicts).toEqual(
      [
        { resourceId: foreign.id, reason: "not_found" },
        { resourceId: "resource_missing", reason: "not_found" }
      ].sort((a, b) => a.resourceId.localeCompare(b.resourceId))
    );
    expect(JSON.stringify(details)).not.toContain(otherSeller.id);
    await expect(resourceService.getResource(own.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
    await expect(resourceService.getResource(foreign.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
    expect(indexingQueue.jobs).toEqual([]);
  });

  it("rolls back the whole batch on a pinned version conflict", async () => {
    const { resourceService, seller, context } = await setup();
    const first = await resourceService.createResource(resourceInput(seller.id, "One"));
    const second = await resourceService.createResource(resourceInput(seller.id, "Two"));

    await expect(
      resourceService.bulkMutateResources(
        {
          resourceIds: [first.id, second.id],
          mutation: { type: "set_status", status: "draft" },
          expectedVersions: { [second.id]: 99 }
        },
        context
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: {
        conflicts: [
          {
            resourceId: second.id,
            reason: "version_conflict",
            expectedVersion: 99,
            currentVersion: 1
          }
        ]
      }
    });
    await expect(resourceService.getResource(first.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
    await expect(resourceService.getResource(second.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
  });

  it("rejects soft-deleted resources as ineligible without mutating the batch", async () => {
    const { resourceService, seller, context } = await setup();
    const live = await resourceService.createResource(resourceInput(seller.id, "Live"));
    const deleted = await resourceService.createResource(resourceInput(seller.id, "Deleted"));
    await resourceService.deleteResource(deleted.id, context, {
      expectedVersion: 1,
      reason: { reasonCode: "seller_request" }
    });

    await expect(
      resourceService.bulkMutateResources(
        {
          resourceIds: [live.id, deleted.id],
          mutation: { type: "set_status", status: "inactive" }
        },
        context
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { conflicts: [{ resourceId: deleted.id, reason: "ineligible_state" }] }
    });
    await expect(resourceService.getResource(live.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
  });

  it("lets exactly one of two concurrent batches with the same pinned versions commit", async () => {
    const { resourceService, seller, context } = await setup();
    const first = await resourceService.createResource(resourceInput(seller.id, "One"));
    const second = await resourceService.createResource(resourceInput(seller.id, "Two"));
    const request = {
      resourceIds: [first.id, second.id],
      mutation: { type: "set_status", status: "inactive" },
      expectedVersions: { [first.id]: 1, [second.id]: 1 }
    };

    const outcomes = await Promise.allSettled([
      resourceService.bulkMutateResources(request, context),
      resourceService.bulkMutateResources(request, context)
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected).toMatchObject({
      reason: {
        code: "CONFLICT",
        details: {
          conflicts: expect.arrayContaining([
            expect.objectContaining({ reason: "version_conflict", currentVersion: 2 })
          ])
        }
      }
    });
    // The losing batch applied nothing on top of the winner.
    await expect(resourceService.getResource(first.id)).resolves.toMatchObject({ version: 2 });
    await expect(resourceService.getResource(second.id)).resolves.toMatchObject({ version: 2 });
  });

  it("fails closed on missing seller identity, oversized batches, and unsupported mutations", async () => {
    const { resourceService, seller, context } = await setup();
    const resource = await resourceService.createResource(resourceInput(seller.id, "One"));
    const valid = {
      resourceIds: [resource.id],
      mutation: { type: "set_status", status: "inactive" }
    };

    await expect(resourceService.bulkMutateResources(valid)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      statusCode: 401
    });
    await expect(
      resourceService.bulkMutateResources(
        {
          resourceIds: Array.from({ length: maxBulkResourceMutations + 1 }, (_, i) => `r_${i}`),
          mutation: { type: "set_status", status: "inactive" }
        },
        context
      )
    ).rejects.toThrow();
    await expect(
      resourceService.bulkMutateResources({ resourceIds: [], mutation: valid.mutation }, context)
    ).rejects.toThrow();
    await expect(
      resourceService.bulkMutateResources(
        { resourceIds: [resource.id], mutation: { type: "delete" } },
        context
      )
    ).rejects.toThrow();
    await expect(
      resourceService.bulkMutateResources(
        { ...valid, expectedVersions: { resource_other: 1 } },
        context
      )
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      status: "active",
      version: 1
    });
  });

  it("serves the route only to a seller key with the resources:write scope", async () => {
    const { sellerService, resourceService, seller } = await setup();
    const resource = await resourceService.createResource(resourceInput(seller.id, "One"));
    const sellerApiKeyService = new SellerApiKeyService(new InMemorySellerApiKeyStore());
    const writeKey = await sellerApiKeyService.createKey(seller.id, {
      name: "bulk writer",
      scopes: ["resources:write"]
    });
    const readKey = await sellerApiKeyService.createKey(seller.id, {
      name: "bulk reader",
      scopes: ["resources:read"]
    });
    const app = buildApiApp({
      logger: false,
      sellerService,
      resourceService,
      sellerApiKeyService
    });
    const payload = {
      resourceIds: [resource.id],
      mutation: { type: "set_status", status: "inactive" }
    };
    try {
      const unauthenticated = await app.inject({
        method: "POST",
        url: "/v1/resources/bulk-mutations",
        payload
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });

      const wrongScope = await app.inject({
        method: "POST",
        url: "/v1/resources/bulk-mutations",
        headers: { "x-api-key": readKey.key },
        payload
      });
      expect(wrongScope.statusCode).toBe(403);
      expect(wrongScope.json()).toMatchObject({
        error: { code: "FORBIDDEN", details: { requiredScope: "resources:write" } }
      });

      const accepted = await app.inject({
        method: "POST",
        url: "/v1/resources/bulk-mutations",
        headers: { "x-api-key": writeKey.key },
        payload
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.headers["cache-control"]).toBe("private, no-store");
      expect(accepted.json()).toMatchObject({
        mutation: { type: "set_status", status: "inactive" },
        results: [{ resourceId: resource.id, outcome: "updated", status: "inactive", version: 2 }],
        duplicatesRemoved: 0
      });
    } finally {
      await app.close();
    }
  });
});

/**
 * Unit-level coverage for the Prisma store's bulk transaction, following the
 * fake-client pattern of resourceOptimisticConcurrency.test.ts. The fake
 * implements the same contracts the database enforces — conditional
 * `updateMany({ where: { id, sellerId, version } })` compare-and-swap and
 * rollback of every write in the transaction when the callback throws — so
 * rollback and concurrency behaviour is exercised without live Postgres.
 * The full-stack version lives in resources.bulkMutation.integration.test.ts.
 */
type FakeRow = {
  id: string;
  sellerId: string;
  type: string;
  name: string;
  description: string;
  url: string;
  displayUrl: string;
  routeTemplate: string;
  network: string;
  payTo: string;
  assetCode: string;
  assetIssuer: string;
  amount: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  extensions: Record<string, unknown>;
  status: string;
  version: number;
  deletedAt: Date | null;
  deletedBy: string | null;
  restoreDeadline: Date | null;
  purgedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function fakeRow(id: string, sellerId: string): FakeRow {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id,
    sellerId,
    type: "http",
    name: id,
    description: "desc",
    url: "https://seller.example/weather/Lagos",
    displayUrl: "https://seller.example/weather/Lagos",
    routeTemplate: "/weather/{city}",
    network: "stellar:testnet",
    payTo: localIssuerPublicKey,
    assetCode: "USDC",
    assetIssuer: localIssuerPublicKey,
    amount: "0.05",
    inputSchema: {},
    outputSchema: {},
    extensions: {},
    status: "active",
    version: 1,
    deletedAt: null,
    deletedBy: null,
    restoreDeadline: null,
    purgedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

function createFakeDb(seed: FakeRow[]) {
  const state = {
    rows: new Map(seed.map((row) => [row.id, { ...row }])),
    versionRows: [] as Array<Record<string, unknown>>,
    staleIds: [] as string[],
    outbox: [] as Array<Record<string, unknown>>,
    audits: [] as Array<Record<string, unknown>>
  };
  // Simulates a concurrent committed writer landing mid-transaction.
  let concurrentWrite: (() => void) | undefined;
  // Rows a simulated concurrent writer committed; they survive this
  // transaction's rollback, as a real committed write would.
  let concurrentRows: FakeRow[] = [];
  let txChain: Promise<unknown> = Promise.resolve();

  const tx = {
    $executeRaw: async () => 1,
    resource: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.flatMap((id) => {
          const row = state.rows.get(id);
          return row === undefined ? [] : [{ ...row }];
        }),
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = state.rows.get(where.id);
        return row === undefined ? null : { ...row };
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
        const row = state.rows.get(where.id);
        if (row === undefined) throw new Error("Resource was not found.");
        return { ...row };
      },
      updateMany: async ({
        where,
        data
      }: {
        where: { id: string; sellerId: string; version: number };
        data: { status: string; version: { increment: number } };
      }) => {
        if (concurrentWrite !== undefined) {
          const write = concurrentWrite;
          concurrentWrite = undefined;
          const before = new Map([...state.rows].map(([id, row]) => [id, { ...row }]));
          write();
          concurrentRows = [...state.rows.values()]
            .filter((row) => JSON.stringify(before.get(row.id)) !== JSON.stringify(row))
            .map((row) => ({ ...row }));
        }
        const row = state.rows.get(where.id);
        if (row === undefined || row.sellerId !== where.sellerId || row.version !== where.version) {
          return { count: 0 };
        }
        row.status = data.status;
        row.version += data.version.increment;
        return { count: 1 };
      }
    },
    resourceVersion: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `version_${state.versionRows.length + 1}`, ...data };
        state.versionRows.push(created);
        return created;
      }
    },
    searchDocument: {
      updateMany: async ({ where }: { where: { resourceId: string } }) => {
        state.staleIds.push(where.resourceId);
        return { count: 1 };
      }
    },
    outboxEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.outbox.push(data);
        return data;
      }
    },
    privilegedMutationAudit: {
      findFirst: async () => state.audits.at(-1) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data);
        return data;
      }
    }
  };

  const db = {
    $transaction: async <T>(callback: (client: typeof tx) => Promise<T>): Promise<T> => {
      // Serialize transactions and roll back every write on failure, as the
      // database does; concurrent batches therefore see each other's commits.
      const run = txChain.then(async () => {
        const snapshot = structuredClone({
          rows: [...state.rows.entries()],
          versionRows: state.versionRows,
          staleIds: state.staleIds,
          outbox: state.outbox,
          audits: state.audits
        });
        try {
          return await callback(tx);
        } catch (error) {
          state.rows = new Map(snapshot.rows);
          state.versionRows = snapshot.versionRows;
          state.staleIds = snapshot.staleIds;
          state.outbox = snapshot.outbox;
          state.audits = snapshot.audits;
          for (const row of concurrentRows) {
            state.rows.set(row.id, row);
          }
          concurrentRows = [];
          throw error;
        }
      });
      txChain = run.catch(() => undefined);
      return run;
    }
  };

  return {
    state,
    store: new PrismaResourceStore(db as never),
    onNextUpdate: (write: () => void) => {
      concurrentWrite = write;
    }
  };
}

describe("PrismaResourceStore bulk status mutations", () => {
  it("commits status, version rows, stale flags, outbox events, and audits together", async () => {
    const { state, store } = createFakeDb([
      fakeRow("resource_a", "seller_1"),
      fakeRow("resource_b", "seller_1")
    ]);

    const results = await store.bulkSetResourceStatus({
      sellerId: "seller_1",
      resourceIds: ["resource_a", "resource_b"],
      status: "inactive",
      expectedVersions: { resource_a: 1, resource_b: 1 }
    });

    expect(results).toEqual([
      { resourceId: "resource_a", outcome: "updated", status: "inactive", version: 2 },
      { resourceId: "resource_b", outcome: "updated", status: "inactive", version: 2 }
    ]);
    expect(state.versionRows).toHaveLength(2);
    expect(state.staleIds).toEqual(["resource_a", "resource_b"]);
    expect(state.outbox).toMatchObject([
      { aggregateType: "resource", aggregateId: "resource_a", eventType: "resource.indexed" },
      { aggregateType: "resource", aggregateId: "resource_b", eventType: "resource.indexed" }
    ]);
    expect(state.audits).toHaveLength(2);
  });

  it("rolls back earlier items when a concurrent writer wins mid-transaction", async () => {
    const { state, store, onNextUpdate } = createFakeDb([
      fakeRow("resource_a", "seller_1"),
      fakeRow("resource_b", "seller_1")
    ]);
    // A concurrent writer commits a new version of resource_b after this
    // batch validated it, so its compare-and-swap must miss and the whole
    // transaction — including resource_a's already-applied write — rolls back.
    onNextUpdate(() => {
      const row = state.rows.get("resource_b")!;
      row.version = 2;
      row.status = "draft";
    });

    await expect(
      store.bulkSetResourceStatus({
        sellerId: "seller_1",
        resourceIds: ["resource_a", "resource_b"],
        status: "inactive",
        expectedVersions: {}
      })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: {
        conflicts: [
          {
            resourceId: "resource_b",
            reason: "version_conflict",
            expectedVersion: 1,
            currentVersion: 2
          }
        ]
      }
    });

    // resource_a is untouched; only the concurrent writer's change remains.
    expect(state.rows.get("resource_a")).toMatchObject({ status: "active", version: 1 });
    expect(state.rows.get("resource_b")).toMatchObject({ status: "draft", version: 2 });
    expect(state.versionRows).toEqual([]);
    expect(state.staleIds).toEqual([]);
    expect(state.outbox).toEqual([]);
    expect(state.audits).toEqual([]);
  });

  it("lets exactly one of two concurrent batches commit", async () => {
    const { state, store } = createFakeDb([
      fakeRow("resource_a", "seller_1"),
      fakeRow("resource_b", "seller_1")
    ]);
    const input = {
      sellerId: "seller_1",
      resourceIds: ["resource_a", "resource_b"],
      status: "inactive" as const,
      expectedVersions: { resource_a: 1, resource_b: 1 }
    };

    const outcomes = await Promise.allSettled([
      store.bulkSetResourceStatus(input),
      store.bulkSetResourceStatus(input)
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect(state.rows.get("resource_a")).toMatchObject({ status: "inactive", version: 2 });
    expect(state.rows.get("resource_b")).toMatchObject({ status: "inactive", version: 2 });
    expect(state.versionRows).toHaveLength(2);
    expect(state.outbox).toHaveLength(2);
  });
});
