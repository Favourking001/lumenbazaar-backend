import { type Job } from "bullmq";

import { getPrismaClient, redactSensitiveText } from "@lumenbazaar/shared";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  createClockSkewMonitor,
  type ClockSkewMonitor,
  type ClockSkewObservation
} from "@lumenbazaar/stellar-payments";

export type NetworkHealthJobData = {
  network: "stellar:testnet" | "stellar:pubnet";
};

/**
 * Network Health Worker
 * Checks the health of Stellar network RPC and Horizon services.
 * Issue #221: Monitors clock skew between worker wall-clock and Stellar ledger time.
 */
export async function handleNetworkHealth(job: Job<NetworkHealthJobData>) {
  const { network } = job.data;

  try {
    const db = getPrismaClient();

    // Determine network config based on network ID
    const horizonUrl =
      network === "stellar:testnet"
        ? "https://horizon-testnet.stellar.org"
        : "https://horizon.stellar.org";
    const rpcUrl =
      network === "stellar:testnet"
        ? "https://soroban-testnet.stellar.org"
        : "https://mainnet.sorobanrpc.com";

    let rpcHealthy = false;
    let horizonHealthy = false;
    let latestLedger: number | null = null;

    // Create probe functions for clock skew measurement
    const horizonProbe = async (): Promise<ClockSkewObservation | null> => {
      try {
        const horizonClient = new StellarSdk.Horizon.Server(horizonUrl, { allowHttp: false });
        const ledger = await horizonClient.ledgers().order("desc").limit(1).call();

        if (ledger && ledger.records && ledger.records.length > 0 && ledger.records[0]) {
          const firstLedger = ledger.records[0] as unknown as Record<string, unknown>;
          const sequence = (firstLedger.sequence ?? 0) as number;
          const closeTime = (firstLedger.closed_at ?? null) as string | null;

          if (closeTime && sequence > 0) {
            return {
              ledgerSequence: sequence,
              ledgerCloseTimeIso: closeTime,
              observedAtMs: Date.now(),
              source: "horizon"
            };
          }
        }
      } catch {
        // Silently return null on probe failure
      }
      return null;
    };

    const rpcProbe = async (): Promise<ClockSkewObservation | null> => {
      try {
        const response = await fetch(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getLatestLedger",
            params: []
          })
        });

        if (response.ok) {
          const payload = (await response.json()) as unknown;
          if (typeof payload === "object" && payload !== null && "result" in payload) {
            const result = (payload as Record<string, unknown>).result;
            if (typeof result === "object" && result !== null && "sequence" in result) {
              const sequence = (result as Record<string, unknown>).sequence;
              if (typeof sequence === "number" && sequence > 0) {
                return {
                  ledgerSequence: sequence,
                  ledgerCloseTimeIso: null, // RPC does not provide ledger close time
                  observedAtMs: Date.now(),
                  source: "rpc"
                };
              }
            }
          }
        }
      } catch {
        // Silently return null on probe failure
      }
      return null;
    };

    // Check Horizon health
    try {
      const horizonClient = new StellarSdk.Horizon.Server(horizonUrl, { allowHttp: false });
      const ledger = await horizonClient.ledgers().order("desc").limit(1).call();

      if (ledger && ledger.records && ledger.records.length > 0 && ledger.records[0]) {
        horizonHealthy = true;
        const firstLedger = ledger.records[0] as unknown as Record<string, unknown>;
        latestLedger = (firstLedger.sequence ?? 0) as number;
        job.log(`Horizon healthy - latest ledger: ${latestLedger}`);
      }
    } catch (err) {
      const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      job.log(`Horizon check failed: ${errorMsg}`);
      horizonHealthy = false;
    }

    // Check RPC health (basic connectivity check with validation)
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getLatestLedger",
          params: []
        })
      });

      if (response.ok) {
        // Validate response before marking as healthy
        const payload = (await response.json()) as unknown;
        try {
          // Basic validation that we got a valid RPC response
          if (typeof payload === "object" && payload !== null && "result" in payload) {
            rpcHealthy = true;
            job.log(`RPC healthy`);
          }
        } catch {
          job.log(`RPC response validation failed`);
          rpcHealthy = false;
        }
      }
    } catch (err) {
      const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      job.log(`RPC check failed: ${errorMsg}`);
      rpcHealthy = false;
    }

    // Measure clock skew (issue #221)
    const skewConfig = {
      thresholdMs: 60000, // 60 seconds default threshold
      gateOperationsOnThreshold: false // Metrics only, no gating
    };
    const skewMonitor: ClockSkewMonitor = createClockSkewMonitor(
      skewConfig,
      horizonProbe,
      rpcProbe
    );

    const skewMeasurement = await skewMonitor.measure();
    const skewAlert = await skewMonitor.updateAlertState(skewMeasurement);

    if (skewMeasurement.skewMs !== null) {
      job.log(
        `Clock skew measured: ${skewMeasurement.skewMs}ms (absolute: ${skewMeasurement.absoluteSkewMs}ms, status: ${skewMeasurement.status})`
      );
    } else {
      job.log(
        `Clock skew measurement unavailable: ${skewMeasurement.reason ?? "unknown reason"}`
      );
    }

    if (skewAlert.alertActive) {
      job.log(`Clock skew alert ACTIVE: ${skewAlert.message}`);
    }

    // Determine overall status
    const status = rpcHealthy && horizonHealthy ? "healthy" : "degraded";

    const updateDataInput: Record<string, unknown> = {
      status,
      rpcHealthy,
      horizonHealthy,
      checkedAt: new Date(),
      metadata: {
        checkedAt: new Date().toISOString(),
        rpcUrl,
        horizonUrl,
        clockSkew: {
          skewMs: skewMeasurement.skewMs,
          status: skewMeasurement.status,
          source: skewMeasurement.source,
          ledgerSequence: skewMeasurement.ledgerSequence
        }
      }
    };

    if (latestLedger !== null) {
      updateDataInput.latestLedger = latestLedger;
    }

    await db.networkStatus.upsert({
      where: { network },
      create: {
        network,
        status,
        latestLedger,
        rpcHealthy,
        horizonHealthy,
        checkedAt: new Date(),
        metadata: {
          checkedAt: new Date().toISOString(),
          rpcUrl,
          horizonUrl,
          clockSkew: {
            skewMs: skewMeasurement.skewMs,
            status: skewMeasurement.status,
            source: skewMeasurement.source,
            ledgerSequence: skewMeasurement.ledgerSequence
          }
        }
      },
      update: updateDataInput as Parameters<typeof db.networkStatus.upsert>[0]["update"]
    });

    job.log(`Network status recorded: ${network} = ${status}`);
  } catch (err) {
    const errorMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
    job.log(`Network health check failed: ${errorMsg}`);
    throw err;
  }
}
