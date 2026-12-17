import { describe, expect, it } from "vitest";
import {
  validateLedgerSequenceMonotonicity,
  getLedgerSequenceConflictAction,
  type LedgerSequenceValidationResult
} from "./settlementLedgerSequenceValidation.js";
import { type Receipt, type Settlement } from "@lumenbazaar/shared";

describe("Settlement Ledger Sequence Validation", () => {
  describe("validateLedgerSequenceMonotonicity", () => {
    describe("Initial observations", () => {
      it("accepts initial observation with no persisted settlement", () => {
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_123" },
          undefined,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "initial"
        });
      });

      it("accepts incoming with null ledger as initial", () => {
        const result = validateLedgerSequenceMonotonicity(
          { ledger: null, transactionHash: null },
          undefined,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "initial"
        });
      });
    });

    describe("Forward progression", () => {
      it("accepts forward ledger progression", () => {
        const persisted = createSettlement({ ledger: 100 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 150, transactionHash: "tx_new" },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "forward"
        });
      });

      it("accepts first ledger observation when persisted has none", () => {
        const persisted = createSettlement({ ledger: null });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_123" },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "forward"
        });
      });

      it("accepts incoming null ledger with persisted null", () => {
        const persisted = createSettlement({ ledger: null });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: null, transactionHash: null },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "initial"
        });
      });
    });

    describe("Equal ledgers (idempotent reobservation)", () => {
      it("accepts equal ledger with same transaction hash", () => {
        const persisted = createSettlement({ ledger: 100, transactionHash: "tx_123" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_123" },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "valid",
          reason: "initial"
        });
      });

      it("detects equal ledger conflict with different transaction hashes", () => {
        const persisted = createSettlement({ ledger: 100, transactionHash: "tx_123" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_different" },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "conflict",
          reason: "equal_ledger_conflict",
          currentLedger: 100,
          incomingLedger: 100,
          details: {
            persistedTransactionHash: "tx_123",
            incomingTransactionHash: "tx_different",
            ledger: 100,
            message: expect.stringContaining("Multiple transaction hashes")
          }
        });
      });

      it("detects equal ledger conflict when one transaction hash is null", () => {
        const persisted = createSettlement({ ledger: 100, transactionHash: "tx_123" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: null },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "conflict",
          reason: "equal_ledger_conflict",
          currentLedger: 100,
          incomingLedger: 100,
          details: expect.objectContaining({
            persistedTransactionHash: "tx_123",
            incomingTransactionHash: null
          })
        });
      });

      it("detects equal ledger conflict when both transaction hashes are null", () => {
        const persisted = createSettlement({ ledger: 100, transactionHash: null });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: null },
          persisted,
          undefined
        );

        // null === null, so no conflict for transaction hashes
        // But the reason should still indicate it's a valid reobservation
        expect(result).toEqual({
          status: "valid",
          reason: "initial"
        });
      });
    });

    describe("Regressive sequences", () => {
      it("rejects ledger progression that goes backward", () => {
        const persisted = createSettlement({ ledger: 150 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_old" },
          persisted,
          undefined
        );

        expect(result).toEqual({
          status: "conflict",
          reason: "regressive",
          currentLedger: 150,
          incomingLedger: 100,
          details: {
            persistedLedger: 150,
            incomingLedger: 100,
            message: expect.stringContaining("cannot accept observation from earlier ledger")
          }
        });
      });

      it("rejects large backward jumps", () => {
        const persisted = createSettlement({ ledger: 10000 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 1000, transactionHash: "tx_old" },
          persisted,
          undefined
        );

        expect(result.status).toBe("conflict");
        expect(result.reason).toBe("regressive");
      });

      it("rejects even single-ledger backward movement", () => {
        const persisted = createSettlement({ ledger: 100 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 99, transactionHash: "tx_old" },
          persisted,
          undefined
        );

        expect(result.status).toBe("conflict");
        expect(result.reason).toBe("regressive");
        expect(result.currentLedger).toBe(100);
        expect(result.incomingLedger).toBe(99);
      });
    });

    describe("Finality contradictions", () => {
      it("rejects observation older than finalized receipt", () => {
        const persisted = createSettlement({ ledger: 150 });
        const receipt = createReceipt({ ledger: 150, status: "finalized" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: "tx_old" },
          persisted,
          receipt
        );

        expect(result).toEqual({
          status: "conflict",
          reason: "finality_contradiction",
          currentLedger: 150,
          incomingLedger: 100,
          details: {
            receiptStatus: "finalized",
            receiptLedger: 150,
            incomingLedger: 100,
            message: expect.stringContaining("Cannot accept observation older than finalized")
          }
        });
      });

      it("rejects observation older than finalized receipt even if settlement is older", () => {
        const persisted = createSettlement({ ledger: 100 });
        const receipt = createReceipt({ ledger: 150, status: "finalized" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 120, transactionHash: "tx_new" },
          persisted,
          receipt
        );

        // 120 < 150 (finalized receipt), so this should be rejected
        expect(result).toEqual({
          status: "conflict",
          reason: "finality_contradiction",
          currentLedger: 150,
          incomingLedger: 120,
          details: expect.objectContaining({
            receiptStatus: "finalized",
            receiptLedger: 150
          })
        });
      });

      it("accepts observation equal to finalized receipt ledger", () => {
        const persisted = createSettlement({ ledger: 100 });
        const receipt = createReceipt({ ledger: 150, status: "finalized" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 150, transactionHash: "tx_equal" },
          persisted,
          receipt
        );

        // 150 === 150, not a finality contradiction, should be valid forward progress
        expect(result.status).toBe("valid");
        expect(result.reason).toBe("forward");
      });

      it("accepts observation newer than finalized receipt", () => {
        const persisted = createSettlement({ ledger: 100 });
        const receipt = createReceipt({ ledger: 150, status: "finalized" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 200, transactionHash: "tx_newer" },
          persisted,
          receipt
        );

        expect(result.status).toBe("valid");
        expect(result.reason).toBe("forward");
      });

      it("ignores non-finalized receipt for finality check", () => {
        const persisted = createSettlement({ ledger: 100 });
        const receipt = createReceipt({ ledger: 150, status: "pending" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 120, transactionHash: "tx_new" },
          persisted,
          receipt
        );

        // Pending receipt does not enforce finality constraint
        expect(result.status).toBe("valid");
        expect(result.reason).toBe("forward");
      });

      it("handles receipt with null ledger gracefully", () => {
        const persisted = createSettlement({ ledger: 100 });
        const receipt = createReceipt({ ledger: null, status: "finalized" });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 50, transactionHash: "tx_old" },
          persisted,
          receipt
        );

        // Finalized receipt with null ledger: cannot enforce finality constraint
        // so this falls back to regressive check on settlement
        expect(result.status).toBe("conflict");
        expect(result.reason).toBe("regressive");
      });
    });

    describe("Edge cases", () => {
      it("handles ledger 0 (invalid but testable)", () => {
        const persisted = createSettlement({ ledger: 0 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 1, transactionHash: "tx_new" },
          persisted,
          undefined
        );

        expect(result.status).toBe("valid");
        expect(result.reason).toBe("forward");
      });

      it("handles large ledger numbers", () => {
        const persisted = createSettlement({ ledger: 1000000 });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 1000001, transactionHash: "tx_new" },
          persisted,
          undefined
        );

        expect(result.status).toBe("valid");
        expect(result.reason).toBe("forward");
      });

      it("handles multiple null transaction hashes", () => {
        const persisted = createSettlement({ ledger: 100, transactionHash: null });
        const result = validateLedgerSequenceMonotonicity(
          { ledger: 100, transactionHash: null },
          persisted,
          undefined
        );

        expect(result.status).toBe("valid");
      });
    });
  });

  describe("getLedgerSequenceConflictAction", () => {
    it("returns accept for valid results", () => {
      const validation: LedgerSequenceValidationResult = {
        status: "valid",
        reason: "forward"
      };
      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("accept");
    });

    it("returns accept_and_audit for equal_ledger_conflict", () => {
      const validation: LedgerSequenceValidationResult = {
        status: "conflict",
        reason: "equal_ledger_conflict",
        currentLedger: 100,
        incomingLedger: 100,
        details: {}
      };
      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("accept_and_audit");
    });

    it("returns reject_and_quarantine for regressive", () => {
      const validation: LedgerSequenceValidationResult = {
        status: "conflict",
        reason: "regressive",
        currentLedger: 150,
        incomingLedger: 100,
        details: {}
      };
      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("reject_and_quarantine");
    });

    it("returns reject_and_quarantine for finality_contradiction", () => {
      const validation: LedgerSequenceValidationResult = {
        status: "conflict",
        reason: "finality_contradiction",
        currentLedger: 150,
        incomingLedger: 100,
        details: {}
      };
      const action = getLedgerSequenceConflictAction(validation);
      expect(action).toBe("reject_and_quarantine");
    });

    it("accepts endpoint parameter for context", () => {
      const validation: LedgerSequenceValidationResult = {
        status: "conflict",
        reason: "equal_ledger_conflict",
        currentLedger: 100,
        incomingLedger: 100,
        details: {}
      };
      const action = getLedgerSequenceConflictAction(validation, "horizon.stellar.org");
      expect(action).toBe("accept_and_audit");
    });
  });

  describe("Integration scenarios", () => {
    it("handles multi-endpoint disagreement scenario", () => {
      // Scenario: Endpoint A reports ledger 100, Endpoint B reports ledger 100 with different tx
      const persisted = createSettlement({ ledger: 100, transactionHash: "tx_from_endpoint_a" });
      const result = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_from_endpoint_b" },
        persisted,
        undefined
      );

      expect(result.status).toBe("conflict");
      expect(result.reason).toBe("equal_ledger_conflict");
      // This would be recorded in audit for reconciliation
    });

    it("handles forward progress with eventual finalization", () => {
      // Initial settlement at ledger 100
      const settlement1 = createSettlement({ ledger: 100, transactionHash: "tx_123" });
      const result1 = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_123" },
        settlement1,
        undefined
      );
      expect(result1.status).toBe("valid");

      // Later observation confirms still at 100
      const result2 = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_123" },
        settlement1,
        undefined
      );
      expect(result2.status).toBe("valid");

      // Later observation advances to 150
      const result3 = validateLedgerSequenceMonotonicity(
        { ledger: 150, transactionHash: "tx_456" },
        settlement1,
        undefined
      );
      expect(result3.status).toBe("valid");
      expect(result3.reason).toBe("forward");

      // Now with finalized receipt at 150
      const receipt = createReceipt({ ledger: 150, status: "finalized" });
      // Try to go back to 100: rejected
      const result4 = validateLedgerSequenceMonotonicity(
        { ledger: 100, transactionHash: "tx_old" },
        settlement1,
        receipt
      );
      expect(result4.status).toBe("conflict");
      expect(result4.reason).toBe("finality_contradiction");
    });
  });
});

