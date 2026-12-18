import { randomUUID } from "node:crypto";

import { type Job, type Queue } from "bullmq";

import {
  getPrismaClient,
  redactSensitiveText,
  shouldSkipSuspendedSellerWork,
  type SellerStatusResolver
} from "@lumenbazaar/shared";
import { type PrismaClient } from "@prisma/client";

import { enqueueResourceIndexing, enqueueSearchSync } from "../jobQueue.js";
import { buildSearchBody } from "./resourceIndexing.js";

/**
 * Search index drift detection.
 *
 * Compares a bounded snapshot of the catalog (the source of truth) with the
 * indexed search documents and classifies each divergence as:
 * - `missing`: an active catalog resource has no search document.
 * - `stale`: a search document exists but is flagged stale, was indexed
 *   before the resource last changed, belongs to another seller, or its body
 *   no longer matches the body derived from the catalog record.
 * - `orphaned`: a live (non-stale) search document exists for a resource that
 *   is no longer active (inactive/draft, soft-deleted, or purged), or whose
 *   catalog record is gone.
 *
 * Detection is read-only with respect to catalog and index records: it never
 * writes to `Resource` or `SearchDocument`. Repairs are emitted as jobs on
 * the existing queues (resource-indexing for missing/stale, search-sync
 * `mark_stale` for orphaned) with deterministic job IDs derived from the
 * resource identity and the catalog/index versions observed, so repeated
 * scans of the same drift do not enqueue duplicate repairs, while new drift
 * (a newer catalog version) produces a new repair job.
 *
 * Scans are cursor based and restart-safe. Each job processes one bounded
 * batch (catalog phase ordered by resource id, then index phase ordered by
 * resource id) and enqueues a continuation job carrying the cursor and the
 * accumulated counts. All scan state lives in the job payload, so a worker
 * restart resumes from the last continuation; a batch that fails is retried
 * from the same cursor and its repair enqueues are idempotent. The snapshot
 * bound (`snapshotAt`, fixed when the scan starts) excludes records created
 * after the scan began; they are picked up by the next scan instead of
 * extending the current one indefinitely.
 *
 * When the scan completes it publishes the drift counts and the oldest
 * drift age as a `search_drift` catalog event, a structured job log line,
 * and through the optional metrics sink.
 */

export type SearchDriftKind = "missing" | "stale" | "orphaned";

export type SearchDriftCounts = Record<SearchDriftKind, number>;

export type SearchDriftPhase = "catalog" | "index";

export const SEARCH_DRIFT_DEFAULT_BATCH_SIZE = 100;
export const SEARCH_DRIFT_MAX_BATCH_SIZE = 500;

export type SearchDriftJobData = {
  action: "detect_drift";
  network?: string;
  scanId?: string;
  phase?: SearchDriftPhase;
  cursor?: string;
  snapshotAt?: string;
  batchSize?: number;
  counts?: SearchDriftCounts;
  scannedCatalog?: number;
  scannedIndex?: number;
  repairsEnqueued?: number;
  repairFailures?: number;
  skippedSuspended?: number;
  oldestDriftSince?: string | null;
};

export type SearchDriftSummary = {
  scanId: string;
  network: string;
  snapshotAt: string;
  counts: SearchDriftCounts;
  scannedCatalog: number;
  scannedIndex: number;
  repairsEnqueued: number;
  repairFailures: number;
  skippedSuspended: number;
  oldestDriftSince: string | null;
  oldestDriftAgeMs: number;
  complete: boolean;
};

export type SearchDriftMetricsSink = {
  recordSearchDrift: (summary: SearchDriftSummary) => void;
};

export type SearchDriftDependencies = {
  db?: PrismaClient;
  repairQueues?: {
    resourceIndexing: Queue;
    searchSync: Queue;
  };
  resolveSellerStatus?: SellerStatusResolver;
  metrics?: SearchDriftMetricsSink;
  now?: () => Date;
};

