/**
 * Clock Skew Monitor
 * Issue #221: Monitor worker clock skew against ledger time
 *
 * Measures bounded skew between worker wall-clock and Stellar ledger close time.
 * Publishes health metrics without using skewed clocks for labels.
 * Gates operations whose safety depends on configured threshold.
 *
 * SCOPE:
 * - Measure positive and negative skew consistently
 * - Report transient source failures as unknown (not zero)
 * - Emit one bounded alert state per threshold crossing
 *
 * OUT OF SCOPE:
 * - Broaden to unrelated application, protocol, CI, or infrastructure changes
 * - Modify authentication, authorization, or access controls
 * - Change payment settlement logic or expiry validation
 */

import { type Clock } from "@lumenbazaar/testkit";

/**
 * Clock skew measurement result.
 * Represents the bounded time difference between local clock and ledger source.
 */
export type ClockSkewMeasurement = {
  /**
   * Skew in milliseconds.
   * - Positive: worker ahead of ledger
   * - Negative: worker behind ledger
   * - null: measurement unavailable (source failure or no observation)
   */
  readonly skewMs: number | null;

  /**
   * Whether this measurement is bounded within operational threshold.
   * - true: skew is within acceptable range
   * - false: skew exceeds threshold and may trigger gates
   */
  readonly isWithinThreshold: boolean;

  /**
   * Descriptive status code (never raw error messages, hostnames, or credentials).
   * - "unknown": Source failure or first measurement pending
   * - "positive": Skew positive (worker ahead)
   * - "negative": Skew negative (worker behind)
   * - "nominal": Skew within acceptable bounds (< 1 second)
   */
  readonly status: "unknown" | "positive" | "negative" | "nominal";

  /**
   * Stable failure reason when measurement unavailable.
   * Omitted when status is not "unknown".
   */
  readonly reason?: string;

  /**
   * Absolute value of skew in milliseconds (always non-negative).
   * Useful for alerting and dashboard display.
   */
  readonly absoluteSkewMs: number | null;

  /**
   * Wall-clock timestamp when this measurement was captured.
   * Always represents local time (may contain clock skew).
   */
  readonly measuredAtMs: number;

  /**
   * Ledger sequence (logical clock) from the source.
   * Null if measurement failed.
   */
  readonly ledgerSequence: number | null;

  /**
   * Source of the ledger observation.
   * - "horizon": Fetched from Stellar Horizon REST API
   * - "rpc": Fetched from Stellar Soroban RPC endpoint
   * - "unknown": Source unknown or unspecified
   */
  readonly source: "horizon" | "rpc" | "unknown";
};

/**
 * Clock skew observation from a time source.
 * Returned from probe functions before interpretation.
 */
export type ClockSkewObservation = {
  /**
   * Ledger close time in ISO 8601 format (from Horizon only).
   * Null if source is RPC (which provides only logical ledger sequence).
   */
  readonly ledgerCloseTimeIso: string | null;

  /**
   * Logical ledger sequence (from both Horizon and RPC).
   * Integer representing the latest ledger on the network.
   */
  readonly ledgerSequence: number;

  /**
   * Wall-clock time when observation was captured.
   * Represents local time at moment of RPC/Horizon response parsing.
   */
  readonly observedAtMs: number;

  /**
   * Source identifier for this observation.
   */
  readonly source: "horizon" | "rpc";
};

/**
 * Configuration for clock skew thresholds and gates.
 */
export type ClockSkewConfig = {
  /**
   * Maximum allowed skew in milliseconds before alerting.
   * Default: 60000 (60 seconds).
   * Recommended range: 10000–300000 (10s–5m) based on operational tolerance.
   */
  readonly thresholdMs: number;

  /**
   * Whether to gate safety-critical operations on skew crossing threshold.
   * - true: Operations fail closed when skew exceeds threshold
   * - false: Operations proceed; metrics/alerts only
   */
  readonly gateOperationsOnThreshold: boolean;

  /**
   * Minimum time between alert state transitions (milliseconds).
   * Prevents spam when skew oscillates around threshold.
   * Default: 60000 (60 seconds).
   */
  readonly alertHysteresisMs: number;
};

