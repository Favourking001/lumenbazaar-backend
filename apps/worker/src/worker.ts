import { type Job, type Queue, Worker } from "bullmq";

import {
  disconnectPrismaClient,
  getPrismaClient,
  sellerSuspensionFromSeller,
  type AppConfig,
  loadConfig,
  redactSensitiveText,
  runWithTraceparent,
  safeIdentifierHash,
  startTraceSpan,
  type SellerStatusResolver,
  validateJobEnvelope,
  validateLineageIds
} from "@lumenbazaar/shared";
import { settlementReconciliationJobId } from "@lumenbazaar/stellar-payments";
import {
  createBullMqConnection,
  createBullMqQueue,
  queueNames,
  resolveLineageRetryBudget,
  type QueueName
} from "./queues.js";
import {
  type LineageRetryBudgetStore,
  RedisLineageRetryBudgetStore,
  enforceWorkerRetryBudget
} from "./retryBudget.js";
import { quarantineInvalidJob, handleQuarantineJob } from "./quarantine.js";
import {
  createWorkerMetricsService,
  captureQueueMetrics,
  type WorkerMetricsService
} from "./metrics.js";
import { handleNetworkHealth, type NetworkHealthJobData } from "./workers/networkHealth.js";
import { handleOutboxRelay, type OutboxRelayJobData } from "./workers/outboxRelay.js";
import { handleOutboxCleanup, type OutboxCleanupJobData } from "./workers/outboxCleanup.js";
import {
  handleReceiptFinalizer,
  type ReceiptFinalizerJobData
} from "./workers/receiptFinalizer.js";
import {
  handleResourceIndexing,
  type ResourceIndexingJobData
} from "./workers/resourceIndexing.js";
import { handleSearchSync, type SearchSyncJobData } from "./workers/searchSync.js";
import {
  handleSettlementConfirmation,
  markReconciliationDeadLetter,
  resumePendingSettlements,
  type SettlementConfirmationJobData
} from "./workers/settlementConfirmation.js";
import {
  handleStalePaymentCleanup,
  type StalePaymentCleanupJobData
} from "./workers/stalePaymentCleanup.js";
import { handleResourcePurge, type ResourcePurgeJobData } from "./workers/resourcePurge.js";
import { handleCatalogReindex, type CatalogReindexJobData } from "./workers/catalogReindex.js";

async function traceWorkerJob(
  job: Job<Record<string, unknown>>,
  queueName: QueueName,
  callback: () => Promise<void>,
  metricsService?: WorkerMetricsService
) {
  const startTimeMs = Date.now();
  const parent = typeof job.data.traceparent === "string" ? job.data.traceparent : undefined;
  const lineageId = typeof job.data.lineageId === "string" ? job.data.lineageId : undefined;
  const parentJobId = typeof job.data.parentJobId === "string" ? job.data.parentJobId : undefined;
  let succeeded = false;

  try {
    return await runWithTraceparent(parent, async () => {
      const settlementHash = safeIdentifierHash(job.data.settlementId);
      const receiptHash = safeIdentifierHash(job.data.receiptId);
      const span = startTraceSpan(
        "worker.job",
        {
          "messaging.destination.name": queueName,
          "messaging.operation": "process",
          "app.job.name": job.name,
          ...(settlementHash === undefined ? {} : { "app.settlement.id_hash": settlementHash }),
          ...(receiptHash === undefined ? {} : { "app.receipt.id_hash": receiptHash }),
          ...(lineageId === undefined ? {} : { "app.lineage.id": lineageId }),
          ...(parentJobId === undefined ? {} : { "app.parent_job.id": parentJobId })
        },
        4
      );
      return span.run(async () => {
        try {
          await callback();
          succeeded = true;
        } finally {
          span.end();
        }
      });
    });
  } finally {
    // Record processing duration
    if (metricsService !== undefined) {
      const durationMs = Date.now() - startTimeMs;
      metricsService.observeProcessingDuration(
        queueName,
        durationMs,
        succeeded ? "success" : "failed"
      );
    }
  }
}

