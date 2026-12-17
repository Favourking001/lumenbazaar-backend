/**
 * Unit tests for the resumable full catalog reindex worker.
 *
 * All tests use synthetic in-memory data only. No secrets, keys, or real
 * credentials are used.
 */

import { describe, expect, it, vi } from "vitest";
import { type Job } from "bullmq";
import { type PrismaClient } from "@prisma/client";

import {
  handleCatalogReindex,
  REINDEX_LEASE_TTL_MS,
  REINDEX_DEFAULT_BATCH_SIZE,
  type CatalogReindexJobData
} from "./catalogReindex.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW = new Date("2026-12-17T12:00:00.000Z");

function makeJob(data: CatalogReindexJobData) {
  return {
    id: "job_test",
    data,
    log: vi.fn(async (_msg: string) => undefined)
  } as unknown as Job<CatalogReindexJobData>;
}

type FakeRun = {
  id: string;
  status: string;
  cursor: string | null;
  indexedCount: number;
  failedCount: number;
  batchSize: number;
  workerId: string;
  leaseExpiresAt: Date;
  cancelledAt: Date | null;
  cancelledBy: string | null;
  completedAt: Date | null;
  startedAt: Date;
  updatedAt: Date;
};

type FakeCatalogEvent = {
  type: string;
  status: string;
  reason: string | null;
  metadata: Record<string, unknown>;
};

type FakeResource = {
  id: string;
  sellerId: string;
  name: string;
  description: string;
  type: string;
  network: string;
  assetCode: string;
  routeTemplate: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  extensions: Record<string, unknown>;
  status: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  purgedAt: Date | null;
};

function makeResource(id: string, overrides: Partial<FakeResource> = {}): FakeResource {
  return {
    id,
    sellerId: "seller_1",
    name: `Resource ${id}`,
    description: "Synthetic test resource",
    type: "http",
    network: "stellar:testnet",
    assetCode: "USDC",
    routeTemplate: `/${id}`,
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    extensions: {},
    status: "active",
    version: 1,
    createdAt: new Date(NOW.getTime() - 86400000),
    updatedAt: new Date(NOW.getTime() - 3600000),
    deletedAt: null,
    purgedAt: null,
    ...overrides
  };
}

type FakeDb = {
  catalogReindexRun: {
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  resource: {
    findMany: ReturnType<typeof vi.fn>;
  };
  searchDocument: {
    upsert: ReturnType<typeof vi.fn>;
  };
  catalogEvent: {
    create: ReturnType<typeof vi.fn>;
  };
  _runs: FakeRun[];
  _events: FakeCatalogEvent[];
  _upserts: Array<{ where: unknown; create: unknown; update: unknown }>;
};

function makeFakeDb(resources: FakeResource[], initialRun?: Partial<FakeRun>): FakeDb {
  const runs: FakeRun[] = [];
  if (initialRun !== undefined) {
    runs.push({
      id: "run_initial",
      status: "running",
      cursor: null,
      indexedCount: 0,
      failedCount: 0,
      batchSize: REINDEX_DEFAULT_BATCH_SIZE,
      workerId: "worker_initial",
      leaseExpiresAt: new Date(NOW.getTime() + REINDEX_LEASE_TTL_MS),
      cancelledAt: null,
      cancelledBy: null,
      completedAt: null,
      startedAt: NOW,
      updatedAt: NOW,
      ...initialRun
    });
  }
  const events: FakeCatalogEvent[] = [];
  const upserts: Array<{ where: unknown; create: unknown; update: unknown }> = [];

  const db: FakeDb = {
    _runs: runs,
    _events: events,
    _upserts: upserts,
    catalogReindexRun: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        return runs.find((r) => r.id === where.id) ?? null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { status: string } }) => {
        return runs.find((r) => r.status === where.status) ?? null;
      }),
      create: vi.fn(async ({ data }: { data: Omit<FakeRun, "id"> & { id?: string } }) => {
        const run: FakeRun = { id: `run_${runs.length + 1}`, ...data } as FakeRun;
        runs.push(run);
        return run;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Partial<FakeRun> }) => {
          const run = runs.find((r) => r.id === where.id);
          if (run === undefined) throw new Error(`Run not found: ${where.id}`);
          Object.assign(run, data);
          return run;
        }
      )
    },
    resource: {
      findMany: vi.fn(
        async (args: {
          where: {
            status: string;
            deletedAt: null;
            purgedAt: null;
            id?: { gt: string };
          };
          orderBy: { id: "asc" };
          take: number;
        }) => {
          return resources
            .filter(
              (r) =>
                r.status === "active" &&
                r.deletedAt === null &&
                r.purgedAt === null &&
                (args.where.id === undefined || r.id > args.where.id.gt)
            )
            .sort((a, b) => a.id.localeCompare(b.id))
            .slice(0, args.take);
        }
      )
    },
    searchDocument: {
      upsert: vi.fn(async (args: { where: unknown; create: unknown; update: unknown }) => {
        upserts.push(args);
        return {};
      })
    },
    catalogEvent: {
      create: vi.fn(async ({ data }: { data: FakeCatalogEvent }) => {
        events.push(data);
        return data;
      })
    }
  };

  return db;
}