/**
 * Alert state for threshold crossing.
 * Emitted once when threshold is crossed; held until hysteresis clears.
 */
export type ClockSkewAlertState = {
  /**
   * Whether alert condition is currently active.
   */
  readonly alertActive: boolean;

  /**
   * Time of last state transition (milliseconds since epoch).
   * Used for hysteresis: won't transition again until hysteresisMs elapses.
   */
  readonly lastTransitionAtMs: number;

  /**
   * Descriptive message for alert title/body.
   * Never includes raw values, hostnames, or credentials.
   */
  readonly message: string;

  /**
   * Magnitude of skew that triggered alert (absolute milliseconds).
   * Bounded: never negative or revealing internal clock state.
   */
  readonly triggeringSkewMagnitudeMs: number | null;
};

/**
 * Monitor for worker clock skew against Stellar ledger time.
 *
 * Responsibility:
 * - Collect observations from time sources (Horizon, RPC)
 * - Compute skew measurements with status codes
 * - Publish metrics without using skewed clocks for labels
 * - Track alert state with hysteresis to avoid spam
 * - Gate operations when configured
 *
 * USAGE:
 * ```ts
 * const monitor = createClockSkewMonitor(
 *   config,
 *   horizonProbe,
 *   rpcProbe,
 *   clock
 * );
 * const measurement = await monitor.measure();
 * if (measurement.skewMs !== null && measurement.isWithinThreshold === false) {
 *   // Alert or gate operation
 * }
 * ```
 */
export type ClockSkewMonitor = {
  /**
   * Measure clock skew against latest available ledger observation.
   * @returns Measurement with bounded status and threshold check.
   */
  measure(): Promise<ClockSkewMeasurement>;

  /**
   * Update alert state based on current measurement.
   * Returns alert state with hysteresis applied.
   * @param measurement - Current measurement (from measure())
   * @returns Alert state with one-shot transition logic
   */
  updateAlertState(measurement: ClockSkewMeasurement): Promise<ClockSkewAlertState>;

  /**
   * Check if operation should be gated based on current skew.
   * @param measurement - Current measurement
   * @returns true if operation should proceed; false if gated
   */
  shouldProceed(measurement: ClockSkewMeasurement): boolean;

  /**
   * Reset alert state (for testing or manual recovery).
   */
  resetAlertState(): void;
};

/**
 * Probe function for fetching clock observation from a time source.
 * Called by monitor to retrieve latest ledger time.
 *
 * @returns Observation with ledger sequence and timestamp, or null on failure.
 *         Returning null indicates transient source failure (should report unknown skew, not zero).
 */
export type ClockSkewProbe = () => Promise<ClockSkewObservation | null>;

const DEFAULT_THRESHOLD_MS = 60000; // 60 seconds
const DEFAULT_HYSTERESIS_MS = 60000; // 60 seconds
const SKEW_STATUS_THRESHOLD_MS = 1000; // 1 second between nominal/positive/negative

/**
 * Create a clock skew monitor for a Stellar network.
 *
 * @param config - Skew thresholds and gating behavior
 * @param horizonProbe - Probe function for Horizon observations
 * @param rpcProbe - Probe function for RPC observations
 * @param clock - Injected clock (for testing); defaults to real Date.now()
 * @returns Monitor instance
 */
