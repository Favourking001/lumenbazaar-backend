import { type Queue } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createWorkerMetricsService,
  captureQueueMetrics,
  KNOWN_QUEUE_NAMES,
  type QueueDepthState,
  type WorkerMetricsService
} from "./metrics.js";

describe("WorkerMetricsService", () => {
  let metricsService: WorkerMetricsService;

  beforeEach(() => {
    metricsService = createWorkerMetricsService();
  });

  it("initializes with all known queues registered", async () => {
    const output = await metricsService.collect();
    expect(output).toContain("lumenbazaar_worker_queue_depth");
    // Verify all queues are initialized to 0
    for (const queue of KNOWN_QUEUE_NAMES) {
      expect(output).toContain(`queue="${queue}"`);
    }
  });

  it("records queue depth by state", async () => {
    metricsService.updateQueueDepth("settlement-confirmation", {
      active: 5,
      waiting: 10,
      delayed: 3,
      failed: 1
    });

    const output = await metricsService.collect();
    expect(output).toContain('lumenbazaar_worker_queue_depth{queue="settlement-confirmation",state="active"} 5');
    expect(output).toContain(
      'lumenbazaar_worker_queue_depth{queue="settlement-confirmation",state="waiting"} 10'
    );
    expect(output).toContain(
      'lumenbazaar_worker_queue_depth{queue="settlement-confirmation",state="delayed"} 3'
    );
    expect(output).toContain(
      'lumenbazaar_worker_queue_depth{queue="settlement-confirmation",state="failed"} 1'
    );
  });

  it("records oldest job age as a histogram", async () => {
    metricsService.updateOldestJobAge("resource-indexing", 5000); // 5 seconds
    metricsService.updateOldestJobAge("resource-indexing", 15000); // 15 seconds

    const output = await metricsService.collect();
    expect(output).toContain("lumenbazaar_worker_oldest_job_age_seconds");
    expect(output).toContain('queue="resource-indexing"');
  });

  it("records processing duration by outcome", async () => {
    metricsService.observeProcessingDuration("settlement-confirmation", 1234, "success");
    metricsService.observeProcessingDuration("settlement-confirmation", 500, "failed");

    const output = await metricsService.collect();
    expect(output).toContain("lumenbazaar_worker_processing_duration_seconds");
    expect(output).toContain('queue="settlement-confirmation",outcome="success"');
    expect(output).toContain('queue="settlement-confirmation",outcome="failed"');
  });

  it("ignores negative values for queue depth", async () => {
    metricsService.updateQueueDepth("network-health", {
      active: -1,
      waiting: -5,
      delayed: 0,
      failed: 0
    });

    const output = await metricsService.collect();
    expect(output).toContain('queue="network-health",state="active"} 0');
    expect(output).toContain('queue="network-health",state="waiting"} 0');
  });

  it("ignores negative age values", async () => {
    // Should coerce to 0 without error
    metricsService.updateOldestJobAge("search-sync", -100);
    const output = await metricsService.collect();
    expect(output).toContain("lumenbazaar_worker_oldest_job_age_seconds");
  });

  it("ignores metrics for unknown queues", async () => {
    metricsService.updateQueueDepth("unknown-queue" as any, {
      active: 10,
      waiting: 20,
      delayed: 5,
      failed: 2
    });

    metricsService.updateOldestJobAge("unknown-queue" as any, 1000);
    metricsService.observeProcessingDuration("unknown-queue" as any, 500, "success");

    // Should collect without throwing; unknown queue metrics are dropped
    const output = await metricsService.collect();
    expect(output).not.toContain('queue="unknown-queue"');
  });

  it("tracks multiple queues independently", async () => {
    metricsService.updateQueueDepth("settlement-confirmation", {
      active: 1,
      waiting: 2,
      delayed: 3,
      failed: 4
    });
    metricsService.updateQueueDepth("resource-indexing", {
      active: 10,
      waiting: 20,
      delayed: 30,
      failed: 40
    });

    const output = await metricsService.collect();
    expect(output).toContain(
      'lumenbazaar_worker_queue_depth{queue="settlement-confirmation",state="active"} 1'
    );
    expect(output).toContain(
      'lumenbazaar_worker_queue_depth{queue="resource-indexing",state="active"} 10'
    );
  });

  it("produces valid Prometheus format", async () => {
    metricsService.updateQueueDepth("network-health", {
      active: 5,
      waiting: 10,
      delayed: 3,
      failed: 1
    });
    metricsService.updateOldestJobAge("network-health", 2500);
    metricsService.observeProcessingDuration("network-health", 1500, "success");

    const output = await metricsService.collect();

    // Check Prometheus format: HELP and TYPE lines present
    expect(output).toContain("# HELP lumenbazaar_worker_queue_depth");
    expect(output).toContain("# TYPE lumenbazaar_worker_queue_depth gauge");
    expect(output).toContain("# HELP lumenbazaar_worker_oldest_job_age_seconds");
    expect(output).toContain("# TYPE lumenbazaar_worker_oldest_job_age_seconds histogram");
  });
});