/**
 * Extract and validate payload from job envelope.
 * Routes invalid payloads to quarantine queue with lineage context preserved.
 * Also validates lineage ID format and consistency.
 *
 * @param job - BullMQ job with envelope
 * @param queueName - Name of the queue for tracking
 * @param deadLetterQueue - Dead-letter queue for quarantine
 * @returns Validated payload or null if validation failed
 */
async function validateJobPayload(
  job: Job<Record<string, unknown>>,
  queueName: QueueName,
  deadLetterQueue: Queue
): Promise<Record<string, unknown> | null> {
  const result = validateJobEnvelope(job.data);

  if (result.success) {
    // Validation passed - extract payload and validate lineage IDs
    const payload = result.payload.payload as Record<string, unknown>;
    const lineageId = job.data.lineageId as string | undefined;
    const parentJobId = job.data.parentJobId as string | undefined;

    // Validate lineage ID format
    const lineageErrors = validateLineageIds(lineageId, parentJobId);
    if (lineageErrors.length > 0) {
      await job.log(
        `Warning: Lineage validation issues: ${lineageErrors.join("; ")}. ` +
          `Job will continue processing but lineage tracking may be incomplete. ` +
          `[lineageId: ${lineageId ?? "none"}]`
      );
    }

    return payload;
  }

  // Validation failed - send to quarantine with lineage context
  const traceparent = job.data.traceparent as string | undefined;
  const lineageId = job.data.lineageId as string | undefined;
  const parentJobId = job.data.parentJobId as string | undefined;

  await quarantineInvalidJob(
    deadLetterQueue,
    String(job.id),
    queueName,
    job.name,
    job.data,
    result.error,
    traceparent,
    lineageId,
    parentJobId
  );

  await job.log(
    `Job validation failed and sent to quarantine. Reason: ${result.error.reason}. ` +
      `Message: ${result.error.message}`
  );

  return null;
}

export type WorkerJob = {
  id: string;
  name: string;
  queueName: QueueName;
  data: Record<string, unknown>;
};

/**
 * Live seller-status resolver for queued-work gates: resource indexing and
 * search sync skip work for suspended sellers. Settlement confirmation and
 * receipt finalization are recovery of in-flight payments and are
 * intentionally not gated here.
 */
export const resolveSellerStatusFromDb: SellerStatusResolver = async (sellerId) => {
  const seller = await getPrismaClient().seller.findUnique({ where: { id: sellerId } });
  if (seller === null) {
    return null;
  }
  return sellerSuspensionFromSeller({
    status: seller.status,
    suspendedAt: seller.suspendedAt,
    suspensionReason: seller.suspensionReason
  });
};

export type WorkerBackend = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  enqueue: (job: WorkerJob) => Promise<void>;
  processedJobs: () => WorkerJob[];
};

export class InMemoryWorkerBackend implements WorkerBackend {
  private readonly jobs: WorkerJob[] = [];
  private readonly processed: WorkerJob[] = [];
  private running = false;

  async start() {
    this.running = true;
    await this.drain();
  }

  async stop() {
    this.running = false;
  }

  async enqueue(job: WorkerJob) {
    this.jobs.push(job);
    await this.drain();
  }

  processedJobs() {
    return [...this.processed];
  }

  private async drain() {
    if (!this.running) {
      return;
    }

    while (this.jobs.length > 0) {
      const job = this.jobs.shift();

      if (job !== undefined) {
        this.processed.push(job);
      }
    }
  }
}

export class BullMqWorkerBackend implements WorkerBackend {
  private readonly connection;
  private readonly workers: Worker[] = [];
  private readonly processed: WorkerJob[] = [];
  private readonly settlementQueue: Queue;
  private readonly deadLetterQueue: Queue;
  private readonly resourceIndexingQueue: Queue;
  private readonly searchSyncQueue: Queue;
  private readonly catalogReindexQueue: Queue;
  private readonly allQueues: Map<QueueName, Queue>;
  private readonly metricsService: WorkerMetricsService;
  private readonly retryBudgetStore: LineageRetryBudgetStore;
  private readonly lineageRetryBudget: number;
  private metricsInterval: NodeJS.Timer | null = null;

