import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

import { type AppConfig } from "@lumenbazaar/shared";
import { settlementReconciliationQueueName } from "@lumenbazaar/stellar-payments";

export const queueNames = {
  settlementConfirmation: settlementReconciliationQueueName,
  resourceIndexing: "resource-indexing",
  searchSync: "search-sync",
  conformanceRunner: "conformance-runner",
  networkHealth: "network-health",
  receiptFinalizer: "receipt-finalizer",
  stalePaymentCleanup: "stale-payment-cleanup",
  webhookDelivery: "webhook-delivery",
  outboxRelay: "outbox-relay",
  outboxCleanup: "outbox-cleanup",
  resourcePurge: "resource-purge",
  catalogReindex: "catalog-reindex",
  deadLetter: "dead-letter",
  quarantine: "dead-letter" // Quarantine jobs use the same dead-letter queue
} as const;

export type QueueName = (typeof queueNames)[keyof typeof queueNames];

export const defaultJobOptions: JobsOptions = {
  attempts: 3,
  backoff: {
    type: "exponential",
    delay: 1000
  },
  removeOnComplete: 100,
  removeOnFail: false
};

/**
 * Default aggregate retry budget across all chained jobs (root, child, retry,
 * and recovery) sharing a single workflow lineage.
 */
export const defaultLineageRetryBudget = 12;

export function resolveLineageRetryBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKER_LINEAGE_RETRY_BUDGET?.trim();
  if (raw === undefined || raw.length === 0) {
    return defaultLineageRetryBudget;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw new Error(
      `WORKER_LINEAGE_RETRY_BUDGET must be an integer between 1 and 1000. Got: "${raw}"`
    );
  }
  return parsed;
}

export function createBullMqConnection(config: AppConfig) {
  return new Redis(config.redisUrl, {
    maxRetriesPerRequest: null
  });
}

export function createBullMqQueue(name: QueueName, config: AppConfig) {
  return new Queue(name, {
    connection: createBullMqConnection(config),
    defaultJobOptions
  });
}