// ---------------------------------------------------------------------------
// full_reindex: new run
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – full_reindex new run", () => {
  it("creates a run, processes all resources when catalog fits in one batch, marks completed", async () => {
    const resources = [makeResource("res_a"), makeResource("res_b"), makeResource("res_c")];
    const db = makeFakeDb(resources);

    const summary = await handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 10 }), {
      db: db as unknown as PrismaClient,
      now: () => NOW
    });

    expect(summary.status).toBe("completed");
    expect(summary.indexedCount).toBe(3);
    expect(summary.failedCount).toBe(0);
    expect(db._upserts).toHaveLength(3);
    // Completion event recorded
    expect(db._events).toHaveLength(1);
    expect(db._events[0]).toMatchObject({
      type: "catalog_reindex",
      status: "success",
      metadata: expect.objectContaining({ indexedCount: 3, failedCount: 0 })
    });
  });

  it("sets cursor to the last processed resource id when batch fills", async () => {
    const resources = [makeResource("res_a"), makeResource("res_b"), makeResource("res_c")];
    const db = makeFakeDb(resources);

    const summary = await handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 2 }), {
      db: db as unknown as PrismaClient,
      now: () => NOW
    });

    expect(summary.status).toBe("running");
    expect(summary.cursor).toBe("res_b");
    expect(summary.indexedCount).toBe(2);
    // No completion event yet
    expect(db._events).toHaveLength(0);
  });

  it("resumes from committed cursor on restart", async () => {
    const resources = [
      makeResource("res_a"),
      makeResource("res_b"),
      makeResource("res_c"),
      makeResource("res_d")
    ];
    const db = makeFakeDb(resources);

    // First batch: processes res_a, res_b
    const first = await handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 2 }), {
      db: db as unknown as PrismaClient,
      now: () => NOW
    });
    expect(first.cursor).toBe("res_b");
    const runId = first.runId;

    // Simulate restart — resume from committed run record
    const second = await handleCatalogReindex(
      makeJob({ action: "full_reindex", runId, batchSize: 2 }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );
    expect(second.cursor).toBe("res_d");
    expect(second.indexedCount).toBe(4);

    // Final batch — no more resources
    const third = await handleCatalogReindex(
      makeJob({ action: "full_reindex", runId, batchSize: 2 }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );
    expect(third.status).toBe("completed");
    expect(third.indexedCount).toBe(4);
    expect(db._upserts).toHaveLength(4);
    expect(db._events).toHaveLength(1);
    expect(db._events[0]).toMatchObject({ status: "success" });
  });
});

// ---------------------------------------------------------------------------
// full_reindex: single-active-run guard
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – single-active-run guard", () => {
  it("rejects a new run when a live run already exists", async () => {
    const db = makeFakeDb([], {
      status: "running",
      leaseExpiresAt: new Date(NOW.getTime() + REINDEX_LEASE_TTL_MS) // still valid
    });

    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex" }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/already running/);
  });

  it("takes over a stale lease (expired leaseExpiresAt)", async () => {
    const resources = [makeResource("res_a")];
    // Stale run: lease expired 10s ago
    const db = makeFakeDb(resources, {
      status: "running",
      leaseExpiresAt: new Date(NOW.getTime() - 10_000)
    });

    // Should succeed by taking over
    const summary = await handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 10 }), {
      db: db as unknown as PrismaClient,
      now: () => NOW,
      leaseTtlMs: REINDEX_LEASE_TTL_MS
    });

    expect(summary.status).toBe("completed");
    expect(summary.indexedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// cancel_reindex
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – cancel_reindex", () => {
  it("cancels a running run and writes an audit event", async () => {
    const db = makeFakeDb([], { id: "run_target", status: "running" });

    const summary = await handleCatalogReindex(
      makeJob({ action: "cancel_reindex", runId: "run_target", cancelledBy: "operator_1" }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );

    expect(summary.status).toBe("cancelled");
    expect(db._runs[0]?.status).toBe("cancelled");
    expect(db._runs[0]?.cancelledBy).toBe("operator_1");
    expect(db._events).toHaveLength(1);
    expect(db._events[0]).toMatchObject({
      type: "catalog_reindex",
      status: "cancelled",
      metadata: expect.objectContaining({ runId: "run_target", cancelledBy: "operator_1" })
    });
  });

  it("is a no-op when the run is already in a terminal state", async () => {
    const db = makeFakeDb([], { id: "run_done", status: "completed" });

    const summary = await handleCatalogReindex(
      makeJob({ action: "cancel_reindex", runId: "run_done" }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );

    // Returns the existing terminal run without writing a new event
    expect(summary.status).toBe("completed");
    expect(db._events).toHaveLength(0);
  });

  it("throws when cancel_reindex is called without a runId", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "cancel_reindex" }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/runId/);
  });

  it("stops processing new resources when a run is cancelled mid-batch", async () => {
    // Three resources; cancellation is signalled after the first is indexed.
    let callCount = 0;
    const resources = [makeResource("res_a"), makeResource("res_b"), makeResource("res_c")];
    const db = makeFakeDb(resources, { id: "run_live", status: "running", cursor: null });

    // Intercept findUnique to simulate cancellation after first document
    const originalFindUnique = db.catalogReindexRun.findUnique;
    db.catalogReindexRun.findUnique = vi.fn(async (args: { where: { id: string } }) => {
      callCount += 1;
      // On the second cancellation check (inside-batch, after res_a indexed), flip to cancelled
      if (callCount >= 2) {
        const run = db._runs.find((r) => r.id === args.where.id);
        if (run !== undefined) {
          run.status = "cancelled";
          run.cancelledAt = NOW;
        }
      }
      return originalFindUnique(args);
    });

    // Run the batch — it should stop after detecting cancellation
    const summary = await handleCatalogReindex(
      makeJob({ action: "full_reindex", runId: "run_live", batchSize: 10 }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );

    // Some resources may have been indexed before cancellation was observed,
    // but not all three.
    expect(summary.status).toBe("cancelled");
    expect(db._upserts.length).toBeLessThan(3);
  });
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – validation", () => {
  it("rejects an invalid action", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "explode" as never }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/Unsupported catalog reindex action/);
  });

  it("rejects batchSize below 1", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 0 }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/batchSize/);
  });

  it("rejects batchSize above 500", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex", batchSize: 501 }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/batchSize/);
  });

  it("rejects an empty runId string", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex", runId: "" }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/runId/);
  });
});

