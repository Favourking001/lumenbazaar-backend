import { type Queue } from "bullmq";

import {
  getTraceparent,
  getLineageId,
  type AppConfig,
  createJobEnvelope,
  schemaIds
} from "@lumenbazaar/shared";
import { settlementReconciliationJobId } from "@lumenbazaar/stellar-payments";

import { createBullMqQueue, queueNames } from "./queues.js";
import { type SettlementConfirmationJobData } from "./workers/settlementConfirmation.js";
import { type ResourceIndexingJobData } from "./workers/resourceIndexing.js";
import { type SearchSyncJobData } from "./workers/searchSync.js";
import { type NetworkHealthJobData } from "./workers/networkHealth.js";
import { type ReceiptFinalizerJobData } from "./workers/receiptFinalizer.js";
import { type StalePaymentCleanupJobData } from "./workers/stalePaymentCleanup.js";
import { type WebhookDeliveryJobInput } from "./workers/webhookDelivery.js";
import { type CatalogReindexJobData } from "./workers/catalogReindex.js";

/**
 * Create a job envelope with traceparent and lineage context.
 * Automatically captures lineageId from async context if available.
 *
 * @param payload - Job payload to wrap
 * @param schemaId - Unique identifier for job type
 * @param lineageId - Optional explicit lineage ID (overrides context if provided)
 * @param parentJobId - Optional parent job ID for child/retry jobs
 * @returns Complete envelope ready for enqueue
 */
function createEnvelopeWithTraceparent<T extends { schemaId?: string; schemaVersion?: string }>(
  payload: T,
  schemaId: string,
  lineageId?: string,
  parentJobId?: string
): Record<string, unknown> {
  const traceparent = getTraceparent();
  // If lineageId not explicitly provided, check async context
  const contextLineageId = lineageId ?? getLineageId();
  const envelope = createJobEnvelope(
    schemaId as any,
    payload as any,
    traceparent,
    contextLineageId,
    parentJobId
  );
  return envelope;
}

export type JobQueues = {
  settlementConfirmation: Queue;
  resourceIndexing: Queue;
  searchSync: Queue;
  conformanceRunner: Queue;
  networkHealth: Queue;
  receiptFinalizer: Queue;
  stalePaymentCleanup: Queue;
  webhookDelivery: Queue;
  catalogReindex: Queue;
  deadLetter: Queue;
};

export function createJobQueues(config: AppConfig): JobQueues {
  return {
    settlementConfirmation: createBullMqQueue(queueNames.settlementConfirmation, config),
    resourceIndexing: createBullMqQueue(queueNames.resourceIndexing, config),
    searchSync: createBullMqQueue(queueNames.searchSync, config),
    conformanceRunner: createBullMqQueue(queueNames.conformanceRunner, config),
    networkHealth: createBullMqQueue(queueNames.networkHealth, config),
    receiptFinalizer: createBullMqQueue(queueNames.receiptFinalizer, config),
    stalePaymentCleanup: createBullMqQueue(queueNames.stalePaymentCleanup, config),
    webhookDelivery: createBullMqQueue(queueNames.webhookDelivery, config),
    catalogReindex: createBullMqQueue(queueNames.catalogReindex, config),
    deadLetter: createBullMqQueue(queueNames.deadLetter, config)
  };
}

export async function enqueueSettlementConfirmation(
  queue: Queue,
  data: SettlementConfirmationJobData,
  {
    delayMs = 5000,
    maxAttempts = 8,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.settlementConfirmation,
    lineageId,
    parentJobId
  );
  return queue.add("settlement-confirmation", envelope, {
    jobId: settlementReconciliationJobId(data.paymentAttemptId),
    delay: delayMs,
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete: 1000,
    removeOnFail: false
  });
}

export async function enqueueResourceIndexing(
  queue: Queue,
  data: ResourceIndexingJobData,
  {
    delayMs = 1000,
    maxAttempts = 5,
    jobId,
    removeOnComplete = true,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    jobId?: string;
    removeOnComplete?: boolean | number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.resourceIndexing,
    lineageId,
    parentJobId
  );
  return queue.add("resource-indexing", envelope, {
    ...(jobId === undefined ? {} : { jobId }),
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete,
    removeOnFail: false
  });
}

