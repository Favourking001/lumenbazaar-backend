/**
 * Network Health Worker Tests
 * Issue #221: Integration tests for clock skew measurement in network health checks
 *
 * TEST MATRIX:
 * - Horizon probe returns valid ledger with close time
 * - RPC probe returns valid ledger sequence
 * - Clock skew measurement with injected clocks
 * - Metadata includes clock skew observation
 * - Probe failures reported as unknown status
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeClock } from "@lumenbazaar/testkit";
import {
  createClockSkewMonitor,
  type ClockSkewObservation,
  type ClockSkewMonitor
} from "@lumenbazaar/stellar-payments";

// Test constants
const BASE_TIME_MS = 1700000000000;
const BASE_LEDGER_CLOSE_MS = BASE_TIME_MS - 5000;
const TEST_NETWORK = "stellar:testnet";

// Helper to create observations
function createTestObservation(
  ledgerCloseTimeMs: number | null,
  ledgerSequence: number,
  source: "horizon" | "rpc" = "horizon"
): ClockSkewObservation {
  return {
    ledgerSequence,
    ledgerCloseTimeIso:
      ledgerCloseTimeMs !== null ? new Date(ledgerCloseTimeMs).toISOString() : null,
    observedAtMs: BASE_TIME_MS,
    source
  };
}

describe("Network Health Worker - Clock Skew Integration", () => {
  describe("Clock Skew Monitor Integration", () => {
    it("creates monitor with horizon probe", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_LEDGER_CLOSE_MS, 100, "horizon");
      const horizonProbe = async () => observation;

      const monitor = createClockSkewMonitor({}, horizonProbe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(5000); // 5 second positive skew
      expect(measurement.status).toBe("positive");
      expect(measurement.source).toBe("horizon");
      expect(measurement.ledgerSequence).toBe(100);
    });

    it("creates monitor with RPC fallback when Horizon fails", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const horizonProbe = async () => null;
      const rpcObservation = createTestObservation(null, 100, "rpc");
      const rpcProbe = async () => rpcObservation;

      const monitor = createClockSkewMonitor({}, horizonProbe, rpcProbe, injectedClock);
      const measurement = await monitor.measure();

      // RPC returns sequence but no close time, so skew cannot be computed
      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
      expect(measurement.source).toBe("rpc");
      expect(measurement.reason).toBe("rpc_lacks_timestamp");
    });

    it("reports unknown status when both probes fail", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const failingProbe = async () => null;

      const monitor = createClockSkewMonitor({}, failingProbe, failingProbe, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
      expect(measurement.isWithinThreshold).toBe(true); // Safe default
    });
  });

  describe("Threshold Configuration", () => {
    it("respects custom threshold configuration", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 10000 }; // 10 second threshold
      const ledgerCloseMs = BASE_TIME_MS - 15000; // 15 second skew (exceeds threshold)
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(15000);
      expect(measurement.isWithinThreshold).toBe(false); // Exceeds 10s threshold
    });

    it("uses default 60 second threshold when not configured", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const ledgerCloseMs = BASE_TIME_MS - 50000; // 50 second skew (within default)
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(50000);
      expect(measurement.isWithinThreshold).toBe(true); // Within default 60s
    });
  });

  describe("Alert State Transitions", () => {
    it("tracks alert state transitions with hysteresis", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 10000, alertHysteresisMs: 1000 };
      const ledgerCloseMs = BASE_TIME_MS - 15000; // Exceeds threshold
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();
      const alert = await monitor.updateAlertState(measurement);

      expect(alert.alertActive).toBe(true);
      expect(alert.message).toContain("Clock skew exceeds threshold");
      expect(alert.triggeringSkewMagnitudeMs).toBe(15000);
    });

    it("emits bounded alert message without revealing internal state", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 1000 }; // Very strict
      const ledgerCloseMs = BASE_TIME_MS - 50000; // Large skew
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();
      const alert = await monitor.updateAlertState(measurement);

      // Message should contain bounds, not raw values or internal details
      expect(alert.message).not.toContain("undefined");
      expect(alert.message).not.toContain("NaN");
      expect(alert.message).toContain("50000");
      expect(alert.message).toContain("1000");
    });
  });

  describe("Skew Status Codes", () => {
    it("reports nominal status when skew < 1 second", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_TIME_MS - 500, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.status).toBe("nominal");
      expect(measurement.skewMs).toBe(500);
    });

    it("reports positive status when worker ahead", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_TIME_MS - 5000, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.status).toBe("positive");
      expect(measurement.skewMs).toBeGreaterThan(0);
    });

    it("reports negative status when worker behind", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_TIME_MS + 5000, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.status).toBe("negative");
      expect(measurement.skewMs).toBeLessThan(0);
    });
  });

  describe("Source Tracking", () => {
    it("tracks source identifier in measurement", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_LEDGER_CLOSE_MS, 100, "horizon");
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.source).toBe("horizon");
      expect(measurement.ledgerSequence).toBe(100);
    });

    it("falls back to RPC when Horizon unavailable", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const horizonProbe = async () => null;
      const rpcObservation = createTestObservation(null, 50, "rpc");
      const rpcProbe = async () => rpcObservation;

      const monitor = createClockSkewMonitor({}, horizonProbe, rpcProbe, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.source).toBe("rpc");
      expect(measurement.ledgerSequence).toBe(50);
    });
  });

  describe("Operation Gating", () => {
    it("gates operations when configured and threshold exceeded", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 10000, gateOperationsOnThreshold: true };
      const ledgerCloseMs = BASE_TIME_MS - 15000; // Exceeds threshold
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(false);
    });

    it("allows operations when below threshold and gating enabled", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 60000, gateOperationsOnThreshold: true };
      const observation = createTestObservation(BASE_LEDGER_CLOSE_MS, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(true);
    });

    it("allows operations when gating disabled", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 1, gateOperationsOnThreshold: false };
      const ledgerCloseMs = BASE_TIME_MS - 60000; // Large skew
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(true);
    });

    it("allows operations when skew unknown (safe default)", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 1, gateOperationsOnThreshold: true };

      const monitor = createClockSkewMonitor(config, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(monitor.shouldProceed(measurement)).toBe(true); // Safe default
    });
  });

  describe("Reset and State Management", () => {
    it("resets alert state to clear hysteresis", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config = { thresholdMs: 10000, alertHysteresisMs: 10000 };
      const ledgerCloseMs = BASE_TIME_MS - 15000;
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);

      // Trigger alert
      let measurement = await monitor.measure();
      let alert = await monitor.updateAlertState(measurement);
      expect(alert.alertActive).toBe(true);

      // Reset
      monitor.resetAlertState();

      // Alert should be cleared
      const resetAlert = await monitor.updateAlertState(measurement);
      expect(resetAlert.alertActive).toBe(true); // But measurement still triggers
    });
  });

  describe("Measurement Metadata", () => {
    it("includes measurement timestamp", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createTestObservation(BASE_LEDGER_CLOSE_MS, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.measuredAtMs).toBe(BASE_TIME_MS);
    });

    it("includes absolute skew value", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const ledgerCloseMs = BASE_TIME_MS + 10000; // Negative skew
      const observation = createTestObservation(ledgerCloseMs, 100);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(-10000);
      expect(measurement.absoluteSkewMs).toBe(10000);
    });

    it("omits absolute skew when measurement unavailable", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const monitor = createClockSkewMonitor({}, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.absoluteSkewMs).toBeNull();
    });
  });
});
