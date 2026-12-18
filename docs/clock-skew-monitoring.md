# Worker Clock Skew Monitoring

**Issue**: #221 - Monitor worker clock skew against ledger time  
**Status**: Implementation complete  
**Scope**: Worker wall-clock drift detection against Stellar ledger time

## Overview

This document describes the clock skew monitoring system for lumenbazaar workers. The system measures and reports bounded time differences between the worker's wall-clock and Stellar's ledger close time, enabling visibility into clock drift without modifying core payment settlement logic.

### Key Features

- **Positive and Negative Skew**: Consistently measures both directions of clock drift
- **Transient Failure Handling**: Reports measurement failures as "unknown" status (not zero skew)
- **Threshold-Based Alerting**: One-shot alert state transitions with hysteresis to prevent spam
- **Metrics-Only by Default**: Publishes metrics without gating operations
- **Optional Operation Gating**: Fail-closed gates for safety-critical operations when configured
- **Injected Clocks**: Full test support via injectable clock sources

## Architecture

### Components

```
lumenbazaar-backend/
├── packages/
│   ├── stellar-payments/
│   │   └── src/
│   │       ├── clockSkewMonitor.ts          # Core monitoring logic
│   │       ├── clockSkewMonitor.test.ts    # Comprehensive unit tests
│   │       └── index.ts                     # Export ClockSkewMonitor types
│   └── testkit/
│       └── src/clock.ts                     # Clock interface & FakeClock
├── apps/
│   ├── api/
│   │   └── src/services/
│   │       └── metrics.ts                   # Prometheus metrics for clock skew
│   └── worker/
│       └── src/workers/
│           ├── networkHealth.ts             # Probe implementation
│           └── networkHealth.test.ts       # Integration tests
└── config/
    └── alerts.yml                           # Alert rules for clock skew
```

### Data Flow

```
Stellar Network (Horizon/RPC)
         ↓
    [Probe Functions]
         ↓
   ClockSkewObservation
   (ledger sequence, close time, source)
         ↓
  [ClockSkewMonitor.measure()]
         ↓
   ClockSkewMeasurement
   (skewMs, status, threshold check)
         ↓
  [ClockSkewMonitor.updateAlertState()]
         ↓
   ClockSkewAlertState
   (alert active, hysteresis, message)
         ↓
  [MetricsService & AlertManager]
         ↓
   Dashboard, Alerts, Operation Gates
```

## Usage

### In Network Health Worker

```typescript
import { createClockSkewMonitor } from "@lumenbazaar/stellar-payments";

// Create monitor with probe functions
const monitor = createClockSkewMonitor(
  {
    thresholdMs: 60000,              // 60 second threshold
    gateOperationsOnThreshold: false, // Metrics only
    alertHysteresisMs: 60000         // 60 second hysteresis
  },
  horizonProbe,  // Probe for Horizon observations
  rpcProbe,      // Fallback RPC probe
  clock          // Injected clock (testing only)
);

// Measure clock skew
const measurement = await monitor.measure();

if (measurement.skewMs !== null) {
  console.log(`Clock skew: ${measurement.skewMs}ms (status: ${measurement.status})`);
} else {
  console.log(`Clock skew measurement failed: ${measurement.reason}`);
}

// Update alert state
const alert = await monitor.updateAlertState(measurement);
if (alert.alertActive) {
  logger.warn(`Clock skew alert: ${alert.message}`);
}

// Gate operations (if enabled)
if (!monitor.shouldProceed(measurement)) {
  throw new Error("Operation gated due to clock skew threshold exceeded");
}

// Publish metrics
metrics.recordClockSkew(network, measurement.skewMs, measurement.status);
if (measurement.absoluteSkewMs !== null) {
  metrics.observeClockSkewAbsolute(network, measurement.absoluteSkewMs);
}
metrics.setClockSkewAlert(network, alert.alertActive);
```

### Configuration

The `ClockSkewConfig` type controls monitor behavior:

