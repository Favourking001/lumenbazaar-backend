import { type Queue } from "bullmq";
import { Gauge, Histogram, Registry } from "prom-client";

import type { QueueName } from "./queues.js";

export const KNOWN_QUEUE_NAMES = [
  "settlement-confirmation",
  "resource-indexing",
  "search-sync",
  "conformance-runner",
  "network-health",
  "receipt-finalizer",
  "stale-payment-cleanup",
  "webhook-delivery",
  "outbox-relay",
  "outbox-cleanup",
  "resource-purge",
  "dead-letter"
] as const;

/**
 * Worker queue metrics for monitoring job backlogs and processing performance.
 * Distinguishes retries and delayed jobs to identify bottlenecks.
 */
export type WorkerMetricsService = {
  collect: () => Promise<string>;
  /**
   * Record the depth of a bounded queue at a point in time.
   * Counts active, delayed, and retry jobs as separate metrics.
   */
  updateQueueDepth: (queue: QueueName, state: QueueDepthState) => void;
  /**
   * Record the age of the oldest job in a queue (latency metric).
   * Helps identify growing backlogs before user-facing timeouts.
   */
  updateOldestJobAge: (queue: QueueName, ageMs: number) => void;
  /**
   * Record the duration of job processing from start to completion.
   * Captured per queue and outcome to track performance trends.
   */
  observeProcessingDuration: (queue: QueueName, durationMs: number, outcome: "success" | "failed") => void;
};

/**
 * Queue depth breakdown to distinguish job states and identify specific bottlenecks.
 */
export type QueueDepthState = {
  active: number; // Currently being processed
  waiting: number; // Queued and ready to process
  delayed: number; // Delayed (backoff or scheduled retry)
  failed: number; // Failed and may retry
};

const PROCESSING_DURATION_BUCKETS_SECONDS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120
];

const OLDEST_JOB_AGE_BUCKETS_SECONDS = [
  1, 5, 10, 30, 60, 300, 900, 1800, 3600, 7200, 14400
];

export function createWorkerMetricsService(): WorkerMetricsService {
  const registry = new Registry();

  /**
   * Queue depth gauge split by queue name and job state.
   * Bounded label set prevents cardinality explosion.
   */
  const queueDepthGauge = new Gauge({
    name: "lumenbazaar_worker_queue_depth",
    help: "Current job count in bounded queue by name and state (active, waiting, delayed, failed).",
    labelNames: ["queue", "state"] as const,
    registers: [registry]
  });

  /**
   * Age of oldest job in queue (latency metric).
   * Helps identify growing settlement and indexing backlogs before user-facing timeouts.
   */
  const oldestJobAgeSeconds = new Histogram({
    name: "lumenbazaar_worker_oldest_job_age_seconds",
    help: "Age of the oldest job in bounded queue in seconds. Identifies growing backlogs.",
    labelNames: ["queue"] as const,
    buckets: OLDEST_JOB_AGE_BUCKETS_SECONDS,
    registers: [registry]
  });

  /**
   * Job processing duration histogram.
   * Tracks how long jobs take to complete, split by queue and outcome.
   * Useful for identifying queues with slow or failing jobs.
   */
  const processingDurationSeconds = new Histogram({
    name: "lumenbazaar_worker_processing_duration_seconds",
    help: "Job processing duration in seconds by bounded queue and outcome.",
    labelNames: ["queue", "outcome"] as const,
    buckets: PROCESSING_DURATION_BUCKETS_SECONDS,
    registers: [registry]
  });

  // Initialize all queues with zero depth for all states
  for (const queue of KNOWN_QUEUE_NAMES) {
    for (const state of ["active", "waiting", "delayed", "failed"] as const) {
      queueDepthGauge.set({ queue, state }, 0);
    }
  }

  return {
    async collect() {
      return registry.metrics();
    },

    updateQueueDepth(queue, state) {
      if (!isKnownQueue(queue)) {
        return;
      }
      queueDepthGauge.set({ queue, state: "active" }, Math.max(0, state.active));
      queueDepthGauge.set({ queue, state: "waiting" }, Math.max(0, state.waiting));
      queueDepthGauge.set({ queue, state: "delayed" }, Math.max(0, state.delayed));
      queueDepthGauge.set({ queue, state: "failed" }, Math.max(0, state.failed));
    },

    updateOldestJobAge(queue, ageMs) {
      if (!isKnownQueue(queue)) {
        return;
      }
      const ageSeconds = Math.max(0, ageMs) / 1000;
      oldestJobAgeSeconds.observe({ queue }, ageSeconds);
    },

    observeProcessingDuration(queue, durationMs, outcome) {
      if (!isKnownQueue(queue)) {
        return;
      }
      const durationSeconds = Math.max(0, durationMs) / 1000;
      processingDurationSeconds.observe({ queue, outcome }, durationSeconds);
    }
  };
}

function isKnownQueue(queue: string): boolean {
  return KNOWN_QUEUE_NAMES.includes(queue as QueueName);
}

/**
 * Collect queue depth and oldest job age metrics from a BullMQ queue.
 * Returns immediately if queue stats cannot be retrieved.
 * Safe for periodic background updates (e.g., every 10 seconds).
 */
export async function captureQueueMetrics(
  queue: Queue,
  metricsService: WorkerMetricsService,
  queueName: QueueName
): Promise<void> {
  try {
    // Get queue counts by state
    const [active, waiting, delayed, failed] = await Promise.all([
      queue.getActiveCount(),
      queue.getWaitingCount(),
      queue.getDelayedCount(),
      queue.getFailedCount()
    ]);

    // Update depth metrics
    metricsService.updateQueueDepth(queueName, {
      active,
      waiting,
      delayed,
      failed
    });

    // Find oldest job for latency metric
    // Check waiting jobs first (most common case for backlogs)
    const waitingJobs = await queue.getWaiting(0, 0);
    if (waitingJobs.length > 0 && waitingJobs[0] !== undefined) {
      const oldestJob = waitingJobs[0];
      if (oldestJob.timestamp !== undefined) {
        const ageMs = Date.now() - oldestJob.timestamp;
        metricsService.updateOldestJobAge(queueName, ageMs);
      }
    } else {
      // If no waiting jobs, check active jobs
      const activeJobs = await queue.getActive(0, 0);
      if (activeJobs.length > 0 && activeJobs[0] !== undefined) {
        const oldestJob = activeJobs[0];
        if (oldestJob.timestamp !== undefined) {
          const ageMs = Date.now() - oldestJob.timestamp;
          metricsService.updateOldestJobAge(queueName, ageMs);
        }
      } else if (delayed > 0) {
        // Check delayed jobs if no active or waiting
        const delayedJobs = await queue.getDelayed(0, 0);
        if (delayedJobs.length > 0 && delayedJobs[0] !== undefined) {
          const oldestJob = delayedJobs[0];
          if (oldestJob.timestamp !== undefined) {
            const ageMs = Date.now() - oldestJob.timestamp;
            metricsService.updateOldestJobAge(queueName, ageMs);
          }
        }
      }
    }
  } catch (error) {
    // Silently ignore transient connection failures
    // Queue metrics are informational; failures should not affect worker operation
  }
}
