import { randomUUID } from "node:crypto";

import { type Job } from "bullmq";

import {
  getPrismaClient,
  redactSensitiveText,
  shouldSkipSuspendedSellerWork,
  type SellerStatusResolver
} from "@lumenbazaar/shared";
import { type PrismaClient } from "@prisma/client";

import { buildRankingFields, buildSearchBody } from "./resourceIndexing.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** How long (ms) a worker lease lives before it is considered stale. */
export const REINDEX_LEASE_TTL_MS = 60_000;

/** Default number of resources processed per batch. */
export const REINDEX_DEFAULT_BATCH_SIZE = 50;

/** Maximum allowed batch size. */
export const REINDEX_MAX_BATCH_SIZE = 500;

export type CatalogReindexJobData = {
  action: "full_reindex" | "cancel_reindex";
  /**
   * Run ID to resume or cancel. When absent on a full_reindex the worker
   * starts a new run (or resumes the existing active one).
   */
  runId?: string;
  /** Actor requesting cancellation (audit). Required for cancel_reindex. */
  cancelledBy?: string;
  batchSize?: number;
  workerId?: string;
};

export type CatalogReindexSummary = {
  runId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  cursor: string | null;
  indexedCount: number;
  failedCount: number;
  batchSize: number;
  workerId: string;
  leaseExpiresAt: Date;
};

export type CatalogReindexDependencies = {
  db?: PrismaClient;
  resolveSellerStatus?: SellerStatusResolver;
  now?: () => Date;
  /** Milliseconds a lease is valid before it must be renewed. */
  leaseTtlMs?: number;
};

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleCatalogReindex(
  job: Job<CatalogReindexJobData>,
  dependencies: CatalogReindexDependencies = {}
): Promise<CatalogReindexSummary> {
  // Jobs arrive either directly or wrapped in a versioned envelope.
  const data = ((job.data as { payload?: unknown }).payload ??
    job.data) as CatalogReindexJobData;

  validateJobData(data);

  if (data.action === "cancel_reindex") {
    return cancelRun(data, dependencies);
  }

  return processFullReindex(job, data, dependencies);
}

// ---------------------------------------------------------------------------
// cancel_reindex action
// ---------------------------------------------------------------------------

async function cancelRun(
  data: CatalogReindexJobData,
  dependencies: CatalogReindexDependencies
): Promise<CatalogReindexSummary> {
  const db = dependencies.db ?? getPrismaClient();
  const now = (dependencies.now ?? (() => new Date()))();

  if (!data.runId) {
    throw new Error("cancel_reindex requires runId.");
  }

  const run = await db.catalogReindexRun.findUnique({ where: { id: data.runId } });
  if (run === null) {
    throw new Error(`CatalogReindexRun not found: ${data.runId}`);
  }

  if (run.status !== "running") {
    // Already terminal — treat as a no-op but return current state.
    return toSummary(run);
  }

  const updated = await db.catalogReindexRun.update({
    where: { id: data.runId },
    data: {
      status: "cancelled",
      cancelledAt: now,
      cancelledBy: data.cancelledBy ?? "system",
      updatedAt: now
    }
  });

  // Audit record for the cancellation.
  await db.catalogEvent.create({
    data: {
      type: "catalog_reindex",
      status: "cancelled",
      reason: `Run ${data.runId} cancelled by ${data.cancelledBy ?? "system"}`,
      metadata: {
        action: "cancel_reindex",
        runId: data.runId,
        cancelledBy: data.cancelledBy ?? "system",
        indexedCount: run.indexedCount,
        failedCount: run.failedCount,
        cursor: run.cursor
      }
    }
  });

  return toSummary(updated);
}

// ---------------------------------------------------------------------------
// full_reindex action
// ---------------------------------------------------------------------------

