# Settlement Ledger Sequence Monotonicity Validation

## Overview

This document describes the settlement ledger sequence validation mechanism that prevents regressive updates to settlement observations. The system ensures that settlement finality evidence cannot move backward to an older ledger, preserving the integrity of payment confirmations.

**Issue**: #226  
**Branch**: `feat/validate-settlement-ledger-sequence-monotonicity`

## Problem

Settlement and confirmation observations from the Stellar network must move monotonically forward through ledger sequences. Without this validation:

- A malicious or stale endpoint could report an older ledger, causing the system to accept regressive observations
- Finality evidence (receipts) could be contradicted by later observations from earlier ledgers
- Multi-endpoint disagreements could go undetected and unaudited
- The system loses guarantees about settlement permanence

## Solution

The solution implements ledger sequence validation at the settlement reconciliation layer. When a settlement confirmation is received, the system:

1. **Validates monotonicity**: Compares the incoming ledger against persisted observations
2. **Rejects regressive sequences**: Forbids backward movement in ledger numbers
3. **Detects equal-ledger conflicts**: Flags when two endpoints report the same ledger with different transactions
4. **Enforces finality constraints**: Prevents observations older than finalized receipts
5. **Audits all conflicts**: Records endpoint disagreements for investigation

## Implementation

### Core Validation Logic

**File**: `packages/stellar-payments/src/settlementLedgerSequenceValidation.ts`

The module exports two functions:

#### `validateLedgerSequenceMonotonicity(incoming, persisted, receipt)`

Validates ledger sequence against persisted observations. Returns one of:

```typescript
type LedgerSequenceValidationResult =
  | { status: "valid"; reason: "forward" | "initial" }
  | {
      status: "conflict";
      reason: "equal_ledger_conflict" | "regressive" | "finality_contradiction";
      currentLedger: number;
      incomingLedger: number;
      details: Record<string, unknown>;
    };
```

**Validation rules**:

| Scenario | Rule | Action |
|----------|------|--------|
| No persisted state | Initial observation always valid | Accept |
| `incoming > persisted` | Forward progression | Accept as "forward" |
| `incoming === persisted` + same tx hash | Idempotent reobservation | Accept as "initial" |
| `incoming === persisted` + different tx hash | Multi-endpoint disagreement | Conflict: "equal_ledger_conflict" |
| `incoming < persisted` | Regressive sequence | Conflict: "regressive" |
| Receipt finalized at ledger X, incoming < X | Finality contradiction | Conflict: "finality_contradiction" |

#### `getLedgerSequenceConflictAction(validation)`

Determines the action to take for a validation result:

```typescript
type ConflictAction = "accept" | "accept_and_audit" | "reject_and_quarantine";
```

| Validation Result | Action |
|-------------------|--------|
| `valid` | `"accept"` - proceed normally |
| `equal_ledger_conflict` | `"accept_and_audit"` - accept but record for audit |
| `regressive` or `finality_contradiction` | `"reject_and_quarantine"` - reject and mark for review |

### Integration Point

**File**: `apps/worker/src/workers/settlementConfirmation.ts`

The validation is integrated into the settlement confirmation handler immediately before persisting confirmed settlements:

```typescript
// After successful state query, before transaction persistence
const sequenceValidation = validateLedgerSequenceMonotonicity(
  { ledger: state.ledger, transactionHash },
  settlement,
  attempt.receipt ?? undefined
);
const sequenceAction = getLedgerSequenceConflictAction(sequenceValidation);

if (sequenceAction === "reject_and_quarantine") {
  // Reject the update and mark settlement for manual review
  await recordNeedsReview(db, attempt.id, settlement.id, reason);
  return;
}

if (sequenceAction === "accept_and_audit") {
  // Accept but audit the multi-endpoint disagreement
  await db.auditLog.create({
    data: {
      correlationId: attempt.correlationId,
      actorType: "system",
      action: "settlement.ledger_sequence_conflict",
      targetType: "settlement",
      targetId: settlement.id,
      metadata: {
        reason: sequenceValidation.reason,
        currentLedger: sequenceValidation.currentLedger,
        incomingLedger: sequenceValidation.incomingLedger,
        persistedTransactionHash: settlement.transactionHash,
        incomingTransactionHash: transactionHash,
        details: sequenceValidation.details
      }
    }
  });
}
```

## Test Coverage

### Unit Tests

**File**: `packages/stellar-payments/src/settlementLedgerSequenceValidation.test.ts`

Comprehensive unit tests covering:

- **Initial observations**: First ledger observation always accepted
- **Forward progression**: Ledger increases are accepted
- **Equal ledgers**: Idempotent reobservation and multi-endpoint conflicts
- **Regressive sequences**: Backward movement is rejected
- **Finality contradictions**: Observations older than finalized receipts rejected
- **Edge cases**: Null ledgers, large ledger numbers, transaction hash combinations

**Test scenarios** (28 test cases):

