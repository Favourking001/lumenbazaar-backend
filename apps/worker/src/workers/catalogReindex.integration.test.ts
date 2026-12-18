/**
 * Integration tests for the resumable catalog reindex worker.
 *
 * These tests require a live PostgreSQL database (PAYMENT_PERSISTENCE_TEST_DATABASE_URL).
 * They are skipped when the env var is absent, so CI is safe without real infra.
 *
 * All test data uses synthetic/fake resources only. No secrets, real wallet
 * addresses, or private keys are used.
 */

import { randomUUID } from "node:crypto";

import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  handleCatalogReindex,
  REINDEX_LEASE_TTL_MS,
  REINDEX_DEFAULT_BATCH_SIZE,
  type CatalogReindexJobData
} from "./catalogReindex.js";
import { type Job } from "bullmq";

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

const databaseUrl = process.env.PAYMENT_PERSISTENCE_TEST_DATABASE_URL;
const describeIntegration = databaseUrl === undefined ? describe.skip : describe;

function makeJob(data: CatalogReindexJobData) {
  return {
    id: `job_${randomUUID()}`,
    data,
    log: async (_msg: string) => undefined
  } as unknown as Job<CatalogReindexJobData>;
}

const NOW = new Date("2026-12-17T12:00:00.000Z");