type CatalogRow = {
  id: string;
  sellerId: string;
  name: string;
  description: string;
  type: string;
  network: string;
  assetCode: string;
  routeTemplate: string;
  inputSchema: unknown;
  outputSchema: unknown;
  extensions: unknown;
  status: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  purgedAt: Date | null;
  searchDocument: IndexedRow | null;
};

type IndexedRow = {
  resourceId: string;
  sellerId: string;
  body: string;
  indexedAt: Date | null;
  stale: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type IndexRow = IndexedRow & {
  resource: {
    id: string;
    sellerId: string;
    status: string;
    version: number;
    updatedAt: Date;
    deletedAt: Date | null;
    purgedAt: Date | null;
  } | null;
};

type ScanState = {
  scanId: string;
  network?: string;
  phase: SearchDriftPhase;
  cursor?: string;
  snapshotAt: Date;
  batchSize: number;
  counts: SearchDriftCounts;
  scannedCatalog: number;
  scannedIndex: number;
  repairsEnqueued: number;
  repairFailures: number;
  skippedSuspended: number;
  oldestDriftSince: Date | null;
};

const supportedNetworks = new Set(["stellar:testnet", "stellar:pubnet"]);

export async function handleSearchDrift(
  job: Job<SearchDriftJobData>,
  dependencies: SearchDriftDependencies = {}
): Promise<SearchDriftSummary> {
  const now = dependencies.now ?? (() => new Date());
  const state = parseScanState(job.data, now());
  const queues = dependencies.repairQueues;
  if (queues === undefined) {
    // Fail closed: detecting drift without a repair path would silently
    // drop repairs and report a scan that cannot converge.
    throw new Error("Search drift detection requires repair queues to be configured.");
  }
  const db = dependencies.db ?? getPrismaClient();

  // Extract lineage context from parent job
  const parentLineageId = job.data.lineageId as string | undefined;
  const parentJobId = job.data.parentJobId as string | undefined;

  const batch =
    state.phase === "catalog"
      ? await scanCatalogBatch(job, db, queues, dependencies, state, {
          lineageId: parentLineageId,
          parentJobId: String(job.id)
        })
      : await scanIndexBatch(job, db, queues, state, {
          lineageId: parentLineageId,
          parentJobId: String(job.id)
        });

  const next = nextState(state, batch);
  const summary = summarize(state, now(), next === null);

  if (next !== null) {
    await enqueueSearchSync(queues.searchSync, toJobData(next), {
      jobId: `search-drift-${next.scanId}-${next.phase}-${next.cursor ?? "start"}`,
      removeOnComplete: 1000,
      lineageId: parentLineageId,
      parentJobId: String(job.id)
    });
    job.log(
      `Search drift scan ${state.scanId} ${state.phase} batch complete: ` +
        `missing=${state.counts.missing} stale=${state.counts.stale} ` +
        `orphaned=${state.counts.orphaned} repairs=${state.repairsEnqueued} ` +
        `repairFailures=${state.repairFailures} [lineageId: ${parentLineageId ?? "none"}]`
    );
    return summary;
  }

  await publishSummary(db, summary);
  dependencies.metrics?.recordSearchDrift(summary);
  job.log(
    `Search drift scan ${summary.scanId} complete: missing=${summary.counts.missing} ` +
      `stale=${summary.counts.stale} orphaned=${summary.counts.orphaned} ` +
      `oldestDriftAgeMs=${summary.oldestDriftAgeMs} repairs=${summary.repairsEnqueued} ` +
      `repairFailures=${summary.repairFailures} skippedSuspended=${summary.skippedSuspended} ` +
      `[lineageId: ${parentLineageId ?? "none"}]`
  );
  return summary;
}

async function scanCatalogBatch(
  job: Job<SearchDriftJobData>,
  db: PrismaClient,
  queues: NonNullable<SearchDriftDependencies["repairQueues"]>,
  dependencies: SearchDriftDependencies,
  state: ScanState,
  lineageContext: { lineageId?: string; parentJobId: string }
): Promise<{ rows: number; lastCursor?: string }> {
  const rows = (await db.resource.findMany({
    where: {
      createdAt: { lte: state.snapshotAt },
      ...(state.network === undefined ? {} : { network: state.network }),
      ...(state.cursor === undefined ? {} : { id: { gt: state.cursor } })
    },
    orderBy: { id: "asc" },
    take: state.batchSize,
    select: {
      id: true,
      sellerId: true,
      name: true,
      description: true,
      type: true,
      network: true,
      assetCode: true,
      routeTemplate: true,
      inputSchema: true,
      outputSchema: true,
      extensions: true,
      status: true,
      version: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      purgedAt: true,
      searchDocument: {
        select: {
          resourceId: true,
          sellerId: true,
          body: true,
          indexedAt: true,
          stale: true,
          createdAt: true,
          updatedAt: true
        }
      }
    }
  })) as CatalogRow[];

  for (const resource of rows) {
    state.scannedCatalog += 1;
    if (!isIndexable(resource)) {
      // Non-active resources are covered by the orphaned check in the
      // index phase; counting them here as well would double-count.
      continue;
    }
    const drift = classifyCatalogResource(resource);
    if (drift === null) {
      continue;
    }
    recordDrift(state, drift.kind, drift.since);

    if (dependencies.resolveSellerStatus !== undefined) {
      const sellerStatus = await dependencies.resolveSellerStatus(resource.sellerId);
      if (shouldSkipSuspendedSellerWork(sellerStatus)) {
        // Suspended sellers get no new indexed presence. Count the drift
        // but do not enqueue a repair that indexing would skip; a later
        // scan after reinstatement enqueues it then.
        state.skippedSuspended += 1;
        continue;
      }
    }

    await enqueueRepair(job, state, async () =>
      enqueueResourceIndexing(
        queues.resourceIndexing,
        {
          resourceId: resource.id,
          versionId: `drift-${resource.version}-${resource.updatedAt.getTime()}`
        },
        {
          jobId:
            `search-repair-index-${resource.id}-${resource.version}-` +
            `${resource.updatedAt.getTime()}`,
          removeOnComplete: 1000,
          lineageId: lineageContext.lineageId,
          parentJobId: lineageContext.parentJobId
        }
      )
    );
  }

  return { rows: rows.length, lastCursor: rows.at(-1)?.id };
}

async function scanIndexBatch(
  job: Job<SearchDriftJobData>,
  db: PrismaClient,
  queues: NonNullable<SearchDriftDependencies["repairQueues"]>,
  state: ScanState,
  lineageContext: { lineageId?: string; parentJobId: string }
): Promise<{ rows: number; lastCursor?: string }> {
  const rows = (await db.searchDocument.findMany({
    where: {
      createdAt: { lte: state.snapshotAt },
      ...(state.network === undefined ? {} : { resource: { network: state.network } }),
      ...(state.cursor === undefined ? {} : { resourceId: { gt: state.cursor } })
    },
    orderBy: { resourceId: "asc" },
    take: state.batchSize,
    select: {
      resourceId: true,
      sellerId: true,
      body: true,
      indexedAt: true,
      stale: true,
      createdAt: true,
      updatedAt: true,
      resource: {
        select: {
          id: true,
          sellerId: true,
          status: true,
          version: true,
          updatedAt: true,
          deletedAt: true,
          purgedAt: true
        }
      }
    }
  })) as IndexRow[];

  for (const document of rows) {
    state.scannedIndex += 1;
    const resource = document.resource;
    const orphaned =
      resource === null ||
      resource.status !== "active" ||
      resource.deletedAt !== null ||
      resource.purgedAt !== null;
    if (!orphaned || document.stale) {
      // A stale document for a non-active resource is already in the
      // repaired state; only live orphaned documents are drift.
      continue;
    }
    recordDrift(state, "orphaned", resource?.updatedAt ?? document.createdAt);

    await enqueueRepair(job, state, async () =>
      enqueueSearchSync(
        queues.searchSync,
        { action: "mark_stale", resourceId: document.resourceId },
        {
          jobId:
            `search-repair-orphan-${document.resourceId}-` +
            `${resource?.version ?? 0}-${document.updatedAt.getTime()}`,
          removeOnComplete: 1000,
          lineageId: lineageContext.lineageId,
          parentJobId: lineageContext.parentJobId
        }
      )
    );
  }

  return { rows: rows.length, lastCursor: rows.at(-1)?.resourceId };
}

function isIndexable(resource: CatalogRow): boolean {
  return resource.status === "active" && resource.deletedAt === null && resource.purgedAt === null;
}

function classifyCatalogResource(
  resource: CatalogRow
): { kind: "missing" | "stale"; since: Date } | null {
  const document = resource.searchDocument;
  if (document === null) {
    return { kind: "missing", since: resource.updatedAt };
  }
  const stale =
    document.stale ||
    document.indexedAt === null ||
    document.indexedAt.getTime() < resource.updatedAt.getTime() ||
    document.sellerId !== resource.sellerId ||
    document.body !== buildSearchBody(resource);
  if (!stale) {
    return null;
  }
  const indexedSince = document.indexedAt ?? document.createdAt;
  return {
    kind: "stale",
    since: indexedSince.getTime() < resource.updatedAt.getTime() ? indexedSince : resource.updatedAt
  };
}

async function enqueueRepair(
  job: Job<SearchDriftJobData>,
  state: ScanState,
  enqueue: () => Promise<unknown>
): Promise<void> {
  try {
    await enqueue();
    state.repairsEnqueued += 1;
  } catch (err) {
    // Partial failure: one repair enqueue failing must not abort the scan.
    // The drift is still counted and published, and the next scan
    // re-detects it and retries the enqueue under the same job ID.
    state.repairFailures += 1;
    const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
    job.log(`Search drift repair enqueue failed in scan ${state.scanId}: ${errorMsg}`);
  }
}

function recordDrift(state: ScanState, kind: SearchDriftKind, since: Date): void {
  state.counts[kind] += 1;
  if (state.oldestDriftSince === null || since.getTime() < state.oldestDriftSince.getTime()) {
    state.oldestDriftSince = since;
  }
}

function nextState(
  state: ScanState,
  batch: { rows: number; lastCursor?: string }
): ScanState | null {
  if (batch.rows >= state.batchSize && batch.lastCursor !== undefined) {
    return { ...state, cursor: batch.lastCursor };
  }
  if (state.phase === "catalog") {
    return { ...state, phase: "index", cursor: undefined };
  }
  return null;
}

function summarize(state: ScanState, now: Date, complete: boolean): SearchDriftSummary {
  return {
    scanId: state.scanId,
    network: state.network ?? "all",
    snapshotAt: state.snapshotAt.toISOString(),
    counts: { ...state.counts },
    scannedCatalog: state.scannedCatalog,
    scannedIndex: state.scannedIndex,
    repairsEnqueued: state.repairsEnqueued,
    repairFailures: state.repairFailures,
    skippedSuspended: state.skippedSuspended,
    oldestDriftSince: state.oldestDriftSince?.toISOString() ?? null,
    oldestDriftAgeMs:
      state.oldestDriftSince === null
        ? 0
        : Math.max(0, now.getTime() - state.oldestDriftSince.getTime()),
    complete
  };
}

async function publishSummary(db: PrismaClient, summary: SearchDriftSummary): Promise<void> {
  await db.catalogEvent.create({
    data: {
      type: "search_drift",
      status: summary.repairFailures > 0 ? "partial" : "success",
      reason: null,
      metadata: {
        action: "detect_drift",
        scanId: summary.scanId,
        network: summary.network,
        snapshotAt: summary.snapshotAt,
        counts: summary.counts,
        scannedCatalog: summary.scannedCatalog,
        scannedIndex: summary.scannedIndex,
        repairsEnqueued: summary.repairsEnqueued,
        repairFailures: summary.repairFailures,
        skippedSuspended: summary.skippedSuspended,
        oldestDriftSince: summary.oldestDriftSince,
        oldestDriftAgeMs: summary.oldestDriftAgeMs
      }
    }
  });
}

function toJobData(state: ScanState): SearchDriftJobData {
  return {
    action: "detect_drift",
    ...(state.network === undefined ? {} : { network: state.network }),
    scanId: state.scanId,
    phase: state.phase,
    ...(state.cursor === undefined ? {} : { cursor: state.cursor }),
    snapshotAt: state.snapshotAt.toISOString(),
    batchSize: state.batchSize,
    counts: { ...state.counts },
    scannedCatalog: state.scannedCatalog,
    scannedIndex: state.scannedIndex,
    repairsEnqueued: state.repairsEnqueued,
    repairFailures: state.repairFailures,
    skippedSuspended: state.skippedSuspended,
    oldestDriftSince: state.oldestDriftSince?.toISOString() ?? null
  };
}

function parseScanState(data: SearchDriftJobData, now: Date): ScanState {
  if (data.network !== undefined && !supportedNetworks.has(data.network)) {
    throw new Error(`Unsupported network for search drift detection: ${data.network}`);
  }
  const phase = data.phase ?? "catalog";
  if (phase !== "catalog" && phase !== "index") {
    throw new Error(`Unsupported search drift scan phase: ${String(data.phase)}`);
  }
  const batchSize = data.batchSize ?? SEARCH_DRIFT_DEFAULT_BATCH_SIZE;
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > SEARCH_DRIFT_MAX_BATCH_SIZE
  ) {
    throw new Error(
      `Search drift batchSize must be an integer between 1 and ${SEARCH_DRIFT_MAX_BATCH_SIZE}.`
    );
  }
  if (
    data.cursor !== undefined &&
    (typeof data.cursor !== "string" || data.cursor.length === 0 || data.cursor.length > 128)
  ) {
    throw new Error("Invalid search drift scan cursor.");
  }
  if (
    data.scanId !== undefined &&
    (typeof data.scanId !== "string" || data.scanId.length === 0 || data.scanId.length > 128)
  ) {
    throw new Error("Invalid search drift scan id.");
  }
  const snapshotAt = data.snapshotAt === undefined ? now : new Date(data.snapshotAt);
  if (Number.isNaN(snapshotAt.getTime()) || snapshotAt.getTime() > now.getTime() + 300_000) {
    throw new Error("Invalid search drift snapshot timestamp.");
  }
  const oldestDriftSince =
    data.oldestDriftSince === undefined || data.oldestDriftSince === null
      ? null
      : new Date(data.oldestDriftSince);
  if (oldestDriftSince !== null && Number.isNaN(oldestDriftSince.getTime())) {
    throw new Error("Invalid search drift oldest-drift timestamp.");
  }
  return {
    scanId: data.scanId ?? `scan_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
    network: data.network,
    phase,
    cursor: data.cursor,
    snapshotAt,
    batchSize,
    counts: {
      missing: nonNegativeCount(data.counts?.missing, "counts.missing"),
      stale: nonNegativeCount(data.counts?.stale, "counts.stale"),
      orphaned: nonNegativeCount(data.counts?.orphaned, "counts.orphaned")
    },
    scannedCatalog: nonNegativeCount(data.scannedCatalog, "scannedCatalog"),
    scannedIndex: nonNegativeCount(data.scannedIndex, "scannedIndex"),
    repairsEnqueued: nonNegativeCount(data.repairsEnqueued, "repairsEnqueued"),
    repairFailures: nonNegativeCount(data.repairFailures, "repairFailures"),
    skippedSuspended: nonNegativeCount(data.skippedSuspended, "skippedSuspended"),
    oldestDriftSince
  };
}

function nonNegativeCount(value: number | undefined, field: string): number {
  if (value === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid search drift scan state field: ${field}`);
  }
  return value;
}