  constructor(
    private readonly config: AppConfig,
    options: { retryBudgetStore?: LineageRetryBudgetStore; lineageRetryBudget?: number } = {}
  ) {
    this.connection = createBullMqConnection(config);
    this.lineageRetryBudget = options.lineageRetryBudget ?? resolveLineageRetryBudget();
    this.retryBudgetStore =
      options.retryBudgetStore ??
      new RedisLineageRetryBudgetStore(this.connection, {
        defaultLimit: this.lineageRetryBudget
      });
    this.settlementQueue = createBullMqQueue(queueNames.settlementConfirmation, config);
    this.deadLetterQueue = createBullMqQueue(queueNames.deadLetter, config);
    this.resourceIndexingQueue = createBullMqQueue(queueNames.resourceIndexing, config);
    this.searchSyncQueue = createBullMqQueue(queueNames.searchSync, config);
    this.catalogReindexQueue = createBullMqQueue(queueNames.catalogReindex, config);
    this.metricsService = createWorkerMetricsService();

    // Map all queues for metrics collection
    this.allQueues = new Map([
      [queueNames.settlementConfirmation, this.settlementQueue],
      [queueNames.deadLetter, this.deadLetterQueue],
      [queueNames.resourceIndexing, this.resourceIndexingQueue],
      [queueNames.searchSync, this.searchSyncQueue],
      [queueNames.catalogReindex, this.catalogReindexQueue]
    ]);
  }

