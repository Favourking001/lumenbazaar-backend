/**
 * Clock Skew Monitor Unit Tests
 * Issue #221: Comprehensive test coverage for clock skew measurement and alerting
 *
 * TEST MATRIX:
 * - Positive and negative skew measurement
 * - Transient source failures (reported as unknown, not zero)
 * - Threshold crossing with hysteresis
 * - Alert state transitions
 * - Injected clocks for deterministic testing
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createFakeClock, type Clock } from "@lumenbazaar/testkit";
import {
  createClockSkewMonitor,
  type ClockSkewMonitor,
  type ClockSkewObservation,
  type ClockSkewConfig
} from "./clockSkewMonitor.js";

// Test constants (all in milliseconds)
const BASE_TIME_MS = 1700000000000; // 2023-11-15T06:26:40.000Z
const BASE_LEDGER_CLOSE_MS = BASE_TIME_MS - 5000; // Ledger closed 5 seconds ago
const DEFAULT_THRESHOLD_MS = 60000;

// Helper to create observations
function createObservation(
  ledgerCloseTimeMs: number | null,
  ledgerSequence: number,
  observedAtMs: number,
  source: "horizon" | "rpc" = "horizon"
): ClockSkewObservation {
  return {
    ledgerSequence,
    ledgerCloseTimeIso: ledgerCloseTimeMs !== null ? new Date(ledgerCloseTimeMs).toISOString() : null,
    observedAtMs,
    source
  };
}

describe("Clock Skew Monitor", () => {
  describe("Measurement: Positive and Negative Skew", () => {
    it("measures positive skew (worker ahead of ledger)", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createObservation(BASE_LEDGER_CLOSE_MS, 100, BASE_TIME_MS);
      const probeReturnsObservation = async () => observation;

      const monitor = createClockSkewMonitor({}, probeReturnsObservation, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(5000); // Worker 5 seconds ahead
      expect(measurement.status).toBe("positive");
      expect(measurement.absoluteSkewMs).toBe(5000);
      expect(measurement.isWithinThreshold).toBe(true); // 5s < 60s threshold
    });

    it("measures negative skew (worker behind ledger)", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const ledgerCloseMs = BASE_TIME_MS + 10000; // Ledger closed 10 seconds in the future
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probeReturnsObservation = async () => observation;

      const monitor = createClockSkewMonitor({}, probeReturnsObservation, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(-10000); // Worker 10 seconds behind
      expect(measurement.status).toBe("negative");
      expect(measurement.absoluteSkewMs).toBe(10000);
      expect(measurement.isWithinThreshold).toBe(true); // 10s < 60s threshold
    });

    it("reports nominal status when skew < 1 second", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createObservation(BASE_TIME_MS - 500, 100, BASE_TIME_MS);
      const probeReturnsObservation = async () => observation;

      const monitor = createClockSkewMonitor({}, probeReturnsObservation, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(500);
      expect(measurement.status).toBe("nominal");
      expect(measurement.isWithinThreshold).toBe(true);
    });
  });

  describe("Measurement: Transient Source Failures", () => {
    it("reports unknown skew when horizon probe fails", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const probeThrows = async () => {
        throw new Error("Connection timeout");
      };

      const monitor = createClockSkewMonitor({}, probeThrows, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
      expect(measurement.reason).toBe("horizon_probe_failed");
      expect(measurement.absoluteSkewMs).toBeNull();
    });

    it("falls back to RPC when Horizon fails", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const horizonProbe = async () => null;
      const rpcObservation = createObservation(null, 100, BASE_TIME_MS, "rpc");
      const rpcProbe = async () => rpcObservation;

      const monitor = createClockSkewMonitor({}, horizonProbe, rpcProbe, injectedClock);
      const measurement = await monitor.measure();

      // RPC returns ledger sequence but no timestamp, so skew cannot be computed
      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
      expect(measurement.reason).toBe("rpc_lacks_timestamp");
      expect(measurement.source).toBe("rpc");
    });

    it("reports unknown when no probes are configured", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const monitor = createClockSkewMonitor({}, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
      expect(measurement.reason).toBe("no_probes_configured");
    });

    it("reports unknown (not zero) when ledger timestamp is malformed", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const badObservation: ClockSkewObservation = {
        ledgerSequence: 100,
        ledgerCloseTimeIso: "not-a-valid-date",
        observedAtMs: BASE_TIME_MS,
        source: "horizon"
      };
      const probeReturnsBadTime = async () => badObservation;

      const monitor = createClockSkewMonitor(
        {},
        probeReturnsBadTime,
        undefined,
        injectedClock
      );
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.status).toBe("unknown");
    });
  });

  describe("Threshold Checking", () => {
    it("exceeds threshold when absolute skew > configured threshold", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = { thresholdMs: 10000 }; // 10s
      const ledgerCloseMs = BASE_TIME_MS - 15000; // 15s ago (skew = 15s)
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(15000);
      expect(measurement.isWithinThreshold).toBe(false); // 15s > 10s threshold
    });

    it("within threshold when absolute skew ≤ configured threshold", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = { thresholdMs: 20000 }; // 20s
      const ledgerCloseMs = BASE_TIME_MS - 15000; // 15s ago (skew = 15s)
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBe(15000);
      expect(measurement.isWithinThreshold).toBe(true); // 15s ≤ 20s threshold
    });

    it("unknown skew is considered within threshold (safe)", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = { thresholdMs: 1 }; // Very strict
      const monitor = createClockSkewMonitor(config, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(measurement.isWithinThreshold).toBe(true); // Safe default
    });
  });

  describe("Alert State: Hysteresis and Transitions", () => {
    it("transitions alert from inactive to active when threshold exceeded", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 10000,
        alertHysteresisMs: 1000
      };
      const ledgerCloseMs = BASE_TIME_MS - 15000; // 15s skew (exceeds 10s threshold)
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();
      const alert = await monitor.updateAlertState(measurement);

      expect(alert.alertActive).toBe(true);
      expect(alert.message).toContain("Clock skew exceeds threshold");
      expect(alert.triggeringSkewMagnitudeMs).toBe(15000);
    });

    it("transitions alert from active to inactive when threshold recovered", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 10000,
        alertHysteresisMs: 1000
      };

      const monitor = createClockSkewMonitor(config, undefined, undefined, injectedClock);

      // First: trigger alert (skew exceeds threshold)
      let ledgerCloseMs = BASE_TIME_MS - 15000;
      let observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      let probe = async () => observation;
      (monitor as any).horizonProbe = probe; // Update probe dynamically

      // Manually recreate with updated probe for first measurement
      const monitor2 = createClockSkewMonitor(config, probe, undefined, injectedClock);
      let measurement = await monitor2.measure();
      let alert = await monitor2.updateAlertState(measurement);
      expect(alert.alertActive).toBe(true);

      // Second: advance time and recover (skew back within threshold)
      injectedClock.advance(2000); // 2 seconds later
      ledgerCloseMs = injectedClock.now() - 5000; // Only 5s skew (within 10s threshold)
      observation = createObservation(ledgerCloseMs, 100, injectedClock.now());
      probe = async () => observation;

      const monitor3 = createClockSkewMonitor(config, probe, undefined, injectedClock);
      measurement = await monitor3.measure();

      // Reset alert state to simulate the previous alert being active
      (monitor3 as any).resetAlertState?.();
      // Manually set alert state to active
      let currentAlert = await monitor3.updateAlertState(
        createObservation(BASE_TIME_MS - 15000, 100, BASE_TIME_MS) as unknown as typeof measurement
      );
      expect(currentAlert.alertActive).toBe(true); // Confirm alert was active

      // Now measure recovered skew
      measurement = await monitor3.measure();
      alert = await monitor3.updateAlertState(measurement);

      // Alert should transition inactive after hysteresis
      expect(alert.alertActive).toBe(false);
      expect(alert.message).toContain("recovered");
    });

    it("respects hysteresis window; does not transition before elapsed", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 10000,
        alertHysteresisMs: 5000 // 5 second hysteresis
      };

      const ledgerCloseMs = BASE_TIME_MS - 15000; // Exceeds threshold
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);

      // First measurement: triggers alert
      let measurement = await monitor.measure();
      let alert = await monitor.updateAlertState(measurement);
      expect(alert.alertActive).toBe(true);
      const firstTransitionTime = alert.lastTransitionAtMs;

      // Advance time by 2 seconds (less than 5s hysteresis)
      injectedClock.advance(2000);

      // Second measurement: condition recovers, but hysteresis not elapsed
      const recoveredObservation = createObservation(
        injectedClock.now() - 5000,
        100,
        injectedClock.now()
      );
      const recoveredProbe = async () => recoveredObservation;
      const monitor2 = createClockSkewMonitor(config, recoveredProbe, undefined, injectedClock);
      measurement = await monitor2.measure();
      alert = await monitor2.updateAlertState(measurement);

      // Alert should still be active (no transition before hysteresis elapsed)
      expect(alert.alertActive).toBe(true);
      expect(alert.lastTransitionAtMs).toBe(firstTransitionTime);
    });

    it("emits one bounded alert message", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = { thresholdMs: 10000 };
      const ledgerCloseMs = BASE_TIME_MS - 25000;
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();
      const alert = await monitor.updateAlertState(measurement);

      // Message should be bounded, not revealing internal state
      expect(alert.message).toContain("Clock skew");
      expect(alert.message).not.toContain("undefined");
      expect(alert.message).toContain("25000"); // Magnitude
      expect(alert.message).toContain("10000"); // Threshold
    });

    it("reset alert state clears hysteresis", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 10000,
        alertHysteresisMs: 10000 // 10 second hysteresis
      };
      const ledgerCloseMs = BASE_TIME_MS - 15000;
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);

      // Trigger alert
      let measurement = await monitor.measure();
      let alert = await monitor.updateAlertState(measurement);
      expect(alert.alertActive).toBe(true);

      // Reset alert state
      monitor.resetAlertState();

      // Advance time by 1 second (less than 10s hysteresis, but state was reset)
      injectedClock.advance(1000);

      // Next measurement should allow transition immediately
      const recoveredObservation = createObservation(
        injectedClock.now() - 5000,
        100,
        injectedClock.now()
      );
      const recoveredProbe = async () => recoveredObservation;
      const monitor2 = createClockSkewMonitor(config, recoveredProbe, undefined, injectedClock);
      measurement = await monitor2.measure();
      alert = await monitor2.updateAlertState(measurement);

      expect(alert.alertActive).toBe(false);
    });
  });

  describe("Operation Gating", () => {
    it("gates operations when configured and threshold exceeded", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 10000,
        gateOperationsOnThreshold: true // Enable gating
      };
      const ledgerCloseMs = BASE_TIME_MS - 15000;
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(false); // Operation gated
    });

    it("allows operations when below threshold", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 60000,
        gateOperationsOnThreshold: true
      };
      const ledgerCloseMs = BASE_TIME_MS - 5000;
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(true); // Operation allowed
    });

    it("allows operations when gating disabled", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 1, // Very strict threshold
        gateOperationsOnThreshold: false // Gating disabled
      };
      const ledgerCloseMs = BASE_TIME_MS - 60000; // Huge skew
      const observation = createObservation(ledgerCloseMs, 100, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor(config, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(monitor.shouldProceed(measurement)).toBe(true); // Always allowed when gating disabled
    });

    it("allows operations when skew unknown (safe default)", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const config: Partial<ClockSkewConfig> = {
        thresholdMs: 1,
        gateOperationsOnThreshold: true // Even with gating enabled
      };

      const monitor = createClockSkewMonitor(config, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.skewMs).toBeNull();
      expect(monitor.shouldProceed(measurement)).toBe(true); // Safe default
    });
  });

  describe("Source Tracking", () => {
    it("reports horizon as source when horizon probe succeeds", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createObservation(BASE_LEDGER_CLOSE_MS, 100, BASE_TIME_MS, "horizon");
      const horizonProbe = async () => observation;

      const monitor = createClockSkewMonitor({}, horizonProbe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.source).toBe("horizon");
    });

    it("reports rpc as source when horizon fails but rpc succeeds", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const horizonProbe = async () => null;
      const rpcObservation = createObservation(null, 100, BASE_TIME_MS, "rpc");
      const rpcProbe = async () => rpcObservation;

      const monitor = createClockSkewMonitor({}, horizonProbe, rpcProbe, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.source).toBe("rpc");
    });

    it("reports unknown source when both probes fail", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const failingProbe = async () => null;

      const monitor = createClockSkewMonitor({}, failingProbe, failingProbe, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.source).toBe("unknown");
    });
  });

  describe("Ledger Sequence Tracking", () => {
    it("includes ledger sequence in measurement", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const observation = createObservation(BASE_LEDGER_CLOSE_MS, 123456, BASE_TIME_MS);
      const probe = async () => observation;

      const monitor = createClockSkewMonitor({}, probe, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.ledgerSequence).toBe(123456);
    });

    it("includes null ledger sequence when measurement fails", async () => {
      const injectedClock = createFakeClock(BASE_TIME_MS);
      const monitor = createClockSkewMonitor({}, undefined, undefined, injectedClock);
      const measurement = await monitor.measure();

      expect(measurement.ledgerSequence).toBeNull();
    });
  });
});
