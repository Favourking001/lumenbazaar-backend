import { describe, expect, it, vi } from "vitest";

import { resetTransactionRetryMetrics, runWithTransactionRetry } from "@lumenbazaar/shared";

import { createMetricsService, type MetricsService } from "./metrics.js";
import { type ResourceService } from "./resources.js";
import { SearchService } from "./search.js";

describe("MetricsService", () => {
  it("exposes required operator and public dashboard metrics", async () => {
    const metrics = createMetricsService();

    metrics.observeVerifyLatency("stellar:testnet", 25);
    metrics.observeSettleLatency("stellar:testnet", 50);
    metrics.observeSearchLatency(8);
    metrics.recordRpcError("stellar:testnet", "settle");
    metrics.recordSettlementResult("stellar:testnet", "settled");
    metrics.recordSettlementResult("stellar:testnet", "failed");
    metrics.setQueueDepth("settlement-confirmation", 4);
    metrics.recordVerification("stellar:testnet", "accepted");
    metrics.recordReplayRejection("stellar:testnet");
    metrics.observeFinality("stellar:testnet", 750, "confirmed");
    metrics.recordReconciliation("stellar:testnet", "needs_review");
    metrics.recordCatalog("http", "accepted");
    metrics.recordSchemaCacheEvent(
      { type: "hit" },
      {
        hits: 1,
        misses: 1,
        evictions: 0,
        expirations: 0,
        rejections: {
          invalid: 0,
          too_large: 0,
          too_large_for_cache: 0,
          collision: 0,
          in_flight_limit: 0
        },
        entries: 1,
        bytes: 512,
        maxEntries: 256,
        maxBytes: 4_194_304
      }
    );
    metrics.recordSchemaCacheEvent(
      { type: "rejection", reason: "invalid" },
      {
        hits: 1,
        misses: 1,
        evictions: 0,
        expirations: 0,
        rejections: {
          invalid: 1,
          too_large: 0,
          too_large_for_cache: 0,
          collision: 0,
          in_flight_limit: 0
        },
        entries: 1,
        bytes: 512,
        maxEntries: 256,
        maxBytes: 4_194_304
      }
    );
    metrics.setDependencyStatus("postgres", true);
    metrics.setStuckSettlements("stellar:testnet", 2);
    metrics.setReconciliationBacklog("stellar:testnet", 1);

    const output = await metrics.collect();

    expect(output).toContain("lumenbazaar_api_uptime_seconds");
    expect(output).toContain("lumenbazaar_verify_latency_seconds");
    expect(output).toContain("lumenbazaar_settle_latency_seconds");
    expect(output).toContain("lumenbazaar_rpc_errors_total");
    expect(output).toContain("lumenbazaar_settlement_success_rate");
    expect(output).toContain("lumenbazaar_queue_depth");
    expect(output).toContain("lumenbazaar_search_latency_seconds");
    expect(output).toContain("lumenbazaar_verifications_total");
    expect(output).toContain("lumenbazaar_replay_rejections_total");
    expect(output).toContain("lumenbazaar_finality_seconds");
    expect(output).toContain("lumenbazaar_reconciliation_total");
    expect(output).toContain("lumenbazaar_catalog_total");
    expect(output).toContain('lumenbazaar_schema_cache_total{event="hit",reason="none"} 1');
    expect(output).toContain(
      'lumenbazaar_schema_cache_total{event="rejection",reason="invalid"} 1'
    );
    expect(output).toContain("lumenbazaar_schema_cache_entries 1");
    expect(output).toContain("lumenbazaar_schema_cache_bytes 512");
    expect(output).toContain('lumenbazaar_dependency_up{dependency="postgres"} 1');
    expect(output).toContain('lumenbazaar_stuck_settlements{network="stellar:testnet"} 2');
    expect(output).toContain('lumenbazaar_reconciliation_backlog{network="stellar:testnet"} 1');
    expect(output).toContain('lumenbazaar_settlement_success_rate{network="stellar:testnet"} 0.5');
    expect(output).toContain('lumenbazaar_queue_depth{queue="settlement-confirmation"} 4');
  });

  it("records search latency through SearchService", async () => {
    const metrics: MetricsService = {
      collect: vi.fn(async () => ""),
      observeVerifyLatency: vi.fn(),
      observeSettleLatency: vi.fn(),
      observeSearchLatency: vi.fn(),
      recordRpcError: vi.fn(),
      recordSettlementResult: vi.fn(),
      setQueueDepth: vi.fn(),
      observeFinality: vi.fn(),
      recordVerification: vi.fn(),
      recordReplayRejection: vi.fn(),
      recordReconciliation: vi.fn(),
      recordCatalog: vi.fn(),
      recordSchemaCacheEvent: vi.fn(),
      setDependencyStatus: vi.fn(),
      setStuckSettlements: vi.fn(),
      setReconciliationBacklog: vi.fn()
    };
    const resourceService = {
      async listResources() {
        return {
          resources: [],
          nextCursor: null
        };
      }
    } as unknown as ResourceService;
    const searchService = new SearchService(resourceService, metrics);

    await searchService.search({ q: "weather" });

    expect(metrics.observeSearchLatency).toHaveBeenCalledWith(expect.any(Number));
  });

  it("exports database transaction retry counters", async () => {
    resetTransactionRetryMetrics();
    await expect(
      runWithTransactionRetry(
        { operation: "test.metrics_export", maxAttempts: 1, sleep: async () => undefined },
        async () => {
          throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
        }
      )
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    const output = await createMetricsService().collect();

    expect(output).toContain(
      'lumenbazaar_db_transaction_retries_total{operation="test.metrics_export",conflict="deadlock",outcome="exhausted"} 1'
    );
    resetTransactionRetryMetrics();
  });
});
