import { type Job } from "bullmq";

import {
  getPrismaClient,
  redactSensitiveText,
  shouldSkipSuspendedSellerWork,
  type SellerStatusResolver
} from "@lumenbazaar/shared";
import { type PrismaClient } from "@prisma/client";
import { type Queue } from "bullmq";

import { buildRankingFields, buildSearchBody } from "./resourceIndexing.js";
import {
  handleSearchDrift,
  type SearchDriftJobData,
  type SearchDriftMetricsSink
} from "./searchDrift.js";

export type SearchSyncJobData =
  | {
      action: "rebuild" | "mark_stale";
      resourceId?: string;
      network?: string;
    }
  | SearchDriftJobData;

/**
 * Search Sync Worker
 * Manages search document synchronization and rebuilding of search indexes
 */
export async function handleSearchSync(
  job: Job<SearchSyncJobData>,
  dependencies: {
    db?: PrismaClient;
    resolveSellerStatus?: SellerStatusResolver;
    repairQueues?: {
      resourceIndexing: Queue;
      searchSync: Queue;
    };
    driftMetrics?: SearchDriftMetricsSink;
    now?: () => Date;
  } = {}
) {
  // Jobs arrive wrapped in the versioned envelope; direct calls pass the
  // payload itself. Accept both.
  const data = ((job.data as { payload?: unknown }).payload ?? job.data) as SearchSyncJobData;
  const { action } = data;
  const resourceId = "resourceId" in data ? data.resourceId : undefined;
  const network = data.network;

  try {
    const db = dependencies.db ?? getPrismaClient();

    if (action === "detect_drift") {
      await handleSearchDrift(
        {
          id: job.id,
          data: data as SearchDriftJobData,
          log: async (message: string) => job.log(message)
        } as Job<SearchDriftJobData>,
        {
          db,
          repairQueues: dependencies.repairQueues,
          resolveSellerStatus: dependencies.resolveSellerStatus,
          metrics: dependencies.driftMetrics,
          now: dependencies.now
        }
      );
    } else if (action === "rebuild") {
      job.log("Starting search index rebuild");

      // Get all resources that need indexing
      const where: Record<string, unknown> = {};
      if (network) {
        where.network = network;
      }

      const resources = await db.resource.findMany({
        where,
        take: 1000
      });

      let indexedCount = 0;
      let skippedSuspendedCount = 0;
      for (const resource of resources) {
        try {
          // Suspended sellers get no new indexed presence: skip their
          // resources during a rebuild. Marking documents stale (the
          // `mark_stale` action below) is cleanup and stays allowed.
          if (dependencies.resolveSellerStatus !== undefined) {
            const sellerStatus = await dependencies.resolveSellerStatus(resource.sellerId);
            if (shouldSkipSuspendedSellerWork(sellerStatus)) {
              skippedSuspendedCount++;
              continue;
            }
          }

          // Build search document
          const body = buildSearchBody(resource);
          const ranking = buildRankingFields(resource);
          const now = new Date();

          // Update SearchDocument in database with freshness metadata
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

          indexedCount++;
        } catch (err) {
          const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
          job.log(`Failed to index resource ${resource.id}: ${errorMsg}`);
        }
      }

      job.log(
        `Search index rebuild complete: ${indexedCount} resources indexed` +
          (skippedSuspendedCount > 0
            ? `, ${skippedSuspendedCount} skipped for suspended sellers`
            : "")
      );

      // Record the sync event
      await db.catalogEvent.create({
        data: {
          type: "search_sync",
          status: "success",
          reason: null,
          metadata: {
            action: "rebuild",
            indexedCount,
            skippedSuspendedCount,
            network: network ?? "all"
          }
        }
      });
    } else if (action === "mark_stale") {
      job.log("Marking search documents as stale");

      // Mark specific resource as stale
      if (resourceId) {
        await db.searchDocument.update({
          where: { resourceId },
          data: { stale: true }
        });

        job.log(`Marked resource ${resourceId} search document as stale`);
      } else {
        // Mark all documents as stale
        await db.searchDocument.updateMany({
          data: { stale: true }
        });

        job.log("Marked all search documents as stale");
      }

      // Record the stale marking event
      const eventData: {
        resourceId?: string;
        type: string;
        status: string;
        reason: null;
        metadata: Record<string, unknown>;
      } = {
        type: "search_sync",
        status: "success",
        reason: null,
        metadata: {
          action: "mark_stale",
          resourceId: resourceId ?? "all"
        }
      };

      if (resourceId) {
        eventData.resourceId = resourceId;
      }

      await db.catalogEvent.create({
        data: eventData as Parameters<typeof db.catalogEvent.create>[0]["data"]
      });
    } else {
      throw new Error(`Unsupported search sync action: ${String(action)}`);
    }
  } catch (err) {
    const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
    job.log(`Search sync job failed: ${errorMsg}`);

    // Record failure
    try {
      const db = dependencies.db ?? getPrismaClient();
      const failureData: {
        resourceId?: string;
        type: string;
        status: string;
        reason: string;
        metadata: Record<string, unknown>;
      } = {
        type: "search_sync",
        status: "failed",
        reason: errorMsg,
        metadata: {
          action,
          error: errorMsg
        }
      };

      if (resourceId) {
        failureData.resourceId = resourceId;
      }

      await db.catalogEvent.create({
        data: failureData as Parameters<typeof db.catalogEvent.create>[0]["data"]
      });
    } catch {
      job.log("Failed to record search sync failure event");
    }

    // Re-throw to trigger retry
    throw err;
  }
}