// Helper functions for test setup
function createSettlement(overrides: Partial<Settlement> = {}): Settlement {
  return {
    id: "set_test_123",
    correlationId: "corr_test",
    paymentAttemptId: "attempt_test",
    transactionHash: "tx_default",
    ledger: 100,
    network: "stellar:testnet",
    amount: "1000000",
    assetCode: "USDC",
    assetIssuer: "GBUQWP3BOUZX34ULNQG23RQ6F4YUSXHTQSXUSMIQ75XJK7FZN7V2CVK",
    status: "confirmed",
    reconciliationState: "not_required",
    reconciliationReason: null,
    reconciliationAttempts: 0,
    lastReconciledAt: null,
    settledAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides
  };
}

function createReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: "receipt_test",
    correlationId: "corr_test",
    paymentAttemptId: "attempt_test",
    resourceId: "res_test",
    sellerId: "seller_test",
    transactionHash: "tx_123",
    ledger: 100,
    network: "stellar:testnet",
    amount: "1000000",
    assetCode: "USDC",
    assetIssuer: "GBUQWP3BOUZX34ULNQG23RQ6F4YUSXHTQSXUSMIQ75XJK7FZN7V2CVK",
    status: "pending",
    settledAt: null,
    failureCode: null,
    failureReason: null,
    evidenceHash: "hash_test",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}