export function createClockSkewMonitor(
  config: Partial<ClockSkewConfig> = {},
  horizonProbe?: ClockSkewProbe,
  rpcProbe?: ClockSkewProbe,
  clock?: Clock
): ClockSkewMonitor {
  const thresholdMs = config.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  const gateOperationsOnThreshold = config.gateOperationsOnThreshold ?? false;
  const alertHysteresisMs = config.alertHysteresisMs ?? DEFAULT_HYSTERESIS_MS;

  let lastAlertState: ClockSkewAlertState = {
    alertActive: false,
    lastTransitionAtMs: 0,
    message: "Clock skew nominal",
    triggeringSkewMagnitudeMs: null
  };

  const realClock = clock ?? { now: () => Date.now() };

  /**
   * Determine status code based on skew magnitude.
   */
  function statusForSkew(skewMs: number | null): "unknown" | "positive" | "negative" | "nominal" {
    if (skewMs === null) return "unknown";
    const absSkew = Math.abs(skewMs);
    if (absSkew < SKEW_STATUS_THRESHOLD_MS) return "nominal";
    return skewMs > 0 ? "positive" : "negative";
  }

  return {
    async measure(): Promise<ClockSkewMeasurement> {
      let observation: ClockSkewObservation | null = null;
      let usedSource: "horizon" | "rpc" | "unknown" = "unknown";
      let reason: string | undefined;

      // Try horizon first (has ledger close time), then fall back to RPC
      if (horizonProbe) {
        try {
          observation = await horizonProbe();
          if (observation) {
            usedSource = "horizon";
          }
        } catch (err) {
          reason = "horizon_probe_failed";
        }
      }

      if (!observation && rpcProbe) {
        try {
          observation = await rpcProbe();
          if (observation) {
            usedSource = "rpc";
          }
        } catch (err) {
          reason = "rpc_probe_failed";
        }
      }

      if (!observation) {
        return {
          skewMs: null,
          isWithinThreshold: true, // Unknown is considered "safe" (not gating)
          status: "unknown",
          reason: reason ?? "no_probes_configured",
          absoluteSkewMs: null,
          measuredAtMs: realClock.now(),
          ledgerSequence: null,
          source: usedSource
        };
      }

      // Compute skew: positive = worker ahead of ledger
      let skewMs: number | null = null;
      if (observation.ledgerCloseTimeIso) {
        try {
          const ledgerCloseTimeMs = new Date(observation.ledgerCloseTimeIso).getTime();
          if (!isNaN(ledgerCloseTimeMs)) {
            skewMs = observation.observedAtMs - ledgerCloseTimeMs;
          }
        } catch {
          // Invalid ledger time format
        }
      } else {
        // RPC returns only ledger sequence (logical clock), no timestamp.
        // Skew cannot be measured from RPC alone.
        reason = "rpc_lacks_timestamp";
      }

      return {
        skewMs,
        isWithinThreshold: skewMs === null || Math.abs(skewMs) <= thresholdMs,
        status: statusForSkew(skewMs),
        reason: skewMs === null ? reason : undefined,
        absoluteSkewMs: skewMs === null ? null : Math.abs(skewMs),
        measuredAtMs: observation.observedAtMs,
        ledgerSequence: observation.ledgerSequence,
        source: usedSource
      };
    },

    async updateAlertState(measurement: ClockSkewMeasurement): Promise<ClockSkewAlertState> {
      const nowMs = realClock.now();
      const shouldAlert = !measurement.isWithinThreshold && measurement.skewMs !== null;
      const hasElapsed = nowMs - lastAlertState.lastTransitionAtMs > alertHysteresisMs;

      if (shouldAlert && !lastAlertState.alertActive && hasElapsed) {
        // Transition from inactive to active
        lastAlertState = {
          alertActive: true,
          lastTransitionAtMs: nowMs,
          message: `Clock skew exceeds threshold: ${measurement.absoluteSkewMs}ms (threshold: ${thresholdMs}ms)`,
          triggeringSkewMagnitudeMs: measurement.absoluteSkewMs
        };
      } else if (!shouldAlert && lastAlertState.alertActive && hasElapsed) {
        // Transition from active to inactive
        lastAlertState = {
          alertActive: false,
          lastTransitionAtMs: nowMs,
          message: "Clock skew recovered within threshold",
          triggeringSkewMagnitudeMs: null
        };
      }
      // Else: no transition (hysteresis or no condition change)

      return lastAlertState;
    },

    shouldProceed(measurement: ClockSkewMeasurement): boolean {
      if (!gateOperationsOnThreshold) {
        return true; // Gating disabled; always proceed
      }

      // Unknown skew: proceed (assume safe)
      if (measurement.skewMs === null) {
        return true;
      }

      // Proceed only if within threshold
      return measurement.isWithinThreshold;
    },

    resetAlertState(): void {
      lastAlertState = {
        alertActive: false,
        lastTransitionAtMs: 0,
        message: "Clock skew nominal",
        triggeringSkewMagnitudeMs: null
      };
    }
  };
}
