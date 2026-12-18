/**
 * Planning and synthetic-rehearsal helpers for payment & audit history
 * partitioning (Issue #230).
 *
 * Planning-only module: does not execute DDL or roll out live partitions.
 * Any live partition rollout requires a separate approved implementation issue.
 */

export const PARTITION_TARGET_TABLES = [
  "PaymentAttempt",
  "PaymentStateTransitionAudit",
  "Receipt",
  "AuditLog"
] as const;

export type PartitionTargetTable = (typeof PARTITION_TARGET_TABLES)[number];

export type PartitionTablePlan = {
  table: PartitionTargetTable;
  partitionKey: "createdAt";
  strategy: "RANGE";
  granularity: "monthly";
  migrationPhase: 1 | 2 | 3;
  inboundForeignKeys: readonly string[];
  globalUniquenessMitigation: string;
  avgRowAndIndexBytes: number;
  rowsPerPaymentMultiplier: number;
  hotWindowDays: number;
};

export type QueryPartitionMapping = {
  name: string;
  table: PartitionTargetTable;
  prunesNatively: boolean;
  pruningRequirement: string;
};

export type PartitionWindow = {
  partitionName: string;
  fromIso: string;
  toIso: string;
};

export type SyntheticFootprintEstimate = {
  table: PartitionTargetTable;
  dailyPayments: number;
  monthlyRows: number;
  monthlyBytes: number;
  yearlyBytes: number;
};

export const PAYMENT_AUDIT_PARTITION_PLANS: readonly PartitionTablePlan[] = [
  {
    table: "PaymentStateTransitionAudit",
    partitionKey: "createdAt",
    strategy: "RANGE",
    granularity: "monthly",
    migrationPhase: 1,
    inboundForeignKeys: [],
    globalUniquenessMitigation:
      "Composite unique (sessionId, priorStatus, nextStatus, timestamp, createdAt).",
    avgRowAndIndexBytes: 1100,
    rowsPerPaymentMultiplier: 3,
    hotWindowDays: 30
  },
  {
    table: "AuditLog",
    partitionKey: "createdAt",
    strategy: "RANGE",
    granularity: "monthly",
    migrationPhase: 1,
    inboundForeignKeys: [],
    globalUniquenessMitigation:
      "Global BIGSERIAL sequenceNumber plus PartitionBoundaryCheckpoint table for cross-partition hash-chain continuity.",
    avgRowAndIndexBytes: 1800,
    rowsPerPaymentMultiplier: 4,
    hotWindowDays: 90
  },
  {
    table: "Receipt",
    partitionKey: "createdAt",
    strategy: "RANGE",
    granularity: "monthly",
    migrationPhase: 2,
    inboundForeignKeys: [],
    globalUniquenessMitigation:
      "Unpartitioned ReceiptLookupRegistry(receiptId, paymentAttemptId, evidenceHash, receiptCreatedAt) updated in the same transaction.",
    avgRowAndIndexBytes: 1500,
    rowsPerPaymentMultiplier: 1,
    hotWindowDays: 30
  },
  {
    table: "PaymentAttempt",
    partitionKey: "createdAt",
    strategy: "RANGE",
    granularity: "monthly",
    migrationPhase: 3,
    inboundForeignKeys: [
      "Settlement.paymentAttemptId -> PaymentAttempt.id (ON DELETE RESTRICT)",
      "Receipt.paymentAttemptId -> PaymentAttempt.id (ON DELETE RESTRICT)"
    ],
    globalUniquenessMitigation:
      "Unpartitioned PaymentAttemptDedupRegistry(paymentHash, idempotencyKey, attemptId, attemptCreatedAt) plus composite FK (paymentAttemptId, paymentAttemptCreatedAt).",
    avgRowAndIndexBytes: 1400,
    rowsPerPaymentMultiplier: 1,
    hotWindowDays: 7
  }
] as const;

