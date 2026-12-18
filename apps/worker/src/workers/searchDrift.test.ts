import { type Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { type SellerStatusResolver } from "@lumenbazaar/shared";
import { type PrismaClient } from "@prisma/client";

import { enqueueSearchDriftScan } from "../jobQueue.js";
import { searchSyncSchemaV1 } from "../schemas.js";
import { validateJobEnvelope } from "../validation.js";
import { buildSearchBody, handleResourceIndexing } from "./resourceIndexing.js";
import { handleSearchSync, type SearchSyncJobData } from "./searchSync.js";
import { type SearchDriftSummary } from "./searchDrift.js";

const NOW = new Date("2026-12-17T00:00:00.000Z");
const DAY_MS = 86_400_000;

type TestResource = {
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

type TestDocument = {
  resourceId: string;
  sellerId: string;
  body: string;
  ranking: Record<string, unknown>;
  indexedAt: Date | null;
  stale: boolean;
  createdAt: Date;
  updatedAt: Date;
};

function resource(overrides: Partial<TestResource> & { id: string }): TestResource {
  return {
    sellerId: "seller_1",
    name: `Resource ${overrides.id}`,
    description: "Synthetic test resource",
    type: "http",
    network: "stellar:testnet",
    assetCode: "USDC",
    routeTemplate: `/${overrides.id}`,
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    extensions: {},
    status: "active",
    version: 1,
    createdAt: new Date(NOW.getTime() - 30 * DAY_MS),
    updatedAt: new Date(NOW.getTime() - DAY_MS),
    deletedAt: null,
    purgedAt: null,
    ...overrides
  };
}

function documentFor(owner: TestResource, overrides: Partial<TestDocument> = {}): TestDocument {
  return {
    resourceId: owner.id,
    sellerId: owner.sellerId,
    body: buildSearchBody(owner),
    ranking: {},
    indexedAt: new Date(owner.updatedAt.getTime() + 60_000),
    stale: false,
    createdAt: new Date(owner.createdAt.getTime() + 60_000),
    updatedAt: new Date(owner.updatedAt.getTime() + 60_000),
    ...overrides
  };
}

/**
 * In-memory catalog + index with Prisma-shaped reads. Writes throw, so a
 * passing scan proves detection never mutates catalog or index records.
 */
function fakeDb(resources: TestResource[], documents: TestDocument[]) {
  const catalogEvents: Array<Record<string, unknown>> = [];
  const findManyCalls: Array<Record<string, unknown>> = [];
  const write = (name: string) =>
    vi.fn(async () => {
      throw new Error(`detection must not call ${name}`);
    });
  const db = {
    resource: {
      findMany: async (args: {
        where: {
          createdAt: { lte: Date };
          network?: string;
          id?: { gt: string };
        };
        take: number;
      }) => {
        findManyCalls.push({ model: "resource", ...args });
        return resources
          .filter(
            (row) =>
              row.createdAt.getTime() <= args.where.createdAt.lte.getTime() &&
              (args.where.network === undefined || row.network === args.where.network) &&
              (args.where.id === undefined || row.id > args.where.id.gt)
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, args.take)
          .map((row) => ({
            ...row,
            searchDocument: documents.find((doc) => doc.resourceId === row.id) ?? null
          }));
      },
      findUnique: async ({ where }: { where: { id: string } }) =>
        resources.find((row) => row.id === where.id) ?? null,
      create: write("resource.create"),
      update: write("resource.update"),
      updateMany: write("resource.updateMany"),
      delete: write("resource.delete")
    },
    searchDocument: {
      findMany: async (args: {
        where: {
          createdAt: { lte: Date };
          resource?: { network: string };
          resourceId?: { gt: string };
        };
        take: number;
      }) => {
        findManyCalls.push({ model: "searchDocument", ...args });
        return documents
          .filter((doc) => {
            const owner = resources.find((row) => row.id === doc.resourceId);
            return (
              doc.createdAt.getTime() <= args.where.createdAt.lte.getTime() &&
              (args.where.resource === undefined ||
                owner?.network === args.where.resource.network) &&
              (args.where.resourceId === undefined || doc.resourceId > args.where.resourceId.gt)
            );
          })
          .sort((a, b) => a.resourceId.localeCompare(b.resourceId))
          .slice(0, args.take)
          .map((doc) => ({
            ...doc,
            resource: resources.find((row) => row.id === doc.resourceId) ?? null
          }));
      },
      upsert: write("searchDocument.upsert"),
      update: write("searchDocument.update"),
      updateMany: write("searchDocument.updateMany"),
      delete: write("searchDocument.delete")
    },
    catalogEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        catalogEvents.push(data);
        return data;
      }
    }
  };
  return {
    db: db as unknown as PrismaClient,
    catalogEvents,
    findManyCalls,
    writes: [
      db.resource.create,
      db.resource.update,
      db.resource.updateMany,
      db.resource.delete,
      db.searchDocument.upsert,
      db.searchDocument.update,
      db.searchDocument.updateMany,
      db.searchDocument.delete
    ]
  };
}