```typescript
type ClockSkewConfig = {
  /**
   * Maximum allowed skew in milliseconds before alerting (default: 60000).
   * Recommended range: 10000–300000 (10s–5m).
   */
  thresholdMs: number;

  /**
   * Gate safety-critical operations on threshold crossing (default: false).
   * When false: metrics/alerts only.
   * When true: operations fail closed if skew > threshold.
   */
  gateOperationsOnThreshold: boolean;

  /**
   * Minimum time between alert state transitions in milliseconds (default: 60000).
   * Prevents alert spam when skew oscillates around threshold.
   */
  alertHysteresisMs: number;
};
```

## Measurements

### ClockSkewMeasurement

```typescript
type ClockSkewMeasurement = {
  skewMs: number | null;              // Positive = worker ahead, negative = behind
  isWithinThreshold: boolean;         // true if |skewMs| ≤ threshold
  status: "unknown" | "positive" | "negative" | "nominal"; // Bounded status
  reason?: string;                    // Stable failure reason (not raw errors)
  absoluteSkewMs: number | null;      // Always non-negative
  measuredAtMs: number;               // Wall-clock when measured
  ledgerSequence: number | null;      // Latest ledger sequence
  source: "horizon" | "rpc" | "unknown"; // Where observation came from
};
```

### Status Codes

| Status | Meaning | Skew Range |
|--------|---------|-----------|
| `unknown` | Measurement unavailable (source failure or no probes) | N/A |
| `nominal` | Within acceptable bounds | < 1 second |
| `positive` | Worker ahead of ledger | ≥ 1 second, positive |
| `negative` | Worker behind ledger | ≤ -1 second |

### Failure Reasons (when status = "unknown")

| Reason | Meaning |
|--------|---------|
| `no_probes_configured` | No horizon or RPC probe provided |
| `horizon_probe_failed` | Horizon probe threw exception or returned null |
| `rpc_probe_failed` | RPC probe threw exception or returned null |
| `rpc_lacks_timestamp` | RPC returned ledger sequence but no close time |

## Metrics

### Prometheus Metrics

All metrics published to `/metrics` endpoint:

#### `lumenbazaar_worker_clock_skew_status` (Gauge)

```
# TYPE lumenbazaar_worker_clock_skew_status gauge
lumenbazaar_worker_clock_skew_status{network="stellar:testnet", status="positive"} 1
lumenbazaar_worker_clock_skew_status{network="stellar:testnet", status="unknown"} 0
lumenbazaar_worker_clock_skew_status{network="stellar:pubnet", status="nominal"} 1
```

Bounded labels:
- `network`: "stellar:testnet" or "stellar:pubnet" (others mapped to "unknown")
- `status`: "unknown", "positive", "negative", "nominal"

Value: 1 if current status, 0 otherwise (only one status is 1 at a time).

#### `lumenbazaar_worker_clock_skew_absolute_ms` (Histogram)

```
# TYPE lumenbazaar_worker_clock_skew_absolute_ms_bucket
lumenbazaar_worker_clock_skew_absolute_ms_bucket{network="stellar:testnet", le="100"} 10
lumenbazaar_worker_clock_skew_absolute_ms_bucket{network="stellar:testnet", le="1000"} 15
lumenbazaar_worker_clock_skew_absolute_ms_bucket{network="stellar:testnet", le="+Inf"} 20
```

Buckets: [100, 500, 1000, 5000, 10000, 30000, 60000, 300000] milliseconds  
Omitted when skew is null/unknown.

#### `lumenbazaar_worker_clock_skew_alert_active` (Gauge)

```
# TYPE lumenbazaar_worker_clock_skew_alert_active gauge
lumenbazaar_worker_clock_skew_alert_active{network="stellar:testnet"} 1
lumenbazaar_worker_clock_skew_alert_active{network="stellar:pubnet"} 0
```

Value: 1 if alert condition active, 0 otherwise.

## Alerts

Two alert rules are configured in `config/alerts.yml`:

### LumenBazaarWorkerClockSkewExceeded

```yaml
alert: LumenBazaarWorkerClockSkewExceeded
expr: lumenbazaar_worker_clock_skew_alert_active == 1
for: 2m  # Alert fires if condition persists 2 minutes
labels:
  severity: warning
annotations:
  summary: Worker clock skew exceeds threshold on {{ $labels.network }}
  description: Worker wall-clock has drifted beyond the operational threshold against Stellar ledger time. Issue #221.
  runbook: docs/operations/payment-incidents.md#clock-skew
```

