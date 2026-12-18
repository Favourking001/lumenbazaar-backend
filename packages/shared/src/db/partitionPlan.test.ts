import { describe, expect, it } from "vitest";

import {
  PARTITION_TARGET_TABLES,
  PAYMENT_AUDIT_PARTITION_PLANS,
  QUERY_PARTITION_MAPPINGS,
  assertPartitionRolloutApproved,
  estimatePartitionFootprint,
  generateMonthlyPartitionWindows
} from "./partitionPlan.js";

describe("payment & audit history partitioning plan", () => {
  it("covers payment attempts, transitions, receipts, and audit events in phased order", () => {
    const plannedTables = PAYMENT_AUDIT_PARTITION_PLANS.map((plan) => plan.table);
    for (const required of PARTITION_TARGET_TABLES) {
      expect(plannedTables).toContain(required);
    }

    // Phase 1 tables have zero inbound foreign keys
    const phase1 = PAYMENT_AUDIT_PARTITION_PLANS.filter((plan) => plan.migrationPhase === 1);
    expect(phase1.map((plan) => plan.table)).toEqual(["PaymentStateTransitionAudit", "AuditLog"]);
    for (const plan of phase1) {
      expect(plan.inboundForeignKeys).toHaveLength(0);
    }

    // PaymentAttempt has inbound FKs and is scheduled last (Phase 3)
    const attemptPlan = PAYMENT_AUDIT_PARTITION_PLANS.find(
      (plan) => plan.table === "PaymentAttempt"
    );
    expect(attemptPlan?.migrationPhase).toBe(3);
    expect(attemptPlan?.inboundForeignKeys.length).toBeGreaterThanOrEqual(2);
  });

  it("maps core queries and retention jobs to the target partitioned tables", () => {
    const mappedTables = new Set(QUERY_PARTITION_MAPPINGS.map((mapping) => mapping.table));
    for (const required of PARTITION_TARGET_TABLES) {
      expect(mappedTables.has(required)).toBe(true);
    }
    expect(QUERY_PARTITION_MAPPINGS.some((m) => m.name === "stalePaymentCleanup")).toBe(true);
    expect(QUERY_PARTITION_MAPPINGS.some((m) => m.name === "auditLogChainVerification")).toBe(true);
  });

  it("generates contiguous non-overlapping UTC monthly partition windows across year boundaries", () => {
    const windows = generateMonthlyPartitionWindows("AuditLog", 2026, 11, 3);
    expect(windows).toEqual([
      {
        partitionName: "AuditLog_p2026_11",
        fromIso: "2026-11-01T00:00:00.000Z",
        toIso: "2026-12-01T00:00:00.000Z"
      },
      {
        partitionName: "AuditLog_p2026_12",
        fromIso: "2026-12-01T00:00:00.000Z",
        toIso: "2027-01-01T00:00:00.000Z"
      },
      {
        partitionName: "AuditLog_p2027_01",
        fromIso: "2027-01-01T00:00:00.000Z",
        toIso: "2027-02-01T00:00:00.000Z"
      }
    ]);
  });

  it("estimates synthetic storage growth deterministically", () => {
    const auditPlan = PAYMENT_AUDIT_PARTITION_PLANS.find((plan) => plan.table === "AuditLog")!;
    const estimate = estimatePartitionFootprint(auditPlan, 10_000);
    expect(estimate.monthlyRows).toBe(1_200_000);
    expect(estimate.monthlyBytes).toBe(2_160_000_000);
    expect(estimate.yearlyBytes).toBe(25_920_000_000);
  });

  it("fails closed on live rollout without an approved implementation issue and rehearsal", () => {
    expect(() => assertPartitionRolloutApproved({ rehearsalCompleted: true })).toThrow(
      /implementation issue/i
    );
    expect(() =>
      assertPartitionRolloutApproved({
        approvedImplementationIssue: "#299",
        rehearsalCompleted: false
      })
    ).toThrow(/rehearsal/i);
    expect(() =>
      assertPartitionRolloutApproved({
        approvedImplementationIssue: "#299",
        rehearsalCompleted: true
      })
    ).not.toThrow();
  });
});