type QueuedJob = {
  name: string;
  data: { payload: Record<string, unknown> };
  opts: { jobId?: string };
};

/** BullMQ-shaped queue with jobId deduplication, as BullMQ itself behaves. */
function fakeQueue(options: { failFor?: (job: QueuedJob) => boolean } = {}) {
  const jobs = new Map<string, QueuedJob>();
  const added: QueuedJob[] = [];
  let sequence = 0;
  const queue = {
    add: async (name: string, data: QueuedJob["data"], opts: QueuedJob["opts"] = {}) => {
      const job: QueuedJob = { name, data, opts };
      if (options.failFor?.(job)) {
        throw new Error("queue unavailable");
      }
      const jobId = opts.jobId ?? `job_${(sequence += 1)}`;
      const existing = jobs.get(jobId);
      if (existing !== undefined) {
        return existing;
      }
      jobs.set(jobId, job);
      added.push(job);
      return job;
    }
  };
  return { queue: queue as unknown as Queue, jobs, added };
}

function driftJob(data: SearchSyncJobData) {
  return { id: "job_drift", data, log: vi.fn(async () => undefined) } as never;
}

type Harness = ReturnType<typeof fakeDb> & {
  indexing: ReturnType<typeof fakeQueue>;
  sync: ReturnType<typeof fakeQueue>;
  metrics: SearchDriftSummary[];
  deps: Parameters<typeof handleSearchSync>[1];
};

function harness(
  resources: TestResource[],
  documents: TestDocument[],
  options: {
    indexingFailFor?: (job: QueuedJob) => boolean;
    resolveSellerStatus?: SellerStatusResolver;
  } = {}
): Harness {
  const fake = fakeDb(resources, documents);
  const indexing = fakeQueue({ failFor: options.indexingFailFor });
  const sync = fakeQueue();
  const metrics: SearchDriftSummary[] = [];
  return {
    ...fake,
    indexing,
    sync,
    metrics,
    deps: {
      db: fake.db,
      repairQueues: {
        resourceIndexing: indexing.queue,
        searchSync: sync.queue
      },
      resolveSellerStatus: options.resolveSellerStatus,
      driftMetrics: {
        recordSearchDrift: (summary) => metrics.push(summary)
      },
      now: () => NOW
    }
  };
}

/** Process detect_drift jobs (including continuations) until none remain. */
async function runScan(h: Harness, initial: SearchSyncJobData): Promise<void> {
  // Continuations from earlier scans in the same harness are already done.
  const processed = new Set<QueuedJob>(h.sync.added);
  await handleSearchSync(driftJob(initial), h.deps);
  for (;;) {
    const next = h.sync.added.find(
      (job) => job.data.payload.action === "detect_drift" && !processed.has(job)
    );
    if (next === undefined) {
      return;
    }
    processed.add(next);
    await handleSearchSync(driftJob(next.data.payload as SearchSyncJobData), h.deps);
  }
}

function driftEvent(h: Harness) {
  return h.catalogEvents.find((event) => event.type === "search_drift");
}