### LumenBazaarWorkerClockSkewMeasurementFailed

```yaml
alert: LumenBazaarWorkerClockSkewMeasurementFailed
expr: lumenbazaar_worker_clock_skew_status{status="unknown"} == 1
for: 10m  # Alert if unknown for 10 minutes
labels:
  severity: warning
annotations:
  summary: Unable to measure worker clock skew on {{ $labels.network }}
  description: Worker clock skew measurement is unavailable; cannot correlate worker time with ledger time.
  runbook: docs/operations/payment-incidents.md#clock-skew-measurement-failed
```

## Implementation Details

### Positive vs Negative Skew

Skew is measured as:

```
skewMs = workerObservedAtMs - ledgerCloseTimeMs
```

- **Positive skew**: Worker wall-clock is ahead of ledger close time
- **Negative skew**: Worker wall-clock is behind ledger close time

Example:
- Worker observes time: 2023-11-15T06:26:40Z
- Ledger closed at: 2023-11-15T06:26:35Z
- Skew: +5000ms (worker 5 seconds ahead)

### Transient Failures as "unknown"

When a probe fails or returns null:

1. **Monitor does NOT report zero skew** (which would be misleading)
2. Instead, `skewMs = null` and `status = "unknown"`
3. This permits alert systems to distinguish:
   - Healthy operations with known skew
   - Degraded operations with unknown skew (measurement failed)
   - Unsafe operations with excessive skew (threshold exceeded)

Example failure scenarios:
- Horizon endpoint returns 503 Service Unavailable
- RPC connection times out
- Both probes fail; monitor returns `status: "unknown"`

### Alert State Hysteresis

Alert transitions are governed by hysteresis to prevent spam:

1. **Alert Inactive**: Waiting for threshold to be exceeded
   - Transitions to Active only if:
     - `|skewMs| > thresholdMs` AND
     - `now - lastTransitionAtMs > alertHysteresisMs`

2. **Alert Active**: Waiting for threshold to be recovered
   - Transitions to Inactive only if:
     - `|skewMs| ≤ thresholdMs` AND
     - `now - lastTransitionAtMs > alertHysteresisMs`

Default hysteresis: 60 seconds  
Default threshold: 60 seconds

Prevents rapid oscillation around the threshold from generating multiple alert transitions.

### Status Code Boundaries

| Condition | Status |
|-----------|--------|
| `skewMs === null` | "unknown" |
| `\|skewMs\| < 1000` | "nominal" |
| `skewMs ≥ 1000` | "positive" |
| `skewMs ≤ -1000` | "negative" |

The 1-second boundary (1000ms) is configurable in the monitor (see `SKEW_STATUS_THRESHOLD_MS` constant).

### Probe Function Contracts

Probes must implement `ClockSkewProbe`:

```typescript
type ClockSkewProbe = () => Promise<ClockSkewObservation | null>;

type ClockSkewObservation = {
  ledgerSequence: number;           // Latest ledger sequence (required)
  ledgerCloseTimeIso: string | null; // ISO 8601 close time (Horizon only)
  observedAtMs: number;             // Wall-clock when observation captured
  source: "horizon" | "rpc";        // Source identifier
};
```

**Contract**:
- Return `null` on any failure (connection error, invalid response, timeout)
- Never throw exceptions (exceptions are caught and treated as null)
- Capture `observedAtMs` as late as possible in the response processing
- For RPC: `ledgerCloseTimeIso` must be `null` (RPC provides only sequence)

## Testing

### Unit Tests

Comprehensive test matrix in `packages/stellar-payments/src/clockSkewMonitor.test.ts`:

```bash
pnpm test clockSkewMonitor --run
```

Coverage:
- Positive/negative skew measurement
- Transient source failures
- Threshold checking
- Alert state transitions with hysteresis
- Operation gating
- Source tracking
- Status code determination
- Injected clocks for deterministic testing

### Integration Tests

Network health worker integration in `apps/worker/src/workers/networkHealth.test.ts`:

```bash
pnpm test networkHealth --run
```

Coverage:
- Horizon and RPC probe integration
- Metadata included in network status
- Fallback behavior when Horizon unavailable
- Metrics recording

### Manual Testing

