import { PrismaClient } from "@prisma/client";
import { type Queue } from "bullmq";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSearchSync, type SearchSyncJobData } from "./searchSync.js";

/**
 * Integration coverage for search index drift detection against a real
 * Postgres catalog. Gated on CATALOG_PERSISTENCE_TEST_DATABASE_URL like the
 * other catalog persistence integration tests; the queue side uses an
 * in-memory BullMQ-shaped queue with jobId deduplication.
 */
const databaseUrl = process.env.CATALOG_PERSISTENCE_TEST_DATABASE_URL;
const describePostgres = databaseUrl === undefined ? describe.skip : describe;

type QueuedJob = {
  name: string;
  data: { payload: Record<string, unknown> };
  opts: { jobId?: string };
};

function fakeQueue() {
  const jobs = new Map<string, QueuedJob>();
  const added: QueuedJob[] = [];
  let sequence = 0;
  const queue = {
    add: async (name: string, data: QueuedJob["data"], opts: QueuedJob["opts"] = {}) => {
      const jobId = opts.jobId ?? `job_${(sequence += 1)}`;
      const existing = jobs.get(jobId);
      if (existing !== undefined) {
        return existing;
      }
      const job: QueuedJob = { name, data, opts };
      jobs.set(jobId, job);
      added.push(job);
      return job;
    }
  };
  return { queue: queue as unknown as Queue, added };
}

describePostgres("search index drift detection (postgres)", () => {
  const client = new PrismaClient({
    datasources: { db: { url: databaseUrl ?? "postgresql://integration-test-is-disabled" } }
  });

  beforeEach(async () => {
    await client.searchDocument.deleteMany();
    await client.catalogEvent.deleteMany();
    await client.resource.deleteMany();
    await client.seller.deleteMany();
  });

  afterAll(async () => {
    await client.$disconnect();
  });

  async function seedResource(
    sellerId: string,
    id: string,
    status: string,
    documentBody: string | null
  ) {
    const resource = await client.resource.create({
      data: {
        id,
        sellerId,
        type: "http",
        name: `Resource ${id}`,
        description: "Synthetic drift integration resource",
        url: `https://example.test/${id}`,
        routeTemplate: `/${id}`,
        network: "stellar:testnet",
        payTo: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        assetCode: "USDC",
        assetIssuer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        amount: "1.0000000",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: {} },
        extensions: {},
        status
      }
    });
    if (documentBody !== null) {
      await client.searchDocument.create({
        data: {
          resourceId: id,
          sellerId,
          body: documentBody,
          ranking: {},
          indexedAt: new Date(),
          stale: false
        }
      });
    }
    return resource;
  }

  it("classifies each drift class, enqueues idempotent repairs, and leaves the catalog untouched", async () => {
    const seller = await client.seller.create({
      data: {
        displayName: "Drift Seller",
        walletAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        domain: "drift.example"
      }
    });
    await seedResource(seller.id, "drift_missing", "active", null);
    await seedResource(seller.id, "drift_stale", "active", "outdated body");
    await seedResource(seller.id, "drift_orphan", "inactive", "orphaned body");
    const catalogBefore = await client.resource.findMany({ orderBy: { id: "asc" } });
    const indexBefore = await client.searchDocument.findMany({
      orderBy: { resourceId: "asc" }
    });

    const indexing = fakeQueue();
    const sync = fakeQueue();
    const deps = {
      db: client,
      repairQueues: { resourceIndexing: indexing.queue, searchSync: sync.queue }
    };
    const runScan = async (scanId: string) => {
      const processed = new Set<QueuedJob>(sync.added);
      await handleSearchSync(
        {
          id: "job_drift",
          data: { action: "detect_drift", scanId, batchSize: 2 } as SearchSyncJobData,
          log: vi.fn(async () => undefined)
        } as never,
        deps
      );
      for (;;) {
        const next = sync.added.find(
          (job) => job.data.payload.action === "detect_drift" && !processed.has(job)
        );
        if (next === undefined) {
          return;
        }
        processed.add(next);
        await handleSearchSync(
          {
            id: "job_drift_continuation",
            data: next.data.payload as SearchSyncJobData,
            log: vi.fn(async () => undefined)
          } as never,
          deps
        );
      }
    };

    await runScan("scan_integration_first");

    const events = await client.catalogEvent.findMany({
      where: { type: "search_drift" },
      orderBy: { createdAt: "asc" }
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: "success",
      metadata: expect.objectContaining({
        counts: { missing: 1, stale: 1, orphaned: 1 },
        repairsEnqueued: 3,
        repairFailures: 0
      })
    });
    expect(indexing.added.map((job) => job.data.payload.resourceId).sort()).toEqual([
      "drift_missing",
      "drift_stale"
    ]);
    expect(
      sync.added
        .filter((job) => job.data.payload.action === "mark_stale")
        .map((job) => job.data.payload.resourceId)
    ).toEqual(["drift_orphan"]);

    // Detection must not mutate catalog or index records.
    await expect(client.resource.findMany({ orderBy: { id: "asc" } })).resolves.toEqual(
      catalogBefore
    );
    await expect(
      client.searchDocument.findMany({ orderBy: { resourceId: "asc" } })
    ).resolves.toEqual(indexBefore);

    // A repeated scan reports the same drift but enqueues no new repairs.
    await runScan("scan_integration_second");
    expect(indexing.added).toHaveLength(2);
    expect(sync.added.filter((job) => job.data.payload.action === "mark_stale")).toHaveLength(1);
    await expect(client.catalogEvent.count({ where: { type: "search_drift" } })).resolves.toBe(2);
  });
});