export async function enqueueSearchSync(
  queue: Queue,
  data: SearchSyncJobData,
  {
    delayMs = 1000,
    maxAttempts = 3,
    jobId,
    removeOnComplete = true,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    jobId?: string;
    removeOnComplete?: boolean | number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.searchSync,
    lineageId,
    parentJobId
  );
  return queue.add("search-sync", envelope, {
    ...(jobId === undefined ? {} : { jobId }),
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete,
    removeOnFail: false
  });
}

/**
 * Enqueue a search index drift scan. The scan chains its own bounded,
 * cursor-based continuation jobs; supplying a stable `scanId` makes
 * re-enqueueing the same scan a no-op.
 */
export async function enqueueSearchDriftScan(
  queue: Queue,
  {
    network,
    batchSize,
    scanId,
    lineageId,
    parentJobId
  }: {
    network?: string;
    batchSize?: number;
    scanId?: string;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  return enqueueSearchSync(
    queue,
    {
      action: "detect_drift",
      ...(network === undefined ? {} : { network }),
      ...(batchSize === undefined ? {} : { batchSize }),
      ...(scanId === undefined ? {} : { scanId })
    },
    {
      ...(scanId === undefined ? {} : { jobId: `search-drift-scan-${scanId}` }),
      removeOnComplete: 1000,
      lineageId,
      parentJobId
    }
  );
}

export async function enqueueNetworkHealth(
  queue: Queue,
  data: NetworkHealthJobData,
  {
    delayMs = 30000,
    maxAttempts = 3,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.networkHealth,
    lineageId,
    parentJobId
  );
  return queue.add("network-health", envelope, {
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete: true,
    removeOnFail: false
  });
}

export async function enqueueReceiptFinalizer(
  queue: Queue,
  data: ReceiptFinalizerJobData,
  {
    delayMs = 10000,
    maxAttempts = 3,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.receiptFinalizer,
    lineageId,
    parentJobId
  );
  return queue.add("receipt-finalizer", envelope, {
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete: true,
    removeOnFail: false
  });
}

export async function enqueueStalePaymentCleanup(
  queue: Queue,
  data: StalePaymentCleanupJobData,
  {
    delayMs = 60000,
    maxAttempts = 2,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.stalePaymentCleanup,
    lineageId,
    parentJobId
  );
  return queue.add("stale-payment-cleanup", envelope, {
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete: true,
    removeOnFail: false
  });
}

export async function enqueueWebhookDelivery(
  queue: Queue,
  data: WebhookDeliveryJobInput,
  {
    delayMs = 0,
    maxAttempts = 5,
    lineageId,
    parentJobId
  }: {
    delayMs?: number;
    maxAttempts?: number;
    lineageId?: string;
    parentJobId?: string;
  } = {}
) {
  // Use stable job ID based on eventId + endpointId for idempotency
  const jobId = `${data.eventId}:${data.endpointId}:attempt-${data.attemptNumber}`;

  const envelope = createEnvelopeWithTraceparent(
    data,
    schemaIds.webhookDelivery,
    lineageId,
    parentJobId
  );
  return queue.add("webhook-delivery", envelope, {
    jobId,
    delay: delayMs,
    attempts: 1, // Single attempt per job; retries are queued as new jobs
    backoff: {
      type: "exponential",
      delay: delayMs
    },
    removeOnComplete: 1000, // Keep completed jobs for audit
    removeOnFail: false
  });
}

/**
 * Enqueue a full catalog reindex batch job. Each invocation processes one
 * bounded batch and persists a checkpoint so a restarted worker resumes from
 * the last committed cursor.
 *
 * Pass `runId` to target an existing run; omit it to let the worker find or
 * create the active run. Use a stable `jobId` to make repeated enqueues of
 * the same run idempotent.
 */
export async function enqueueCatalogReindex(
  queue: Queue,
  data: CatalogReindexJobData,
  {
    maxAttempts = 5,
    jobId
  }: {
    maxAttempts?: number;
    jobId?: string;
  } = {}
) {
  const envelope = createEnvelopeWithTraceparent(data, schemaIds.catalogReindex);
  return queue.add("catalog-reindex", envelope, {
    ...(jobId === undefined ? {} : { jobId }),
    attempts: maxAttempts,
    backoff: {
      type: "exponential",
      delay: 1000
    },
    removeOnComplete: 1000,
    removeOnFail: false
  });
}