async function processFullReindex(
  job: Job<CatalogReindexJobData>,
  data: CatalogReindexJobData,
  dependencies: CatalogReindexDependencies
): Promise<CatalogReindexSummary> {
  const db = dependencies.db ?? getPrismaClient();
  const now = (dependencies.now ?? (() => new Date()))();
  const leaseTtlMs = dependencies.leaseTtlMs ?? REINDEX_LEASE_TTL_MS;
  const batchSize = parseBatchSize(data.batchSize);
  const workerId = data.workerId ?? `worker_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);

  // Acquire or resume a run.
  const run = await acquireOrResumeRun(db, data.runId, batchSize, workerId, leaseExpiresAt, now);

  if (run === null) {
    // Another active run exists and its lease has not expired.
    throw new Error(
      "A full catalog reindex is already running. Cancel it or wait for the lease to expire before starting a new one."
    );
  }

  // If the run was already cancelled, do nothing.
  if (run.status === "cancelled") {
    job.log(`Reindex run ${run.id} was cancelled; nothing to do.`);
    return toSummary(run);
  }

  job.log(`Reindex run ${run.id} started at cursor=${run.cursor ?? "(start)"}`);

  // Process one batch.
  const result = await processBatch(job, db, run, batchSize, dependencies, now);

  const updatedRun = await commitBatch(db, run, result, batchSize, leaseTtlMs, now);

  if (!result.exhausted) {
    job.log(
      `Reindex run ${run.id} batch done: indexed=${result.indexed} failed=${result.failed} ` +
        `cursor=${updatedRun.cursor ?? "(start)"}`
    );
  } else {
    job.log(
      `Reindex run ${run.id} complete: indexed=${updatedRun.indexedCount} ` +
        `failed=${updatedRun.failedCount}`
    );
  }

  return toSummary(updatedRun);
}

// ---------------------------------------------------------------------------
// Run acquisition
// ---------------------------------------------------------------------------

/**
 * Returns the run to operate on, or null if a live competing run exists.
 *
 * Logic:
 * 1. If `runId` is supplied: load that run and confirm we may operate on it.
 * 2. Otherwise: look for an existing running run.
 *    a. If its lease is still valid → reject (single-active-run guard).
 *    b. If its lease has expired → take it over (bump workerId + lease).
 * 3. If no running run exists → create a fresh one.
 */
async function acquireOrResumeRun(
  db: PrismaClient,
  runId: string | undefined,
  batchSize: number,
  workerId: string,
  leaseExpiresAt: Date,
  now: Date
): Promise<Awaited<ReturnType<typeof db.catalogReindexRun.findUnique>> | null> {
  if (runId !== undefined) {
    // Resume a specific run.
    const existing = await db.catalogReindexRun.findUnique({ where: { id: runId } });
    if (existing === null) {
      throw new Error(`CatalogReindexRun not found: ${runId}`);
    }
    if (existing.status !== "running") {
      // Terminal state — return as-is so caller can short-circuit.
      return existing;
    }
    // Refresh the lease.
    return db.catalogReindexRun.update({
      where: { id: runId },
      data: { workerId, leaseExpiresAt, updatedAt: now }
    });
  }

  // No specific run requested — find or create.
  const active = await db.catalogReindexRun.findFirst({
    where: { status: "running" }
  });

  if (active !== null) {
    if (active.leaseExpiresAt.getTime() > now.getTime()) {
      // Lease is still live — block this invocation.
      return null;
    }
    // Stale lease — take over.
    return db.catalogReindexRun.update({
      where: { id: active.id },
      data: { workerId, leaseExpiresAt, updatedAt: now }
    });
  }

  // No active run — create one.
  return db.catalogReindexRun.create({
    data: {
      status: "running",
      cursor: null,
      indexedCount: 0,
      failedCount: 0,
      batchSize,
      workerId,
      leaseExpiresAt,
      startedAt: now,
      updatedAt: now
    }
  });
}

// ---------------------------------------------------------------------------
// Batch processing
// ---------------------------------------------------------------------------

type BatchResult = {
  indexed: number;
  failed: number;
  lastCursor: string | null;
  /** True when this was the last batch (no more resources). */
  exhausted: boolean;
};

async function processBatch(
  job: Job<CatalogReindexJobData>,
  db: PrismaClient,
  run: { cursor: string | null; batchSize: number; id: string },
  batchSize: number,
  dependencies: CatalogReindexDependencies,
  now: Date
): Promise<BatchResult> {
  const resources = await db.resource.findMany({
    where: {
      status: "active",
      deletedAt: null,
      purgedAt: null,
      ...(run.cursor !== null ? { id: { gt: run.cursor } } : {})
    },
    orderBy: { id: "asc" },
    take: batchSize
  });

  let indexed = 0;
  let failed = 0;

  for (const resource of resources) {
    // Check cancellation before each document so cancellation stops new batches.
    const current = await db.catalogReindexRun.findUnique({ where: { id: run.id } });
    if (current?.status === "cancelled") {
      job.log(`Reindex run ${run.id} cancelled mid-batch; stopping.`);
      return {
        indexed,
        failed,
        lastCursor: resources[indexed + failed - 1]?.id ?? run.cursor,
        exhausted: false
      };
    }

    // Suspended sellers get no new indexed presence.
    if (dependencies.resolveSellerStatus !== undefined) {
      try {
        const sellerStatus = await dependencies.resolveSellerStatus(resource.sellerId);
        if (shouldSkipSuspendedSellerWork(sellerStatus)) {
          job.log(`Reindex skipping suspended seller ${resource.sellerId} resource ${resource.id}`);
          continue;
        }
      } catch (err) {
        const msg = redactSensitiveText(err instanceof Error ? err.message : String(err));
        job.log(`Reindex failed to check seller status for ${resource.id}: ${msg}`);
        failed += 1;
        continue;
      }
    }

    try {
      const body = buildSearchBody(resource);
      const ranking = buildRankingFields(resource);

      await db.searchDocument.upsert({
        where: { resourceId: resource.id },
        create: {
          resourceId: resource.id,
          sellerId: resource.sellerId,
          body,
          ranking: ranking as never,
          indexedAt: now,
          sourceRevision: resource.version.toString(),
          completionTime: now,
          stale: false
        },
        update: {
          body,
          ranking: ranking as never,
          indexedAt: now,
          sourceRevision: resource.version.toString(),
          completionTime: now,
          stale: false
        }
      });

      indexed += 1;
    } catch (err) {
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      job.log(`Reindex failed for resource ${resource.id}: ${msg}`);
      failed += 1;
    }
  }

  return {
    indexed,
    failed,
    lastCursor: resources.at(-1)?.id ?? null,
    exhausted: resources.length < batchSize
  };
}

// ---------------------------------------------------------------------------
// Checkpoint commit
// ---------------------------------------------------------------------------

async function commitBatch(
  db: PrismaClient,
  run: {
    id: string;
    indexedCount: number;
    failedCount: number;
    batchSize: number;
    cursor: string | null;
  },
  result: BatchResult,
  batchSize: number,
  leaseTtlMs: number,
  now: Date
): Promise<Awaited<ReturnType<typeof db.catalogReindexRun.update>>> {
  // Re-read the run to check if it was cancelled while the batch ran.
  const current = await db.catalogReindexRun.findUnique({ where: { id: run.id } });
  if (current?.status === "cancelled") {
    // Return the cancelled run as-is — do not overwrite with "running".
    return current as Awaited<ReturnType<typeof db.catalogReindexRun.update>>;
  }

  const newIndexed = run.indexedCount + result.indexed;
  const newFailed = run.failedCount + result.failed;
  const newCursor = result.lastCursor ?? run.cursor;
  const isComplete = result.exhausted;
  const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);

  const updated = await db.catalogReindexRun.update({
    where: { id: run.id },
    data: {
      cursor: newCursor,
      indexedCount: newIndexed,
      failedCount: newFailed,
      status: isComplete ? "completed" : "running",
      completedAt: isComplete ? now : null,
      leaseExpiresAt,
      updatedAt: now
    }
  });

  if (isComplete) {
    await db.catalogEvent.create({
      data: {
        type: "catalog_reindex",
        status: newFailed > 0 ? "partial" : "success",
        reason: null,
        metadata: {
          action: "full_reindex",
          runId: run.id,
          indexedCount: newIndexed,
          failedCount: newFailed,
          batchSize
        }
      }
    });
  }

  return updated;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseBatchSize(raw: number | undefined): number {
  if (raw === undefined) return REINDEX_DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > REINDEX_MAX_BATCH_SIZE) {
    throw new Error(
      `CatalogReindex batchSize must be an integer between 1 and ${REINDEX_MAX_BATCH_SIZE}.`
    );
  }
  return raw;
}

function validateJobData(data: CatalogReindexJobData): void {
  if (data.action !== "full_reindex" && data.action !== "cancel_reindex") {
    throw new Error(`Unsupported catalog reindex action: ${String(data.action)}`);
  }
  if (
    data.runId !== undefined &&
    (typeof data.runId !== "string" || data.runId.length === 0 || data.runId.length > 128)
  ) {
    throw new Error("Invalid catalog reindex runId.");
  }
  if (data.action === "cancel_reindex" && data.runId === undefined) {
    throw new Error("cancel_reindex requires runId.");
  }
  if (data.batchSize !== undefined) {
    parseBatchSize(data.batchSize); // throws on invalid
  }
}

function toSummary(
  run: {
    id: string;
    status: string;
    cursor: string | null;
    indexedCount: number;
    failedCount: number;
    batchSize: number;
    workerId: string;
    leaseExpiresAt: Date;
  }
): CatalogReindexSummary {
  return {
    runId: run.id,
    status: run.status as CatalogReindexSummary["status"],
    cursor: run.cursor,
    indexedCount: run.indexedCount,
    failedCount: run.failedCount,
    batchSize: run.batchSize,
    workerId: run.workerId,
    leaseExpiresAt: run.leaseExpiresAt
  };
}