// Seed a minimal Seller + Resource pair so foreign-key constraints are satisfied.
async function seedSellerAndResources(
  db: PrismaClient,
  count: number
): Promise<{ sellerId: string; resourceIds: string[] }> {
  const sellerId = `seller_reindex_${randomUUID().slice(0, 8)}`;
  await db.seller.create({
    data: {
      id: sellerId,
      displayName: "Reindex Test Seller",
      walletAddress: `G${randomUUID().replaceAll("-", "").slice(0, 55).toUpperCase()}`,
      domain: `reindex-${sellerId}.test`,
      status: "active",
      createdAt: NOW,
      updatedAt: NOW
    }
  });

  const resourceIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const resourceId = `res_reindex_${randomUUID().slice(0, 8)}`;
    await db.resource.create({
      data: {
        id: resourceId,
        sellerId,
        type: "http",
        name: `Resource ${resourceId}`,
        description: "Integration test resource",
        url: `https://example.test/${resourceId}`,
        routeTemplate: `/${resourceId}`,
        network: "stellar:testnet",
        payTo: `G${"A".repeat(55)}`,
        assetCode: "USDC",
        assetIssuer: `G${"B".repeat(55)}`,
        amount: "1.0000000",
        inputSchema: {},
        outputSchema: {},
        extensions: {},
        status: "active",
        version: 1,
        createdAt: NOW,
        updatedAt: NOW
      }
    });
    resourceIds.push(resourceId);
  }

  return { sellerId, resourceIds };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeIntegration("catalogReindex integration: restart and resume", () => {
  const db = new PrismaClient({
    datasources: { db: { url: databaseUrl ?? "postgresql://disabled" } }
  });

  let sellerId: string;
  let resourceIds: string[] = [];

  beforeAll(async () => {
    ({ sellerId, resourceIds } = await seedSellerAndResources(db, 5));
  });

  afterAll(async () => {
    // Clean up in reverse FK order
    await db.searchDocument.deleteMany({ where: { sellerId } });
    await db.catalogEvent.deleteMany({ where: { sellerId } });
    await db.catalogReindexRun.deleteMany({});
    await db.resource.deleteMany({ where: { sellerId } });
    await db.seller.deleteMany({ where: { id: sellerId } });
    await db.$disconnect();
  });

  afterEach(async () => {
    // Reset index state between sub-tests
    await db.searchDocument.deleteMany({ where: { sellerId } });
    await db.catalogReindexRun.deleteMany({});
  });

  it("processes all resources over multiple batches and marks run completed", async () => {
    let runId: string | undefined;
    let status = "running";

    // Drive batches until completion
    while (status === "running") {
      const summary = await handleCatalogReindex(
        makeJob({ action: "full_reindex", runId, batchSize: 2 }),
        { db, now: () => NOW }
      );
      runId = summary.runId;
      status = summary.status;
    }

    expect(status).toBe("completed");

    // Every resource should have an up-to-date search document
    const docs = await db.searchDocument.findMany({ where: { sellerId } });
    expect(docs).toHaveLength(resourceIds.length);
    for (const doc of docs) {
      expect(doc.stale).toBe(false);
      expect(doc.sourceRevision).toBe("1");
    }

    // Completion catalog event exists
    const event = await db.catalogEvent.findFirst({ where: { type: "catalog_reindex" } });
    expect(event).not.toBeNull();
    expect(event?.status).toBe("success");
  });

  it("resumes from cursor after a simulated worker restart", async () => {
    // Run first batch only
    const first = await handleCatalogReindex(
      makeJob({ action: "full_reindex", batchSize: 2 }),
      { db, now: () => NOW }
    );
    expect(first.status).toBe("running");
    const runId = first.runId;
    const cursorAfterFirst = first.cursor;
    expect(cursorAfterFirst).not.toBeNull();

    // Verify the run persisted the cursor
    const persisted = await db.catalogReindexRun.findUnique({ where: { id: runId } });
    expect(persisted?.cursor).toBe(cursorAfterFirst);

    // Simulate restart by using a different workerId
    let status = "running";
    let currentRunId: string | undefined = runId;
    while (status === "running") {
      const summary = await handleCatalogReindex(
        makeJob({ action: "full_reindex", runId: currentRunId, batchSize: 2, workerId: "new_worker" }),
        { db, now: () => NOW }
      );
      currentRunId = summary.runId;
      status = summary.status;
    }

    expect(status).toBe("completed");
    // All resources should be indexed, not just the second half
    const docs = await db.searchDocument.findMany({ where: { sellerId } });
    expect(docs).toHaveLength(resourceIds.length);
  });

  it("prevents a second concurrent run while a live lease exists", async () => {
    // Start a run with a lease far in the future
    await db.catalogReindexRun.create({
      data: {
        status: "running",
        workerId: "worker_competing",
        leaseExpiresAt: new Date(NOW.getTime() + 10 * 60 * 1000), // 10 min from now
        batchSize: REINDEX_DEFAULT_BATCH_SIZE,
        startedAt: NOW,
        updatedAt: NOW
      }
    });

    await expect(
      handleCatalogReindex(makeJob({ action: "full_reindex" }), { db, now: () => NOW })
    ).rejects.toThrow(/already running/);
  });

  it("takes over a stale run whose lease has expired", async () => {
    // Create a run with an expired lease
    const staleRun = await db.catalogReindexRun.create({
      data: {
        status: "running",
        workerId: "worker_dead",
        leaseExpiresAt: new Date(NOW.getTime() - 5000), // expired 5 s ago
        batchSize: REINDEX_DEFAULT_BATCH_SIZE,
        startedAt: new Date(NOW.getTime() - REINDEX_LEASE_TTL_MS * 3),
        updatedAt: new Date(NOW.getTime() - REINDEX_LEASE_TTL_MS * 3)
      }
    });

    // A new invocation should take over the stale run
    const summary = await handleCatalogReindex(
      makeJob({ action: "full_reindex", batchSize: 10, workerId: "worker_new" }),
      { db, now: () => NOW }
    );

    expect(summary.runId).toBe(staleRun.id);
    expect(summary.workerId).toBe("worker_new");

    const refreshed = await db.catalogReindexRun.findUnique({ where: { id: staleRun.id } });
    expect(refreshed?.workerId).toBe("worker_new");
    expect(refreshed?.leaseExpiresAt.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("cancels a running run and writes an audit event", async () => {
    const run = await db.catalogReindexRun.create({
      data: {
        status: "running",
        workerId: "worker_to_cancel",
        leaseExpiresAt: new Date(NOW.getTime() + REINDEX_LEASE_TTL_MS),
        batchSize: REINDEX_DEFAULT_BATCH_SIZE,
        startedAt: NOW,
        updatedAt: NOW
      }
    });

    const summary = await handleCatalogReindex(
      makeJob({ action: "cancel_reindex", runId: run.id, cancelledBy: "admin_1" }),
      { db, now: () => NOW }
    );

    expect(summary.status).toBe("cancelled");
    const refreshed = await db.catalogReindexRun.findUnique({ where: { id: run.id } });
    expect(refreshed?.status).toBe("cancelled");
    expect(refreshed?.cancelledBy).toBe("admin_1");

    const auditEvent = await db.catalogEvent.findFirst({
      where: { type: "catalog_reindex", status: "cancelled" }
    });
    expect(auditEvent).not.toBeNull();
    expect((auditEvent?.metadata as Record<string, unknown>)?.runId).toBe(run.id);
  });
});
