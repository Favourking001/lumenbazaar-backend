import { describe, expect, it, beforeEach } from "vitest";
import { type PrismaClient } from "@prisma/client";
import { getPrismaClient } from "@lumenbazaar/shared";
import {
  validateLedgerSequenceMonotonicity,
  getLedgerSequenceConflictAction
} from "./settlementLedgerSequenceValidation.js";

/**
 * Integration tests for settlement ledger sequence validation
 * 
 * These tests verify that the validation logic correctly handles
 * the lifecycle of settlement observations across multiple reconciliation
 * attempts and multi-endpoint disagreements.
 */
describe("Settlement Ledger Sequence Validation - Integration", () => {
  let db: PrismaClient;

  beforeEach(() => {
    db = getPrismaClient();
  });

  describe("Forward sequence progression", () => {
    it("validates forward progression from pending to confirmed", async () => {
      // Scenario: Settlement starts pending (no ledger), then reconciliation
      // confirms it at ledger 100, then at ledger 150
      const incoming1 = { ledger: 100, transactionHash: "tx_1" };
      const validation1 = validateLedgerSequenceMonotonicity(incoming1, undefined, undefined);
      expect(validation1.status).toBe("valid");
      expect(validation1.reason).toBe("initial");

      // Simulate persisted settlement at ledger 100
      const persisted = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_1",
        status: "confirmed"
      };

      // Later observation: same ledger, same transaction
      const incoming2 = { ledger: 100, transactionHash: "tx_1" };
      const validation2 = validateLedgerSequenceMonotonicity(incoming2, persisted as any, undefined);
      expect(validation2.status).toBe("valid");

      // Later observation: advance to ledger 150
      const incoming3 = { ledger: 150, transactionHash: "tx_2" };
      const validation3 = validateLedgerSequenceMonotonicity(incoming3, persisted as any, undefined);
      expect(validation3.status).toBe("valid");
      expect(validation3.reason).toBe("forward");
    });

    it("validates progression across multiple reconciliation attempts", async () => {
      // Scenario: Reconciliation job runs multiple times, each time getting
      // the latest confirmed ledger from the network
      const attempts = [
        { ledger: 100, transactionHash: "tx_100" },
        { ledger: 150, transactionHash: "tx_150" },
        { ledger: 200, transactionHash: "tx_200" },
        { ledger: 250, transactionHash: "tx_250" }
      ];

      let persisted = undefined;

      for (const incoming of attempts) {
        const validation = validateLedgerSequenceMonotonicity(incoming, persisted as any, undefined);
        
        if (persisted === undefined) {
          expect(validation.status).toBe("valid");
          expect(validation.reason).toBe("initial");
        } else {
          expect(validation.status).toBe("valid");
          expect(validation.reason).toBe("forward");
        }

        // Update simulated persisted state
        persisted = {
          id: "set_1",
          ledger: incoming.ledger,
          transactionHash: incoming.transactionHash,
          status: "confirmed"
        };
      }
    });
  });

  describe("Regressive sequence detection", () => {
    it("rejects settlement that moves backward in ledger sequence", async () => {
      // Scenario: Settlement confirmed at ledger 150, but later observation
      // reports it at ledger 100 (endpoint returned stale data or network fork)
      const persisted = {
        id: "set_1",
        ledger: 150,
        transactionHash: "tx_150",
        status: "confirmed"
      };

      const incoming = { ledger: 100, transactionHash: "tx_100" };
      const validation = validateLedgerSequenceMonotonicity(incoming, persisted as any, undefined);

      expect(validation.status).toBe("conflict");
      expect(validation.reason).toBe("regressive");
      expect(validation.currentLedger).toBe(150);
      expect(validation.incomingLedger).toBe(100);

      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("reject_and_quarantine");
    });

    it("detects even single-ledger backward movement", async () => {
      const persisted = {
        id: "set_1",
        ledger: 101,
        transactionHash: "tx_101",
        status: "confirmed"
      };

      const incoming = { ledger: 100, transactionHash: "tx_100" };
      const validation = validateLedgerSequenceMonotonicity(incoming, persisted as any, undefined);

      expect(validation.status).toBe("conflict");
      expect(validation.reason).toBe("regressive");
    });
  });

  describe("Equal ledger conflicts (multi-endpoint disagreement)", () => {
    it("detects when two endpoints report same ledger with different transactions", async () => {
      // Scenario: Endpoint A reports tx_A at ledger 100, Endpoint B reports tx_B at ledger 100
      // This suggests network disagreement or one endpoint is lying
      const persistedFromEndpointA = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_from_endpoint_a",
        status: "confirmed"
      };

      const incomingFromEndpointB = {
        ledger: 100,
        transactionHash: "tx_from_endpoint_b"
      };

      const validation = validateLedgerSequenceMonotonicity(
        incomingFromEndpointB,
        persistedFromEndpointA as any,
        undefined
      );

      expect(validation.status).toBe("conflict");
      expect(validation.reason).toBe("equal_ledger_conflict");
      expect(validation.details.persistedTransactionHash).toBe("tx_from_endpoint_a");
      expect(validation.details.incomingTransactionHash).toBe("tx_from_endpoint_b");

      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("accept_and_audit");
    });

    it("allows idempotent reobservation at same ledger with same transaction", async () => {
      const persisted = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_123",
        status: "confirmed"
      };

      const incoming = {
        ledger: 100,
        transactionHash: "tx_123"
      };

      const validation = validateLedgerSequenceMonotonicity(incoming, persisted as any, undefined);

      expect(validation.status).toBe("valid");
      expect(validation.reason).toBe("initial");
    });

    it("detects multi-endpoint disagreement with varying transaction hashes", async () => {
      // Simulate receiving confirmations from three different endpoints
      const ledgerHistory = [
        { endpoint: "A", ledger: 100, transactionHash: "tx_from_a" },
        { endpoint: "B", ledger: 100, transactionHash: "tx_from_b" },
        { endpoint: "C", ledger: 100, transactionHash: "tx_from_c" }
      ];

      let persisted: any = undefined;
      const conflicts: string[] = [];

      for (const { endpoint, ledger, transactionHash } of ledgerHistory) {
        const validation = validateLedgerSequenceMonotonicity(
          { ledger, transactionHash },
          persisted,
          undefined
        );

        if (validation.status === "conflict" && validation.reason === "equal_ledger_conflict") {
          conflicts.push(`${endpoint}: ${transactionHash}`);
          // For audit purposes, we still record but flag for review
          const action = getLedgerSequenceConflictAction(validation);
          expect(action).toBe("accept_and_audit");
        } else if (validation.status === "valid") {
          // First observation sets baseline
        }

        // For multi-endpoint scenario, persisted stays at first endpoint's value
        // but conflicts are recorded
        if (persisted === undefined) {
          persisted = { ledger, transactionHash, id: "set_1", status: "confirmed" };
        }
      }

      // We should have detected conflicts for endpoints B and C
      expect(conflicts.length).toBe(2);
    });
  });

  describe("Finality contradictions", () => {
    it("rejects observation older than finalized receipt", async () => {
      // Scenario: Receipt was finalized at ledger 150, but new observation
      // comes in at ledger 100 from a stale or malicious endpoint
      const persisted = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_100",
        status: "confirmed"
      };

      const finalizedReceipt = {
        id: "receipt_1",
        ledger: 150,
        status: "finalized",
        transactionHash: "tx_150"
      };

      const incomingOlder = { ledger: 120, transactionHash: "tx_120" };
      const validation = validateLedgerSequenceMonotonicity(
        incomingOlder,
        persisted as any,
        finalizedReceipt as any
      );

      expect(validation.status).toBe("conflict");
      expect(validation.reason).toBe("finality_contradiction");
      expect(validation.incomingLedger).toBe(120);
      expect(validation.currentLedger).toBe(150);

      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("reject_and_quarantine");
    });

    it("allows observation at or ahead of finalized receipt", async () => {
      const persisted = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_100",
        status: "confirmed"
      };

      const finalizedReceipt = {
        id: "receipt_1",
        ledger: 150,
        status: "finalized",
        transactionHash: "tx_150"
      };

      // At same ledger as finalized receipt
      const incomingAtFinality = { ledger: 150, transactionHash: "tx_150" };
      const validation1 = validateLedgerSequenceMonotonicity(
        incomingAtFinality,
        persisted as any,
        finalizedReceipt as any
      );
      expect(validation1.status).toBe("valid");

      // Ahead of finalized receipt (shouldn't happen but should be valid)
      const incomingAhead = { ledger: 200, transactionHash: "tx_200" };
      const validation2 = validateLedgerSequenceMonotonicity(
        incomingAhead,
        persisted as any,
        finalizedReceipt as any
      );
      expect(validation2.status).toBe("valid");
    });

    it("ignores non-finalized receipts for finality check", async () => {
      const persisted = {
        id: "set_1",
        ledger: 100,
        transactionHash: "tx_100",
        status: "confirmed"
      };

      // Receipt is pending, not finalized
      const pendingReceipt = {
        id: "receipt_1",
        ledger: 150,
        status: "pending",
        transactionHash: "tx_150"
      };

      const incomingOlder = { ledger: 120, transactionHash: "tx_120" };
      const validation = validateLedgerSequenceMonotonicity(
        incomingOlder,
        persisted as any,
        pendingReceipt as any
      );

      // Should be valid because pending receipt doesn't enforce finality constraint
      expect(validation.status).toBe("valid");
      expect(validation.reason).toBe("forward");
    });
  });

  describe("Real-world scenarios", () => {
    it("handles normal settlement lifecycle: pending -> confirmed -> finalized", async () => {
      // Start: settlement pending with no ledger
      let settlement: any = undefined;
      let receipt: any = undefined;

      // Step 1: First reconciliation confirms at ledger 100
      let validation = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_exact" },
        settlement,
        receipt
      );
      expect(validation.status).toBe("valid");

      settlement = { ledger: 100, transactionHash: "tx_exact", status: "confirmed", id: "set_1" };

      // Step 2: Second reconciliation confirms still at 100 (idempotent)
      validation = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_exact" },
        settlement,
        receipt
      );
      expect(validation.status).toBe("valid");

      // Step 3: Receipt finalized
      receipt = { ledger: 100, transactionHash: "tx_exact", status: "finalized", id: "receipt_1" };

      // Step 4: Future reconciliation attempts at same ledger still valid
      validation = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_exact" },
        settlement,
        receipt
      );
      expect(validation.status).toBe("valid");

      // Step 5: Any attempt to go older is now rejected
      validation = validateLedgerSequenceMonotonicity(
        { ledger: 50, transactionHash: "tx_old" },
        settlement,
        receipt
      );
      expect(validation.status).toBe("conflict");
      expect(validation.reason).toBe("finality_contradiction");
    });

    it("handles reconciliation with repeated endpoint disagreements", async () => {
      // Simulate reconciliation attempting to fetch from multiple endpoints
      const endpoints = [
        { name: "Horizon-A", ledger: 100, transactionHash: "tx_a" },
        { name: "Horizon-B", ledger: 100, transactionHash: "tx_b" },
        { name: "Horizon-A", ledger: 100, transactionHash: "tx_a" }
      ];

      let settlement = { ledger: 100, transactionHash: "tx_a", status: "confirmed", id: "set_1" };
      const auditedConflicts: Array<{ endpoint: string; validation: any }> = [];

      for (const endpoint of endpoints) {
        const validation = validateLedgerSequenceMonotonicity(
          { ledger: endpoint.ledger, transactionHash: endpoint.transactionHash },
          settlement,
          undefined
        );

        if (validation.status === "conflict") {
          auditedConflicts.push({ endpoint: endpoint.name, validation });
        }

        const action = getLedgerSequenceConflictAction(validation);
        if (action === "accept_and_audit") {
          // Conflict recorded for audit but operation continues
          expect(validation.reason).toBe("equal_ledger_conflict");
        }
      }

      // Should have detected conflict with Horizon-B
      expect(auditedConflicts.length).toBeGreaterThanOrEqual(1);
    });
  });
});