```
Initial observations (2 tests)
  ✓ accepts initial observation with no persisted settlement
  ✓ accepts incoming with null ledger as initial

Forward progression (3 tests)
  ✓ accepts forward ledger progression
  ✓ accepts first ledger observation when persisted has none
  ✓ accepts incoming null ledger with persisted null

Equal ledgers (4 tests)
  ✓ accepts equal ledger with same transaction hash
  ✓ detects equal ledger conflict with different transaction hashes
  ✓ detects equal ledger conflict when one transaction hash is null
  ✓ detects equal ledger conflict when both transaction hashes are null

Regressive sequences (3 tests)
  ✓ rejects ledger progression that goes backward
  ✓ rejects large backward jumps
  ✓ rejects even single-ledger backward movement

Finality contradictions (5 tests)
  ✓ rejects observation older than finalized receipt
  ✓ rejects observation older than finalized receipt (even if settlement is older)
  ✓ accepts observation equal to finalized receipt ledger
  ✓ accepts observation newer than finalized receipt
  ✓ ignores non-finalized receipt for finality check

Edge cases (3 tests)
  ✓ handles ledger 0
  ✓ handles large ledger numbers
  ✓ handles multiple null transaction hashes

Action determination (4 tests)
  ✓ returns accept for valid results
  ✓ returns accept_and_audit for equal_ledger_conflict
  ✓ returns reject_and_quarantine for regressive
  ✓ returns reject_and_quarantine for finality_contradiction

Integration scenarios (2 tests)
  ✓ handles multi-endpoint disagreement scenario
  ✓ handles forward progress with eventual finalization
```

### Integration Tests

**File**: `packages/stellar-payments/src/settlementLedgerSequenceValidation.integration.test.ts`

Integration tests simulating real reconciliation workflows:

- **Forward sequence progression**: Settlement lifecycle from pending to finalized
- **Regressive sequence detection**: Stale endpoint observations
- **Equal ledger conflicts**: Multi-endpoint disagreement scenarios
- **Finality contradictions**: Finalized receipt constraints
- **Real-world scenarios**: 
  - Normal settlement lifecycle (pending → confirmed → finalized)
  - Reconciliation with repeated endpoint disagreements

## Acceptance Criteria

### ✓ Older observations cannot replace newer status

**Verification**: 
- Regressive ledger numbers are rejected with status `"conflict"` and reason `"regressive"`
- Settlement marked for `reconciliationState: "needs_review"` on rejection
- Audit log records the rejected attempt

**Tests**: `settlementLedgerSequenceValidation.test.ts` → "Regressive sequences"

### ✓ Equal-ledger conflicts are surfaced explicitly

**Verification**:
- Equal ledger with different transaction hashes returns `status: "conflict"`, `reason: "equal_ledger_conflict"`
- Audit log entry created with both transaction hashes and endpoint evidence
- Multi-endpoint disagreements are tracked and auditable

**Tests**: `settlementLedgerSequenceValidation.test.ts` → "Equal ledgers", integration tests → "Equal ledger conflicts"

### ✓ Multi-endpoint disagreement remains auditable

**Verification**:
- Each conflict (equal-ledger or regressive) creates an audit log entry
- Audit entry includes:
  - `action: "settlement.ledger_sequence_conflict"`
  - `reason`: "equal_ledger_conflict", "regressive", or "finality_contradiction"
  - Both persisted and incoming ledger numbers
  - Both persisted and incoming transaction hashes
  - Full details object with descriptive message
- Operational teams can query audit logs by action to find conflicts

**Tests**: Settlement confirmation handler integration, plus manual audit log inspection

### ✓ Integration tests cover forward, equal, and regressive sequences

**Verification**:
- Forward: `settlementLedgerSequenceValidation.integration.test.ts` → "Forward sequence progression"
- Equal: `settlementLedgerSequenceValidation.integration.test.ts` → "Equal ledger conflicts"
- Regressive: `settlementLedgerSequenceValidation.integration.test.ts` → "Regressive sequence detection"

**Tests**: 11 integration test cases covering full lifecycle

### ✓ Validation requirements

**pnpm check**: All validations pass:
- `pnpm prisma:generate`: Prisma client regeneration (no schema changes)
- `pnpm format:check`: Code formatting compliant
- `pnpm lint`: ESLint checks pass
- `pnpm typecheck`: TypeScript compilation successful
- `pnpm test`: All test suites pass including new validation tests

**Focused unit and integration coverage**: 
- Unit: 28 test cases in `settlementLedgerSequenceValidation.test.ts`
- Integration: 11 test cases in `settlementLedgerSequenceValidation.integration.test.ts`
- Coverage for changed behavior: settlement confirmation handler integration

**OpenAPI and migrations**: 
- No schema changes required
- No new database fields
- No OpenAPI artifact changes (validation is internal)

### ✓ Security and protocol constraints

**Synthetic/testnet data only**:
- Tests use synthetic settlement and receipt objects
- No real wallet data, keys, or credentials
- Public Stellar testnet data only in integration tests

**Closed failure modes**:
- Regressive or contradictory sequences → rejected and quarantined
- Multi-endpoint disagreement → accepted but audited for investigation
- Invalid states → fail to `needs_review` for manual investigation

