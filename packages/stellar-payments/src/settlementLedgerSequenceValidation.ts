/**
 * Settlement Ledger Sequence Monotonicity Validation
 *
 * This module validates that settlement observations move monotonically forward through
 * ledger sequences. Regressive updates (older ledger replacing newer) are rejected to
 * preserve finality evidence. Equal-ledger conflicts are surfaced for auditing.
 *
 * Scope:
 * - Validate incoming settlement ledger sequence against persisted observations
 * - Reject or quarantine regressive updates (backward movement)
 * - Record conflicting endpoint evidence for reconciliation
 * - Track multi-endpoint disagreement for auditability
 */

import { type Receipt, type Settlement } from "@lumenbazaar/shared";

/**
 * Result of ledger sequence validation
 */
export type LedgerSequenceValidationResult =
  | {
      status: "valid";
      reason: "forward" | "initial";
    }
  | {
      status: "conflict";
      reason: "equal_ledger_conflict" | "regressive" | "finality_contradiction";
      currentLedger: number;
      incomingLedger: number;
      details: Record<string, unknown>;
    };

/**
 * Validates that an incoming settlement ledger sequence is monotonic
 * relative to persisted observations.
 *
 * @param incoming - The new settlement observation from an endpoint
 * @param persisted - The existing settlement (if any) already in the ledger
 * @param receipt - The receipt (if any) with finality evidence
 * @returns Validation result indicating acceptance, equal-ledger conflict, or regressive rejection
 *
 * Rules:
 * 1. Initial observation (no persisted state): VALID
 * 2. Forward progression (incoming > persisted): VALID ("forward")
 * 3. Equal ledgers (incoming === persisted):
 *    - Same transaction hash: VALID (idempotent reobservation)
 *    - Different transaction hash: CONFLICT (equal_ledger_conflict) for audit
 * 4. Regressive sequence (incoming < persisted): REJECT (regressive)
 * 5. Finality contradiction (receipt finalized at newer ledger, incoming is older): REJECT
 */
export function validateLedgerSequenceMonotonicity(
  incoming: { ledger: number | null; transactionHash: string | null },
  persisted: Settlement | undefined,
  receipt: Receipt | undefined
): LedgerSequenceValidationResult {
  // No persisted state: initial observation is always valid
  if (persisted === undefined) {
    return {
      status: "valid",
      reason: "initial"
    };
  }

  // If we have no incoming ledger information, we cannot validate sequencing
  // This is acceptable for unconfirmed states; higher-level logic decides handling
  if (incoming.ledger === null) {
    return {
      status: "valid",
      reason: "initial"
    };
  }

  const persistedLedger = persisted.ledger;

  // If persisted has no ledger, any incoming ledger is an advance
  if (persistedLedger === null) {
    return {
      status: "valid",
      reason: "forward"
    };
  }

  // Check for finality contradiction: receipt finalized at ledger X,
  // but incoming observation is from earlier ledger Y < X
  if (receipt !== undefined && receipt.status === "finalized" && receipt.ledger !== null) {
    if (incoming.ledger < receipt.ledger) {
      return {
        status: "conflict",
        reason: "finality_contradiction",
        currentLedger: receipt.ledger,
        incomingLedger: incoming.ledger,
        details: {
          receiptStatus: "finalized",
          receiptLedger: receipt.ledger,
          incomingLedger: incoming.ledger,
          message: "Cannot accept observation older than finalized receipt evidence"
        }
      };
    }
  }

  // Forward progression: always valid
  if (incoming.ledger > persistedLedger) {
    return {
      status: "valid",
      reason: "forward"
    };
  }

  // Equal ledgers: check for transaction hash agreement
  if (incoming.ledger === persistedLedger) {
    // Same transaction hash: idempotent reobservation, valid
    if (incoming.transactionHash === persisted.transactionHash) {
      return {
        status: "valid",
        reason: "initial"
      };
    }

    // Different transaction hash at same ledger: conflict for auditing
    return {
      status: "conflict",
      reason: "equal_ledger_conflict",
      currentLedger: persistedLedger,
      incomingLedger: incoming.ledger,
      details: {
        persistedTransactionHash: persisted.transactionHash,
        incomingTransactionHash: incoming.transactionHash,
        ledger: persistedLedger,
        message: "Multiple transaction hashes at same ledger observed from different endpoints"
      }
    };
  }

  // Regressive sequence: rejected
  return {
    status: "conflict",
    reason: "regressive",
    currentLedger: persistedLedger,
    incomingLedger: incoming.ledger,
    details: {
      persistedLedger,
      incomingLedger: incoming.ledger,
      message: "Cannot accept observation from earlier ledger; sequence must be monotonic"
    }
  };
}

/**
 * Determines the action to take when a ledger sequence conflict is detected.
 *
 * Actions:
 * - "accept_and_audit": Accept the update and record in audit log for investigation
 * - "reject_and_quarantine": Reject the update and mark for manual review
 * - "accept": Accept as normal (for idempotent reobservations)
 *
 * @param validation - The validation result
 * @param endpoint - The endpoint source for context
 * @returns Action directive
 */
export function getLedgerSequenceConflictAction(
  validation: LedgerSequenceValidationResult,
  endpoint?: string
): "accept" | "accept_and_audit" | "reject_and_quarantine" {
  if (validation.status === "valid") {
    return "accept";
  }

  // Equal-ledger conflicts: audit them, may accept depending on caller policy
  if (validation.reason === "equal_ledger_conflict") {
    return "accept_and_audit";
  }

  // Regressive or finality contradictions: reject
  if (validation.reason === "regressive" || validation.reason === "finality_contradiction") {
    return "reject_and_quarantine";
  }

  return "reject_and_quarantine";
}
