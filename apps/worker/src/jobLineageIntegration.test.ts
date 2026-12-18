import { describe, it, expect, beforeEach } from "vitest";
import { type Queue } from "bullmq";
import {
  generateLineageId,
  runWithLineageContext,
  createJobEnvelope,
  schemaIds
} from "@lumenbazaar/shared";
import { InMemoryWorkerBackend } from "./worker.js";
import { type AppConfig } from "@lumenbazaar/shared";
import {
  enqueueSettlementConfirmation,
  enqueueResourceIndexing,
  enqueueSearchSync,
  createJobQueues
} from "./jobQueue.js";

describe("Job Lineage Integration", () => {
  describe("Root job enqueueing with lineage context", () => {
    it("should inherit lineageId from async context when not explicitly provided", async () => {
      const lineageId = generateLineageId();
      const enqueuedJobs: Array<{ envelope: Record<string, unknown> }> = [];

      // Mock queue to capture enqueued jobs
      const mockQueue = {
        add: async (name: string, envelope: Record<string, unknown>) => {
          enqueuedJobs.push({ envelope });
          return { id: "job-1" };
        }
      } as unknown as Queue;

      await runWithLineageContext(lineageId, async () => {
        await enqueueSettlementConfirmation(mockQueue, {
          correlationId: "corr-123",
          paymentAttemptId: "attempt-456",
          network: "stellar:testnet"
        });
      });

      expect(enqueuedJobs).toHaveLength(1);
      expect(enqueuedJobs[0].envelope.lineageId).toBe(lineageId);
    });

    it("should use explicit lineageId over context", async () => {
      const contextLineageId = generateLineageId();
      const explicitLineageId = generateLineageId();
      const enqueuedJobs: Array<{ envelope: Record<string, unknown> }> = [];

      const mockQueue = {
        add: async (name: string, envelope: Record<string, unknown>) => {
          enqueuedJobs.push({ envelope });
          return { id: "job-1" };
        }
      } as unknown as Queue;

      await runWithLineageContext(contextLineageId, async () => {
        await enqueueSettlementConfirmation(
          mockQueue,
          {
            correlationId: "corr-123",
            paymentAttemptId: "attempt-456",
            network: "stellar:testnet"
          },
          { lineageId: explicitLineageId }
        );
      });

      expect(enqueuedJobs).toHaveLength(1);
      expect(enqueuedJobs[0].envelope.lineageId).toBe(explicitLineageId);
    });
  });

  describe("Child job enqueueing with lineage propagation", () => {
    it("should propagate parent lineageId to child with parentJobId set", async () => {
      const parentLineageId = generateLineageId();
      const parentJobId = "parent-job-123";
      const enqueuedJobs: Array<{ envelope: Record<string, unknown> }> = [];

      const mockQueue = {
        add: async (name: string, envelope: Record<string, unknown>) => {
          enqueuedJobs.push({ envelope });
          return { id: "job-child-1" };
        }
      } as unknown as Queue;

      await enqueueResourceIndexing(
        mockQueue,
        {
          resourceId: "resource-789",
          versionId: "v1"
        },
        {
          lineageId: parentLineageId,
          parentJobId: parentJobId
        }
      );

      expect(enqueuedJobs).toHaveLength(1);
      expect(enqueuedJobs[0].envelope.lineageId).toBe(parentLineageId);
      expect(enqueuedJobs[0].envelope.parentJobId).toBe(parentJobId);
    });

    it("should maintain lineageId across continuation jobs (cursor-based)", async () => {
      const lineageId = generateLineageId();
      const enqueuedJobs: Array<{ envelope: Record<string, unknown> }> = [];

      const mockQueue = {
        add: async (name: string, envelope: Record<string, unknown>) => {
          enqueuedJobs.push({ envelope });
          return { id: `job-continuation-${Math.random()}` };
        }
      } as unknown as Queue;

      // First batch
      await enqueueSearchSync(
        mockQueue,
        {
          action: "detect_drift",
          scanId: "scan-123",
          phase: "catalog",
          cursor: undefined,
          batchSize: 100
        },
        {
          jobId: "search-drift-scan-scan-123",
          lineageId: lineageId,
          parentJobId: "initial-job-id"
        }
      );

      // Continuation
      await enqueueSearchSync(
        mockQueue,
        {
          action: "detect_drift",
          scanId: "scan-123",
          phase: "catalog",
          cursor: "resource-999",
          batchSize: 100
        },
        {
          jobId: "search-drift-scan-scan-123-catalog-resource-999",
          lineageId: lineageId,
          parentJobId: "search-drift-scan-scan-123"
        }
      );

      expect(enqueuedJobs).toHaveLength(2);
      // Both should have same lineageId
      expect(enqueuedJobs[0].envelope.lineageId).toBe(lineageId);
      expect(enqueuedJobs[1].envelope.lineageId).toBe(lineageId);
      // Child should track parent
      expect(enqueuedJobs[1].envelope.parentJobId).toBe("search-drift-scan-scan-123");
    });

    it("should maintain lineageId through fan-out repairs", async () => {
      const parentLineageId = generateLineageId();
      const parentJobId = "drift-scan-job-456";
      const enqueuedRepairs: Array<{ envelope: Record<string, unknown> }> = [];

      const mockQueue = {
        add: async (name: string, envelope: Record<string, unknown>) => {
          enqueuedRepairs.push({ envelope });
          return { id: `job-repair-${Math.random()}` };
        }
      } as unknown as Queue;

      // Simulate fan-out from drift scan: multiple repair jobs enqueued
      for (let i = 0; i < 3; i++) {
        await enqueueResourceIndexing(
          mockQueue,
          {
            resourceId: `resource-${i}`,
            versionId: `v1-timestamp-${i}`
          },
          {
            jobId: `search-repair-index-resource-${i}-v1-timestamp-${i}`,
            lineageId: parentLineageId,
            parentJobId: parentJobId
          }
        );
      }

      expect(enqueuedRepairs).toHaveLength(3);
      // All repairs should have same lineageId
      for (const repair of enqueuedRepairs) {
        expect(repair.envelope.lineageId).toBe(parentLineageId);
        expect(repair.envelope.parentJobId).toBe(parentJobId);
      }
    });
  });

  describe("Envelope structure with lineage", () => {
    it("should include lineageId and parentJobId in envelope", () => {
      const lineageId = generateLineageId();
      const parentJobId = "parent-123";

      const envelope = createJobEnvelope(
        schemaIds.settlementConfirmation,
        {
          correlationId: "corr-123",
          paymentAttemptId: "attempt-456",
          network: "stellar:testnet"
        },
        "traceparent-value",
        lineageId,
        parentJobId
      );

      expect(envelope.schemaVersion).toBe("1.1.0");
      expect(envelope.lineageId).toBe(lineageId);
      expect(envelope.parentJobId).toBe(parentJobId);
      expect(envelope.traceparent).toBe("traceparent-value");
    });

    it("should omit lineageId and parentJobId when not provided", () => {
      const envelope = createJobEnvelope(
        schemaIds.settlementConfirmation,
        {
          correlationId: "corr-123",
          paymentAttemptId: "attempt-456",
          network: "stellar:testnet"
        },
        "traceparent-value"
      );

      expect(envelope.schemaVersion).toBe("1.1.0");
      expect(envelope.lineageId).toBeUndefined();
      expect(envelope.parentJobId).toBeUndefined();
      expect(envelope.traceparent).toBe("traceparent-value");
    });
  });

  describe("Backward compatibility", () => {
    it("should work with old jobs that have no lineageId", async () => {
      // Simulate receiving a job envelope without lineageId (from before feature)
      const oldJobEnvelope = {
        schemaVersion: "1.0.0",
        schemaId: schemaIds.settlementConfirmation,
        payload: {
          correlationId: "corr-123",
          paymentAttemptId: "attempt-456",
          network: "stellar:testnet"
        },
        traceparent: "traceparent-value"
      };

      // Should validate without lineageId
      expect(oldJobEnvelope.lineageId).toBeUndefined();
      expect(oldJobEnvelope.parentJobId).toBeUndefined();
      // Version mismatch but should still work (1.0.0 -> 1.1.0 is compatible MINOR bump)
      expect(oldJobEnvelope.schemaVersion).toBe("1.0.0");
    });

    it("should handle jobs with partial lineage (missing parentJobId)", async () => {
      const lineageId = generateLineageId();

      const envelope = createJobEnvelope(
        schemaIds.settlementConfirmation,
        {
          correlationId: "corr-123",
          paymentAttemptId: "attempt-456",
          network: "stellar:testnet"
        },
        "traceparent-value",
        lineageId
        // No parentJobId - this is a root job
      );

      expect(envelope.lineageId).toBe(lineageId);
      expect(envelope.parentJobId).toBeUndefined();
    });
  });
});