describe("search index drift detection", () => {
  it("classifies missing, stale, and orphaned documents and publishes counts with oldest age", async () => {
    const healthy = resource({ id: "res_healthy" });
    const missing = resource({
      id: "res_missing",
      updatedAt: new Date(NOW.getTime() - 10 * DAY_MS)
    });
    const staleBody = resource({ id: "res_stale_body" });
    const staleFlag = resource({ id: "res_stale_flag" });
    const staleVersion = resource({
      id: "res_stale_version",
      version: 3,
      updatedAt: new Date(NOW.getTime() - 2 * DAY_MS)
    });
    const orphanInactive = resource({ id: "res_orphan_inactive", status: "inactive" });
    const orphanDeleted = resource({
      id: "res_orphan_deleted",
      deletedAt: new Date(NOW.getTime() - DAY_MS)
    });
    const inactiveNoDoc = resource({ id: "res_inactive_nodoc", status: "draft" });
    const inactiveStaleDoc = resource({ id: "res_inactive_stale", status: "inactive" });
    const resources = [
      healthy,
      missing,
      staleBody,
      staleFlag,
      staleVersion,
      orphanInactive,
      orphanDeleted,
      inactiveNoDoc,
      inactiveStaleDoc
    ];
    const documents = [
      documentFor(healthy),
      documentFor(staleBody, { body: "outdated body" }),
      documentFor(staleFlag, { stale: true }),
      documentFor(staleVersion, {
        indexedAt: new Date(NOW.getTime() - 5 * DAY_MS),
        updatedAt: new Date(NOW.getTime() - 5 * DAY_MS)
      }),
      documentFor(orphanInactive),
      documentFor(orphanDeleted),
      documentFor(inactiveStaleDoc, { stale: true })
    ];
    const catalogBefore = structuredClone(resources);
    const indexBefore = structuredClone(documents);
    const h = harness(resources, documents);

    await runScan(h, { action: "detect_drift", scanId: "scan_classes", batchSize: 3 });

    // 1 missing + 3 stale (body, flag, indexed-before-update) + 2 orphaned.
    // The draft without a document and the inactive resource whose document
    // is already stale are not drift.
    expect(h.metrics).toHaveLength(1);
    expect(h.metrics[0]).toMatchObject({
      scanId: "scan_classes",
      complete: true,
      counts: { missing: 1, stale: 3, orphaned: 2 },
      scannedCatalog: resources.length,
      scannedIndex: documents.length,
      repairsEnqueued: 6,
      repairFailures: 0,
      oldestDriftAgeMs: 10 * DAY_MS
    });
    expect(driftEvent(h)).toMatchObject({
      type: "search_drift",
      status: "success",
      metadata: expect.objectContaining({
        counts: { missing: 1, stale: 3, orphaned: 2 },
        oldestDriftAgeMs: 10 * DAY_MS,
        repairsEnqueued: 6
      })
    });

    const indexingRepairs = h.indexing.added.map((job) => job.data.payload.resourceId);
    expect(indexingRepairs.sort()).toEqual([
      "res_missing",
      "res_stale_body",
      "res_stale_flag",
      "res_stale_version"
    ]);
    const orphanRepairs = h.sync.added
      .filter((job) => job.data.payload.action === "mark_stale")
      .map((job) => job.data.payload.resourceId);
    expect(orphanRepairs.sort()).toEqual(["res_orphan_deleted", "res_orphan_inactive"]);

    // Catalog remains the source of truth: detection mutated nothing.
    expect(resources).toEqual(catalogBefore);
    expect(documents).toEqual(indexBefore);
    for (const write of h.writes) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it("bounds each batch and resumes from the cursor after a restart", async () => {
    const resources = ["res_a", "res_b", "res_c", "res_d", "res_e"].map((id) => resource({ id }));
    const h = harness(resources, []);

    await handleSearchSync(
      driftJob({ action: "detect_drift", scanId: "scan_cursor", batchSize: 2 }),
      h.deps
    );

    const continuation = h.sync.added.find((job) => job.data.payload.action === "detect_drift");
    expect(continuation?.data.payload).toMatchObject({
      scanId: "scan_cursor",
      phase: "catalog",
      cursor: "res_b",
      counts: { missing: 2, stale: 0, orphaned: 0 },
      scannedCatalog: 2
    });
    expect(h.metrics).toHaveLength(0);

    // Simulate a worker restart: a fresh dependency set resumes purely from
    // the continuation payload.
    const restarted = harness(resources, []);
    restarted.indexing.added.push(...h.indexing.added);
    for (const [jobId, job] of h.indexing.jobs) {
      restarted.indexing.jobs.set(jobId, job);
    }
    await runScan(restarted, continuation?.data.payload as SearchSyncJobData);

    expect(restarted.metrics).toHaveLength(1);
    expect(restarted.metrics[0]).toMatchObject({
      counts: { missing: 5, stale: 0, orphaned: 0 },
      scannedCatalog: 5,
      repairsEnqueued: 5
    });
    for (const call of [...h.findManyCalls, ...restarted.findManyCalls]) {
      expect(call.take).toBe(2);
    }
  });

  it("does not enqueue duplicate repairs on repeated scans of the same drift", async () => {
    const missing = resource({ id: "res_missing" });
    const orphan = resource({ id: "res_orphan", status: "inactive" });
    const h = harness([missing, orphan], [documentFor(orphan)]);

    await runScan(h, { action: "detect_drift", scanId: "scan_first" });
    const indexingAfterFirst = h.indexing.added.length;
    const orphanAfterFirst = h.sync.added.filter(
      (job) => job.data.payload.action === "mark_stale"
    ).length;
    expect(indexingAfterFirst).toBe(1);
    expect(orphanAfterFirst).toBe(1);

    await runScan(h, { action: "detect_drift", scanId: "scan_second" });

    expect(h.indexing.added).toHaveLength(indexingAfterFirst);
    expect(h.sync.added.filter((job) => job.data.payload.action === "mark_stale")).toHaveLength(
      orphanAfterFirst
    );
    // Drift is still reported on the repeated scan.
    expect(h.metrics).toHaveLength(2);
    expect(h.metrics[1]?.counts).toEqual({ missing: 1, stale: 0, orphaned: 1 });
  });

  it("enqueues a new repair when the catalog version moves on", async () => {
    const missing = resource({ id: "res_missing", version: 1 });
    const h = harness([missing], []);
    await runScan(h, { action: "detect_drift", scanId: "scan_v1" });
    expect(h.indexing.added).toHaveLength(1);

    missing.version = 2;
    missing.updatedAt = new Date(NOW.getTime() - 60_000);
    await runScan(h, { action: "detect_drift", scanId: "scan_v2" });
    expect(h.indexing.added).toHaveLength(2);
    expect(h.indexing.added[1]?.opts.jobId).not.toBe(h.indexing.added[0]?.opts.jobId);
  });

  it("continues past a failed repair enqueue and retries it on the next scan", async () => {
    const failing = resource({ id: "res_a_failing" });
    const other = resource({ id: "res_b_other" });
    let failOnce = true;
    const h = harness([failing, other], [], {
      indexingFailFor: (job) => {
        if (job.data.payload.resourceId === "res_a_failing" && failOnce) {
          failOnce = false;
          return true;
        }
        return false;
      }
    });

    await runScan(h, { action: "detect_drift", scanId: "scan_partial" });

    expect(h.metrics[0]).toMatchObject({
      counts: { missing: 2, stale: 0, orphaned: 0 },
      repairsEnqueued: 1,
      repairFailures: 1
    });
    expect(driftEvent(h)).toMatchObject({ status: "partial" });
    expect(h.indexing.added.map((job) => job.data.payload.resourceId)).toEqual(["res_b_other"]);

    await runScan(h, { action: "detect_drift", scanId: "scan_partial_retry" });
    expect(h.indexing.added.map((job) => job.data.payload.resourceId).sort()).toEqual([
      "res_a_failing",
      "res_b_other"
    ]);
    expect(h.metrics[1]).toMatchObject({ repairsEnqueued: 2, repairFailures: 0 });
  });

  it("retries a failed batch from the same cursor without duplicating repairs", async () => {
    const resources = ["res_a", "res_b", "res_c"].map((id) => resource({ id }));
    const h = harness(resources, []);
    const originalFindMany = (h.deps?.db as PrismaClient).resource.findMany;
    let calls = 0;
    (h.deps?.db as PrismaClient).resource.findMany = (async (
      args: Parameters<typeof originalFindMany>[0]
    ) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("database unavailable");
      }
      return originalFindMany(args);
    }) as typeof originalFindMany;

    await handleSearchSync(
      driftJob({ action: "detect_drift", scanId: "scan_batch_fail", batchSize: 2 }),
      h.deps
    );
    const continuation = h.sync.added.find((job) => job.data.payload.action === "detect_drift");
    const payload = continuation?.data.payload as SearchSyncJobData;
    expect(payload.cursor).toBe("res_b");

    await expect(handleSearchSync(driftJob(payload), h.deps)).rejects.toThrow(
      "database unavailable"
    );
    // Retry of the same batch (as BullMQ would) resumes and completes.
    await runScan(h, payload);

    expect(h.metrics).toHaveLength(1);
    expect(h.metrics[0]).toMatchObject({
      counts: { missing: 3, stale: 0, orphaned: 0 },
      scannedCatalog: 3
    });
    expect(h.indexing.added).toHaveLength(3);
  });

  it("excludes records created after the snapshot bound", async () => {
    const before = resource({ id: "res_before" });
    const after = resource({
      id: "res_after",
      createdAt: new Date(NOW.getTime() + DAY_MS),
      updatedAt: new Date(NOW.getTime() + DAY_MS)
    });
    const orphanAfter = resource({ id: "res_orphan_after", status: "inactive" });
    const h = harness(
      [before, after, orphanAfter],
      [
        documentFor(orphanAfter, {
          createdAt: new Date(NOW.getTime() + DAY_MS),
          updatedAt: new Date(NOW.getTime() + DAY_MS)
        })
      ]
    );

    await runScan(h, { action: "detect_drift", scanId: "scan_snapshot" });

    expect(h.metrics[0]).toMatchObject({
      counts: { missing: 1, stale: 0, orphaned: 0 },
      scannedCatalog: 2,
      scannedIndex: 0
    });
  });

  it("counts drift for suspended sellers without enqueueing a repair", async () => {
    const missing = resource({ id: "res_suspended", sellerId: "seller_suspended" });
    const resolveSellerStatus: SellerStatusResolver = async () => ({
      status: "suspended",
      suspendedAt: NOW.toISOString(),
      suspensionReason: "operator review"
    });
    const h = harness([missing], [], { resolveSellerStatus });

    await runScan(h, { action: "detect_drift", scanId: "scan_suspended" });

    expect(h.metrics[0]).toMatchObject({
      counts: { missing: 1, stale: 0, orphaned: 0 },
      repairsEnqueued: 0,
      skippedSuspended: 1
    });
    expect(h.indexing.added).toHaveLength(0);
  });

  it("fails closed on unsupported scan state and missing repair queues", async () => {
    const h = harness([], []);
    await expect(
      handleSearchSync(driftJob({ action: "detect_drift", batchSize: 0 }), h.deps)
    ).rejects.toThrow(/batchSize/);
    await expect(
      handleSearchSync(driftJob({ action: "detect_drift", batchSize: 501 }), h.deps)
    ).rejects.toThrow(/batchSize/);
    await expect(
      handleSearchSync(driftJob({ action: "detect_drift", network: "solana:mainnet" }), h.deps)
    ).rejects.toThrow(/Unsupported network/);
    await expect(
      handleSearchSync(driftJob({ action: "detect_drift", snapshotAt: "not-a-date" }), h.deps)
    ).rejects.toThrow(/snapshot/);
    await expect(
      handleSearchSync(
        driftJob({
          action: "detect_drift",
          phase: "sideways" as never
        }),
        h.deps
      )
    ).rejects.toThrow(/phase/);
    await expect(
      handleSearchSync(driftJob({ action: "detect_drift" }), { db: h.deps?.db })
    ).rejects.toThrow(/repair queues/);
    await expect(
      handleSearchSync(driftJob({ action: "explode" } as never), h.deps)
    ).rejects.toThrow(/Unsupported search sync action/);
  });

  it("accepts enveloped jobs and validates continuation payloads against the schema", async () => {
    const missing = resource({ id: "res_missing" });
    const h = harness([missing], []);

    await enqueueSearchDriftScan(h.sync.queue, { scanId: "scan_envelope", batchSize: 1 });
    const initial = h.sync.added[0];
    expect(initial).toBeDefined();
    expect(validateJobEnvelope(initial?.data).success).toBe(true);
    // Re-enqueueing the same scan is a no-op.
    await enqueueSearchDriftScan(h.sync.queue, { scanId: "scan_envelope", batchSize: 1 });
    expect(h.sync.added).toHaveLength(1);

    await handleSearchSync(
      { id: "job_envelope", data: initial?.data, log: vi.fn(async () => undefined) } as never,
      h.deps
    );
    const continuation = h.sync.added.find(
      (job) => job !== initial && job.data.payload.action === "detect_drift"
    );
    expect(continuation).toBeDefined();
    expect(searchSyncSchemaV1.parse(continuation?.data.payload)).toMatchObject({
      action: "detect_drift",
      phase: "catalog",
      cursor: "res_missing"
    });
    expect(validateJobEnvelope(continuation?.data).success).toBe(true);
  });

  it("repair jobs repair through the existing indexing and mark-stale handlers", async () => {
    const missing = resource({ id: "res_missing" });
    const orphan = resource({ id: "res_orphan", status: "inactive" });
    const h = harness([missing, orphan], [documentFor(orphan)]);
    await runScan(h, { action: "detect_drift", scanId: "scan_repairs" });

    const upsert = vi.fn(async () => ({}));
    const update = vi.fn(async () => ({}));
    const repairDb = {
      resource: { findUnique: async () => missing },
      searchDocument: { upsert, update },
      catalogEvent: { create: async () => ({}) }
    } as unknown as PrismaClient;

    const indexingJob = h.indexing.added[0];
    await handleResourceIndexing(
      {
        id: "job_repair",
        data: indexingJob?.data,
        log: vi.fn(async () => undefined)
      } as never,
      { db: repairDb }
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { resourceId: "res_missing" } })
    );

    const orphanJob = h.sync.added.find((job) => job.data.payload.action === "mark_stale");
    await handleSearchSync(
      {
        id: "job_orphan_repair",
        data: orphanJob?.data,
        log: vi.fn(async () => undefined)
      } as never,
      { db: repairDb }
    );
    expect(update).toHaveBeenCalledWith({
      where: { resourceId: "res_orphan" },
      data: { stale: true }
    });
  });
});