  async start() {
    this.workers.push(
      new Worker(
        queueNames.resourceIndexing,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.resourceIndexing,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.resourceIndexing,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined
              if (
                !(await enforceWorkerRetryBudget({
                  job,
                  queueName: queueNames.resourceIndexing,
                  payload,
                  budgetStore: this.retryBudgetStore,
                  deadLetterQueue: this.deadLetterQueue,
                  budgetLimit: this.lineageRetryBudget
                }))
              ) {
                return;
              }

              await handleResourceIndexing(job as Job<ResourceIndexingJobData>, {
                resolveSellerStatus: resolveSellerStatusFromDb
              });
              this.recordProcessedJob(job, queueNames.resourceIndexing);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add settlement confirmation worker
    const settlementWorker = new Worker(
      queueNames.settlementConfirmation,
      async (job: Job<Record<string, unknown>>) =>
        traceWorkerJob(
          job,
          queueNames.settlementConfirmation,
          async () => {
            const payload = await validateJobPayload(
              job,
              queueNames.settlementConfirmation,
              this.deadLetterQueue
            );
            if (payload === null) return; // Job was quarantined
            if (
              !(await enforceWorkerRetryBudget({
                job,
                queueName: queueNames.settlementConfirmation,
                payload,
                budgetStore: this.retryBudgetStore,
                deadLetterQueue: this.deadLetterQueue,
                budgetLimit: this.lineageRetryBudget,
                onMarkSettlementReconciliation: async ({ reason }) => {
                  await markReconciliationDeadLetter(
                    getPrismaClient(),
                    payload as unknown as SettlementConfirmationJobData,
                    reason
                  );
                }
              }))
            ) {
              return;
            }

            await handleSettlementConfirmation(
              job as Job<SettlementConfirmationJobData>,
              this.config
            );
            this.recordProcessedJob(job, queueNames.settlementConfirmation);
          },
          this.metricsService
        ),
      {
        connection: this.connection
      }
    );
    settlementWorker.on("failed", (job, error) => {
      if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.deadLetterSettlement(job as Job<SettlementConfirmationJobData>, error);
      }
    });
    this.workers.push(settlementWorker);

    // Add search sync worker
    this.workers.push(
      new Worker(
        queueNames.searchSync,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.searchSync,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.searchSync,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined
              if (
                !(await enforceWorkerRetryBudget({
                  job,
                  queueName: queueNames.searchSync,
                  payload,
                  budgetStore: this.retryBudgetStore,
                  deadLetterQueue: this.deadLetterQueue,
                  budgetLimit: this.lineageRetryBudget
                }))
              ) {
                return;
              }

              await handleSearchSync(job as Job<SearchSyncJobData>, {
                resolveSellerStatus: resolveSellerStatusFromDb,
                // Drift detection emits idempotent repair jobs and its own
                // cursor-based continuation jobs through the existing queues.
                repairQueues: {
                  resourceIndexing: this.resourceIndexingQueue,
                  searchSync: this.searchSyncQueue
                }
              });
              this.recordProcessedJob(job, queueNames.searchSync);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add network health worker
    this.workers.push(
      new Worker(
        queueNames.networkHealth,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.networkHealth,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.networkHealth,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleNetworkHealth(job as Job<NetworkHealthJobData>);
              this.recordProcessedJob(job, queueNames.networkHealth);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add outbox relay worker
    this.workers.push(
      new Worker(
        queueNames.outboxRelay,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.outboxRelay,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.outboxRelay,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleOutboxRelay(job as Job<OutboxRelayJobData>, this.config);
              this.recordProcessedJob(job, queueNames.outboxRelay);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add receipt finalizer worker
    this.workers.push(
      new Worker(
        queueNames.receiptFinalizer,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.receiptFinalizer,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.receiptFinalizer,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined
              if (
                !(await enforceWorkerRetryBudget({
                  job,
                  queueName: queueNames.receiptFinalizer,
                  payload,
                  budgetStore: this.retryBudgetStore,
                  deadLetterQueue: this.deadLetterQueue,
                  budgetLimit: this.lineageRetryBudget
                }))
              ) {
                return;
              }

              await handleReceiptFinalizer(job as Job<ReceiptFinalizerJobData>);
              this.recordProcessedJob(job, queueNames.receiptFinalizer);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add stale payment cleanup worker
    this.workers.push(
      new Worker(
        queueNames.stalePaymentCleanup,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.stalePaymentCleanup,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.stalePaymentCleanup,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleStalePaymentCleanup(job as Job<StalePaymentCleanupJobData>);
              this.recordProcessedJob(job, queueNames.stalePaymentCleanup);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add outbox cleanup worker
    this.workers.push(
      new Worker(
        queueNames.outboxCleanup,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.outboxCleanup,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.outboxCleanup,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleOutboxCleanup(job as Job<OutboxCleanupJobData>, this.config);
              this.recordProcessedJob(job, queueNames.outboxCleanup);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add resource purge worker
    this.workers.push(
      new Worker(
        queueNames.resourcePurge,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.resourcePurge,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.resourcePurge,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleResourcePurge(job as Job<ResourcePurgeJobData>, this.config);
              this.recordProcessedJob(job, queueNames.resourcePurge);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    // Add catalog reindex worker
    this.workers.push(
      new Worker(
        queueNames.catalogReindex,
        async (job: Job<Record<string, unknown>>) =>
          traceWorkerJob(
            job,
            queueNames.catalogReindex,
            async () => {
              const payload = await validateJobPayload(
                job,
                queueNames.catalogReindex,
                this.deadLetterQueue
              );
              if (payload === null) return; // Job was quarantined

              await handleCatalogReindex(job as Job<CatalogReindexJobData>, {
                resolveSellerStatus: resolveSellerStatusFromDb
              });
              this.recordProcessedJob(job, queueNames.catalogReindex);
            },
            this.metricsService
          ),
        {
          connection: this.connection
        }
      )
    );

    await Promise.all(this.workers.map(async (worker) => worker.waitUntilReady()));

    // Start background metrics collection (every 10 seconds)
    this.startMetricsCollection();

    await this.resumePendingSettlements();
  }

  private startMetricsCollection() {
    this.metricsInterval = setInterval(() => {
      void this.collectQueueMetrics();
    }, 10000); // Collect metrics every 10 seconds
  }

  private async collectQueueMetrics() {
    if (this.allQueues.size === 0) {
      return;
    }

    // Collect metrics for all tracked queues in parallel
    await Promise.all(
      Array.from(this.allQueues.entries()).map(async ([queueName, queue]) => {
        await captureQueueMetrics(queue, this.metricsService, queueName);
      })
    );
  }

  async stop() {
    if (this.metricsInterval !== null) {
      clearInterval(this.metricsInterval);
      this.metricsInterval = null;
    }
    await Promise.all(this.workers.map((worker) => worker.close()));
    await Promise.all([
      this.settlementQueue.close(),
      this.deadLetterQueue.close(),
      this.resourceIndexingQueue.close(),
      this.searchSyncQueue.close(),
      this.catalogReindexQueue.close()
    ]);
    await this.connection.quit();
    await disconnectPrismaClient();
  }

  async enqueue(_job: WorkerJob) {
    throw new Error("Use BullMQ Queue instances to enqueue jobs for BullMqWorkerBackend.");
  }

  processedJobs() {
    return [...this.processed];
  }

  private recordProcessedJob(job: Job<Record<string, unknown>>, queueName: QueueName) {
    this.processed.push({
      id: String(job.id),
      name: job.name,
      queueName,
      data: job.data
    });
  }

  private async resumePendingSettlements() {
    await resumePendingSettlements(getPrismaClient(), this.settlementQueue);
  }

  private async deadLetterSettlement(job: Job<SettlementConfirmationJobData>, error: Error) {
    const reason =
      error.name === "ReconciliationPendingError"
        ? `Reconciliation retries exhausted: ${redactSensitiveText(error.message).slice(0, 300)}`
        : "Reconciliation retries exhausted after an internal dependency failure.";
    await this.deadLetterQueue.add(
      "settlement-reconciliation-dead-letter",
      {
        sourceJobId: String(job.id),
        sourceQueue: queueNames.settlementConfirmation,
        correlationId: job.data.correlationId,
        traceparent: (job.data as SettlementConfirmationJobData & { traceparent?: string })
          .traceparent,
        paymentAttemptId: job.data.paymentAttemptId,
        settlementId: job.data.settlementId,
        reason
      },
      {
        jobId: `dead-letter-${settlementReconciliationJobId(job.data.paymentAttemptId)}`,
        removeOnComplete: false,
        removeOnFail: false
      }
    );
    await markReconciliationDeadLetter(getPrismaClient(), job.data, reason);
  }
}

export type WorkerAppOptions = {
  config?: AppConfig;
  backend?: WorkerBackend;
};

export function createWorkerApp(options: WorkerAppOptions = {}) {
  const config = options.config ?? loadConfig();
  const backend =
    options.backend ??
    (config.nodeEnv === "production" && config.lumenEnv !== "local"
      ? new BullMqWorkerBackend(config)
      : new InMemoryWorkerBackend());
  let shutdownRegistered = false;

  return {
    config,
    queueNames,
    async start() {
      await backend.start();
      registerGracefulShutdownOnce(async () => {
        await backend.stop();
      }, shutdownRegistered);
      shutdownRegistered = true;
    },
    async stop() {
      await backend.stop();
    },
    async enqueueTestJob() {
      await backend.enqueue({
        id: "job_test",
        name: "worker.health-check",
        queueName: queueNames.resourceIndexing,
        data: {
          ok: true
        }
      });
    },
    processedJobs() {
      return backend.processedJobs();
    }
  };
}

function registerGracefulShutdownOnce(handler: () => Promise<void>, alreadyRegistered: boolean) {
  if (alreadyRegistered) {
    return;
  }

  const shutdown = async () => {
    await handler();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