// ---------------------------------------------------------------------------
// Suspended sellers
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – suspended sellers", () => {
  it("skips resources belonging to suspended sellers without counting as failures", async () => {
    const resources = [
      makeResource("res_active", { sellerId: "seller_ok" }),
      makeResource("res_suspended", { sellerId: "seller_suspended" })
    ];
    const db = makeFakeDb(resources);

    const summary = await handleCatalogReindex(
      makeJob({ action: "full_reindex", batchSize: 10 }),
      {
        db: db as unknown as PrismaClient,
        now: () => NOW,
        resolveSellerStatus: async (sellerId) => {
          if (sellerId === "seller_suspended") {
            return { status: "suspended", suspendedAt: NOW.toISOString(), suspensionReason: "test" };
          }
          return null;
        }
      }
    );

    expect(summary.status).toBe("completed");
    expect(summary.indexedCount).toBe(1);
    expect(summary.failedCount).toBe(0);
    expect(db._upserts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Error resilience
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – error resilience", () => {
  it("counts failed resources without aborting the batch", async () => {
    const resources = [makeResource("res_ok"), makeResource("res_fail"), makeResource("res_ok2")];
    const db = makeFakeDb(resources);

    // Make the second upsert throw
    let upsertCalls = 0;
    db.searchDocument.upsert = vi.fn(async (args: unknown) => {
      upsertCalls += 1;
      if (upsertCalls === 2) throw new Error("db unavailable");
      db._upserts.push(args as { where: unknown; create: unknown; update: unknown });
      return {};
    });

    const summary = await handleCatalogReindex(
      makeJob({ action: "full_reindex", batchSize: 10 }),
      { db: db as unknown as PrismaClient, now: () => NOW }
    );

    expect(summary.status).toBe("completed");
    expect(summary.indexedCount).toBe(2);
    expect(summary.failedCount).toBe(1);
    // Completion event status should reflect partial success
    expect(db._events[0]).toMatchObject({ status: "partial" });
  });

  it("throws when run record is not found for a given runId", async () => {
    const db = makeFakeDb([]);
    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex", runId: "run_ghost" }), {
        db: db as unknown as PrismaClient,
        now: () => NOW
      })
    ).rejects.toThrow(/not found/);
  });
});

// ---------------------------------------------------------------------------
// Lease renewal
// ---------------------------------------------------------------------------

describe("handleCatalogReindex – lease renewal", () => {
  it("extends leaseExpiresAt after committing a batch", async () => {
    const resources = [makeResource("res_a"), makeResource("res_b"), makeResource("res_c")];
    const db = makeFakeDb(resources);
    const leaseTtlMs = 5000;

    const summary = await handleCatalogReindex(
      makeJob({ action: "full_reindex", batchSize: 10 }),
      { db: db as unknown as PrismaClient, now: () => NOW, leaseTtlMs }
    );

    expect(summary.leaseExpiresAt.getTime()).toBe(NOW.getTime() + leaseTtlMs);
  });
});