describe("captureQueueMetrics", () => {
  let metricsService: WorkerMetricsService;
  let mockQueue: Partial<Queue>;

  beforeEach(() => {
    metricsService = createWorkerMetricsService();
    mockQueue = {
      getActiveCount: vi.fn(),
      getWaitingCount: vi.fn(),
      getDelayedCount: vi.fn(),
      getFailedCount: vi.fn(),
      getWaiting: vi.fn(),
      getActive: vi.fn(),
      getDelayed: vi.fn()
    };
  });

  it("captures queue depth correctly", async () => {
    const updateQueueDepth = vi.spyOn(metricsService, "updateQueueDepth");
    const updateOldestJobAge = vi.spyOn(metricsService, "updateOldestJobAge");

    (mockQueue.getActiveCount as any).mockResolvedValue(2);
    (mockQueue.getWaitingCount as any).mockResolvedValue(5);
    (mockQueue.getDelayedCount as any).mockResolvedValue(1);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);
    (mockQueue.getWaiting as any).mockResolvedValue([
      { timestamp: Date.now() - 3000, id: "job1" }
    ]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "settlement-confirmation");

    expect(updateQueueDepth).toHaveBeenCalledWith("settlement-confirmation", {
      active: 2,
      waiting: 5,
      delayed: 1,
      failed: 0
    });

    // Age should be approximately 3000ms
    const ageCall = updateOldestJobAge.mock.calls[0];
    expect(ageCall?.[0]).toBe("settlement-confirmation");
    expect(ageCall?.[1]).toBeGreaterThanOrEqual(2900);
    expect(ageCall?.[1]).toBeLessThanOrEqual(3100);
  });

  it("finds oldest job from waiting queue first", async () => {
    const updateOldestJobAge = vi.spyOn(metricsService, "updateOldestJobAge");

    (mockQueue.getActiveCount as any).mockResolvedValue(0);
    (mockQueue.getWaitingCount as any).mockResolvedValue(3);
    (mockQueue.getDelayedCount as any).mockResolvedValue(0);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);

    const oldTime = Date.now() - 10000;
    (mockQueue.getWaiting as any).mockResolvedValue([
      { timestamp: oldTime, id: "job1" }
    ]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "resource-indexing");

    // Should find the job in waiting queue
    const ageCall = updateOldestJobAge.mock.calls[0];
    expect(ageCall?.[0]).toBe("resource-indexing");
    expect(ageCall?.[1]).toBeGreaterThanOrEqual(9900);
    expect(ageCall?.[1]).toBeLessThanOrEqual(10100);
  });

  it("falls back to active jobs when waiting is empty", async () => {
    const updateOldestJobAge = vi.spyOn(metricsService, "updateOldestJobAge");

    (mockQueue.getActiveCount as any).mockResolvedValue(2);
    (mockQueue.getWaitingCount as any).mockResolvedValue(0);
    (mockQueue.getDelayedCount as any).mockResolvedValue(0);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);

    const oldTime = Date.now() - 5000;
    (mockQueue.getWaiting as any).mockResolvedValue([]);
    (mockQueue.getActive as any).mockResolvedValue([
      { timestamp: oldTime, id: "job1" }
    ]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "search-sync");

    const ageCall = updateOldestJobAge.mock.calls[0];
    expect(ageCall?.[0]).toBe("search-sync");
    expect(ageCall?.[1]).toBeGreaterThanOrEqual(4900);
    expect(ageCall?.[1]).toBeLessThanOrEqual(5100);
  });

  it("falls back to delayed jobs when no active or waiting", async () => {
    const updateOldestJobAge = vi.spyOn(metricsService, "updateOldestJobAge");

    (mockQueue.getActiveCount as any).mockResolvedValue(0);
    (mockQueue.getWaitingCount as any).mockResolvedValue(0);
    (mockQueue.getDelayedCount as any).mockResolvedValue(2);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);

    (mockQueue.getWaiting as any).mockResolvedValue([]);
    (mockQueue.getActive as any).mockResolvedValue([]);

    const oldTime = Date.now() - 7000;
    (mockQueue.getDelayed as any).mockResolvedValue([
      { timestamp: oldTime, id: "job1" }
    ]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "receipt-finalizer");

    const ageCall = updateOldestJobAge.mock.calls[0];
    expect(ageCall?.[0]).toBe("receipt-finalizer");
    expect(ageCall?.[1]).toBeGreaterThanOrEqual(6900);
    expect(ageCall?.[1]).toBeLessThanOrEqual(7100);
  });

  it("handles jobs without timestamp gracefully", async () => {
    const updateOldestJobAge = vi.spyOn(metricsService, "updateOldestJobAge");

    (mockQueue.getActiveCount as any).mockResolvedValue(1);
    (mockQueue.getWaitingCount as any).mockResolvedValue(0);
    (mockQueue.getDelayedCount as any).mockResolvedValue(0);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);

    // Job without timestamp property
    (mockQueue.getWaiting as any).mockResolvedValue([]);
    (mockQueue.getActive as any).mockResolvedValue([
      { id: "job1" } // No timestamp
    ]);
    (mockQueue.getDelayed as any).mockResolvedValue([]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "stale-payment-cleanup");

    // Should not update age when timestamp is missing
    expect(updateOldestJobAge).not.toHaveBeenCalled();
  });

  it("silently handles queue connection failures", async () => {
    (mockQueue.getActiveCount as any).mockRejectedValue(new Error("Redis connection failed"));

    // Should not throw
    await expect(
      captureQueueMetrics(mockQueue as Queue, metricsService, "webhook-delivery")
    ).resolves.toBeUndefined();
  });

  it("handles empty queue gracefully", async () => {
    (mockQueue.getActiveCount as any).mockResolvedValue(0);
    (mockQueue.getWaitingCount as any).mockResolvedValue(0);
    (mockQueue.getDelayedCount as any).mockResolvedValue(0);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);
    (mockQueue.getWaiting as any).mockResolvedValue([]);

    const updateQueueDepth = vi.spyOn(metricsService, "updateQueueDepth");

    await captureQueueMetrics(mockQueue as Queue, metricsService, "outbox-relay");

    expect(updateQueueDepth).toHaveBeenCalledWith("outbox-relay", {
      active: 0,
      waiting: 0,
      delayed: 0,
      failed: 0
    });
  });

  it("distinguishes retries in failed queue from waiting jobs", async () => {
    const updateQueueDepth = vi.spyOn(metricsService, "updateQueueDepth");

    (mockQueue.getActiveCount as any).mockResolvedValue(0);
    (mockQueue.getWaitingCount as any).mockResolvedValue(10);
    (mockQueue.getDelayedCount as any).mockResolvedValue(0);
    (mockQueue.getFailedCount as any).mockResolvedValue(5);
    (mockQueue.getWaiting as any).mockResolvedValue([]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "resource-purge");

    expect(updateQueueDepth).toHaveBeenCalledWith("resource-purge", {
      active: 0,
      waiting: 10,
      delayed: 0,
      failed: 5
    });
  });

  it("distinguishes delayed jobs from waiting jobs", async () => {
    const updateQueueDepth = vi.spyOn(metricsService, "updateQueueDepth");

    (mockQueue.getActiveCount as any).mockResolvedValue(0);
    (mockQueue.getWaitingCount as any).mockResolvedValue(8);
    (mockQueue.getDelayedCount as any).mockResolvedValue(3);
    (mockQueue.getFailedCount as any).mockResolvedValue(0);
    (mockQueue.getWaiting as any).mockResolvedValue([]);

    await captureQueueMetrics(mockQueue as Queue, metricsService, "outbox-cleanup");

    expect(updateQueueDepth).toHaveBeenCalledWith("outbox-cleanup", {
      active: 0,
      waiting: 8,
      delayed: 3,
      failed: 0
    });
  });
});

describe("metrics cleanup", () => {
  it("does not leak job payloads in metrics", async () => {
    const metricsService = createWorkerMetricsService();

    // Record with various payloads
    metricsService.updateQueueDepth("settlement-confirmation", {
      active: 1,
      waiting: 2,
      delayed: 0,
      failed: 0
    });
    metricsService.updateOldestJobAge("settlement-confirmation", 5000);
    metricsService.observeProcessingDuration("settlement-confirmation", 1000, "success");

    const output = await metricsService.collect();

    // Verify no arbitrary data appears in metrics
    // Metric output should only contain labels, buckets, and counts
    const lines = output.split("\n");
    for (const line of lines) {
      // Skip comments and empty lines
      if (line.startsWith("#") || line.trim() === "") {
        continue;
      }
      // All metrics should follow Prometheus format: name{labels} value
      expect(line).toMatch(/^[a-z_]+(\{[^}]+\})?\s+[\d.e+-]+$/);
    }
  });
});