export const QUERY_PARTITION_MAPPINGS: readonly QueryPartitionMapping[] = [
  {
    name: "stalePaymentCleanup",
    table: "PaymentAttempt",
    prunesNatively: true,
    pruningRequirement:
      "Predicate on createdAt < now() - 7 days bounded with lower-bound cutoff and composite index (status, createdAt)."
  },
  {
    name: "paymentReplayAndIdempotencyLookup",
    table: "PaymentAttempt",
    prunesNatively: false,
    pruningRequirement:
      "Resolve attemptCreatedAt via PaymentAttemptDedupRegistry before fetching from PaymentAttempt."
  },
  {
    name: "receiptVerificationLookup",
    table: "Receipt",
    prunesNatively: false,
    pruningRequirement:
      "Resolve receiptCreatedAt via ReceiptLookupRegistry or caller PaymentAttempt.createdAt."
  },
  {
    name: "paymentSessionTransitionHistory",
    table: "PaymentStateTransitionAudit",
    prunesNatively: true,
    pruningRequirement:
      "Include createdAt >= session.createdAt from loaded PaymentSession to prune older partitions."
  },
  {
    name: "auditLogChainVerification",
    table: "AuditLog",
    prunesNatively: true,
    pruningRequirement:
      "Verify active date windows using (createdAt, sequenceNumber) anchored at PartitionBoundaryCheckpoint."
  },
  {
    name: "incidentCorrelationTriage",
    table: "AuditLog",
    prunesNatively: false,
    pruningRequirement:
      "Bound correlationId triage queries with createdAt >= windowStart AND createdAt < windowEnd."
  }
] as const;

/**
 * Generate monthly half-open `[fromIso, toIso)` UTC partition windows for a
 * given table name, starting at `(startYear, startMonth)` (1-based month).
 */
export function generateMonthlyPartitionWindows(
  table: PartitionTargetTable,
  startYear: number,
  startMonth: number,
  monthCount: number
): PartitionWindow[] {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
    throw new Error(`startMonth must be an integer between 1 and 12. Got: ${startMonth}`);
  }
  if (!Number.isInteger(monthCount) || monthCount < 1 || monthCount > 120) {
    throw new Error(`monthCount must be an integer between 1 and 120. Got: ${monthCount}`);
  }

  const windows: PartitionWindow[] = [];
  for (let offset = 0; offset < monthCount; offset += 1) {
    const start = new Date(Date.UTC(startYear, startMonth - 1 + offset, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(startYear, startMonth + offset, 1, 0, 0, 0, 0));
    const year = start.getUTCFullYear();
    const month = String(start.getUTCMonth() + 1).padStart(2, "0");
    windows.push({
      partitionName: `${table}_p${year}_${month}`,
      fromIso: start.toISOString(),
      toIso: end.toISOString()
    });
  }
  return windows;
}

/**
 * Compute synthetic monthly and annual storage estimates for a target table
 * given a synthetic daily payment volume.
 */
export function estimatePartitionFootprint(
  plan: PartitionTablePlan,
  dailyPayments: number
): SyntheticFootprintEstimate {
  if (!Number.isFinite(dailyPayments) || dailyPayments <= 0) {
    throw new Error(`dailyPayments must be a positive number. Got: ${dailyPayments}`);
  }
  const monthlyRows = Math.round(dailyPayments * 30 * plan.rowsPerPaymentMultiplier);
  const monthlyBytes = monthlyRows * plan.avgRowAndIndexBytes;
  return {
    table: plan.table,
    dailyPayments,
    monthlyRows,
    monthlyBytes,
    yearlyBytes: monthlyBytes * 12
  };
}

/**
 * Fail-closed guard ensuring no live partition rollout proceeds without a
 * separate approved implementation issue and completed synthetic rehearsal.
 */
export function assertPartitionRolloutApproved(gate: {
  approvedImplementationIssue?: string;
  rehearsalCompleted: boolean;
}): void {
  const issueRef = gate.approvedImplementationIssue?.trim();
  if (issueRef === undefined || !/^#\d+$/.test(issueRef)) {
    throw new Error(
      "Partition rollout blocked: a separate approved implementation issue reference (e.g. #299) is required."
    );
  }
  if (!gate.rehearsalCompleted) {
    throw new Error(
      "Partition rollout blocked: synthetic rehearsal must complete before any live rollout."
    );
  }
}