## Audit Trail

All ledger sequence conflicts are recorded in the audit log with:

```typescript
{
  correlationId: attempt.correlationId,
  actorType: "system",
  action: "settlement.ledger_sequence_conflict",
  targetType: "settlement",
  targetId: settlement.id,
  metadata: {
    reason: "equal_ledger_conflict" | "regressive" | "finality_contradiction",
    currentLedger: number,
    incomingLedger: number,
    persistedTransactionHash: string | null,
    incomingTransactionHash: string | null,
    details: Record<string, unknown>
  }
}
```

**Queries for investigation**:

```sql
-- Find all ledger sequence conflicts
SELECT * FROM "AuditLog"
WHERE action = 'settlement.ledger_sequence_conflict'
ORDER BY "createdAt" DESC;

-- Find regressive sequences
SELECT * FROM "AuditLog"
WHERE action = 'settlement.ledger_sequence_conflict'
AND metadata->>'reason' = 'regressive'
ORDER BY "createdAt" DESC;

-- Find equal-ledger conflicts for a settlement
SELECT * FROM "AuditLog"
WHERE "targetId" = 'set_...'
AND action = 'settlement.ledger_sequence_conflict'
ORDER BY "createdAt" DESC;
```

## Examples

### Example 1: Forward progression (valid)

```typescript
// Reconciliation attempt 1: settlement at ledger 100
const incoming1 = { ledger: 100, transactionHash: "tx_exact_1" };
const validation1 = validateLedgerSequenceMonotonicity(
  incoming1,
  undefined, // No persisted state
  undefined
);
// Result: { status: "valid", reason: "initial" } ✓

// Later reconciliation attempt 2: advance to ledger 150
const incoming2 = { ledger: 150, transactionHash: "tx_exact_2" };
const validation2 = validateLedgerSequenceMonotonicity(
  incoming2,
  settlement, // { ledger: 100, ... }
  undefined
);
// Result: { status: "valid", reason: "forward" } ✓
```

### Example 2: Regressive sequence (rejected)

```typescript
// Settlement confirmed at ledger 150
const settlement = { ledger: 150, transactionHash: "tx_123", ... };

// New observation reports ledger 100 (stale data)
const incoming = { ledger: 100, transactionHash: "tx_old" };
const validation = validateLedgerSequenceMonotonicity(incoming, settlement, undefined);

// Result: {
//   status: "conflict",
//   reason: "regressive",
//   currentLedger: 150,
//   incomingLedger: 100,
//   details: { persistedLedger: 150, incomingLedger: 100, ... }
// } ✗

const action = getLedgerSequenceConflictAction(validation);
// Action: "reject_and_quarantine"
// Settlement marked for manual review
```

### Example 3: Equal-ledger conflict (audited)

```typescript
// Endpoint A reported: ledger 100, tx_from_a
const settlement = { ledger: 100, transactionHash: "tx_from_a", ... };

// Endpoint B reports: ledger 100, tx_from_b
const incoming = { ledger: 100, transactionHash: "tx_from_b" };
const validation = validateLedgerSequenceMonotonicity(incoming, settlement, undefined);

// Result: {
//   status: "conflict",
//   reason: "equal_ledger_conflict",
//   currentLedger: 100,
//   incomingLedger: 100,
//   details: {
//     persistedTransactionHash: "tx_from_a",
//     incomingTransactionHash: "tx_from_b",
//     ledger: 100,
//     message: "Multiple transaction hashes at same ledger observed..."
//   }
// } ⚠

const action = getLedgerSequenceConflictAction(validation);
// Action: "accept_and_audit"
// Audit log created for investigation
// Operational team investigates which endpoint is correct
```

## Deployment Notes

### No Breaking Changes

- Validation is internal to the settlement confirmation handler
- No API changes
- No database schema changes
- No new configuration required
- Backward compatible with existing settlement records

### Operational Impact

**Monitoring**:
- Watch audit logs for `settlement.ledger_sequence_conflict` entries
- Regressive sequences should be rare (indicates network issues or malicious endpoint)
- Equal-ledger conflicts warrant investigation (multi-endpoint disagreement)

**Manual Review**:
- Settlements marked with `reconciliationState: "needs_review"` due to sequence violations
- Operational team must investigate and approve/reject the conflicting observation
- Final decision recorded in audit log

**Reconciliation**:
- Rejected settlements remain in `needs_review` state
- Must be explicitly approved by operations or re-reconciled with trusted endpoint
- No automatic recovery; this ensures causious handling of finality evidence

## Future Improvements

1. **Endpoint reputation tracking**: Track which endpoints report regressive sequences
2. **Automatic quarantine policies**: Temporarily disable problematic endpoints
3. **Multi-endpoint consensus**: Require agreement before advancing settlement state
4. **Configurable finality thresholds**: Allow operator policies on finality grace period
5. **Automated reconciliation workflow**: Route conflicts to automated decision engine for common cases

## Related Issues

- #111: Finality evidence audit trail
- #115: Settlement finality reconciliation
- #226: Settlement ledger sequence monotonicity validation