1. **Deploy to testnet**:
   ```bash
   git checkout -b feat/monitor-worker-clock-skew-against-ledger-time
   git add -A && git commit -m "Issue #221: Monitor worker clock skew against ledger time"
   # Create PR with link to issue
   ```

2. **Verify metrics on dashboard**:
   - Navigate to `/metrics` endpoint
   - Search for `lumenbazaar_worker_clock_skew_*`
   - Verify status gauge toggles between {unknown, nominal, positive, negative}
   - Verify absolute histogram records measurements

3. **Simulate clock drift** (testing only):
   - Inject a `FakeClock` with known offset
   - Verify status codes match expectations
   - Verify hysteresis prevents alert spam

4. **Verify alerts**:
   - Check AlertManager rules have loaded
   - Monitor `LumenBazaarWorkerClockSkewExceeded` alert
   - Monitor `LumenBazaarWorkerClockSkewMeasurementFailed` alert

## Security Considerations

### Avoid Leaking Internal State

✅ **Good**: Report bounded status codes only ("positive", "negative", "nominal", "unknown")  
❌ **Bad**: Include raw wall-clock times, timezones, or hostname/IP in alerts

✅ **Good**: Report absolute skew magnitude in metrics  
❌ **Bad**: Report signed skew values or ledger close times in metric labels

### Fail-Closed on Measurement Failures

✅ **Good**: Report `status: "unknown"` when probes fail  
✅ **Good**: Allow operations to proceed when skew unknown (assume safe)  
❌ **Bad**: Report zero skew when measurement fails (misleading)

### Safe Operation Gating

✅ **Good**: Gate only when `gateOperationsOnThreshold: true` AND `|skewMs| > threshold`  
✅ **Good**: Allow operations when skew unknown (default safe)  
❌ **Bad**: Gate operations during transient measurement failures

## Validation

### Build & Type Checking

```bash
pnpm check
```

Validates:
- TypeScript compilation
- All imports resolve
- No unused variables
- Metrics types match MetricsService interface

### Test Coverage

```bash
pnpm test --run
```

Validates:
- Unit tests pass (clockSkewMonitor.test.ts)
- Integration tests pass (networkHealth.test.ts)
- No type errors
- No runtime failures

### Metrics Schema

All metrics comply with Prometheus best practices:
- Metric names follow `lumenbazaar_worker_clock_skew_*` pattern
- Labels are bounded (never include free text from logs)
- Gauges, histograms, and counters used appropriately
- No unbounded cardinality

## Operational Runbooks

### Clock Skew Exceeds Threshold

**Alert**: `LumenBazaarWorkerClockSkewExceeded`

**Diagnosis**:
1. Check `/metrics` for `lumenbazaar_worker_clock_skew_status{status="positive"}` or `{status="negative"}`
2. Check absolute skew in histogram: `lumenbazaar_worker_clock_skew_absolute_ms`
3. If positive: Worker wall-clock is fast; check NTP/system time
4. If negative: Worker wall-clock is slow; check NTP/system time

**Remediation**:
1. SSH into affected worker node
2. Check system time: `date`
3. Check NTP status: `timedatectl`
4. If NTP is off: `sudo timedatectl set-ntp true`
5. Wait 5–10 minutes for clock to sync
6. Alert should automatically clear

### Clock Skew Measurement Failed

**Alert**: `LumenBazaarWorkerClockSkewMeasurementFailed`

**Diagnosis**:
1. Worker cannot reach Horizon or RPC endpoints
2. Check network connectivity: `curl https://horizon-testnet.stellar.org/`
3. Check RPC connectivity: `curl https://soroban-testnet.stellar.org/`

**Remediation**:
1. Check firewall rules allow outbound HTTPS to Stellar endpoints
2. Check DNS resolution: `nslookup horizon-testnet.stellar.org`
3. Wait for network to recover; probe will retry
4. Alert clears once measurement succeeds

## References

- **Issue**: #221 Monitor worker clock skew against ledger time
- **Clock Skew Tests**: packages/stellar-payments/src/clock-skew-verification.integration.test.ts
- **Network Health**: apps/worker/src/workers/networkHealth.ts
- **Alerts Config**: config/alerts.yml
- **Metrics Service**: apps/api/src/services/metrics.ts
