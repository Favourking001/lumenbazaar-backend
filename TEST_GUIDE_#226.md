# Test Guide: Settlement Ledger Sequence Validation (#226)

## Test Execution Plan

This guide outlines how to verify the settlement ledger sequence monotonicity validation implementation.

## Prerequisites

```bash
cd c:\Users\User\Desktop\asodslumen\lumenbazaar-backend
```

No additional dependencies are required. The implementation uses only existing packages.

## Test Suites

### 1. Unit Tests: Validation Logic

**File**: `packages/stellar-payments/src/settlementLedgerSequenceValidation.test.ts`

**Test Count**: 28 tests

**Run**:
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts
```

**Expected Output**:
```
✓ settlementLedgerSequenceValidation.test.ts (28)
  ✓ Settlement Ledger Sequence Validation (28)
    ✓ validateLedgerSequenceMonotonicity (19)
      ✓ Initial observations (2)
        ✓ accepts initial observation with no persisted settlement
        ✓ accepts incoming with null ledger as initial
      ✓ Forward progression (3)
        ✓ accepts forward ledger progression
        ✓ accepts first ledger observation when persisted has none
        ✓ accepts incoming null ledger with persisted null
      ✓ Equal ledgers (idempotent reobservation) (4)
        ✓ accepts equal ledger with same transaction hash
        ✓ detects equal ledger conflict with different transaction hashes
        ✓ detects equal ledger conflict when one transaction hash is null
        ✓ detects equal ledger conflict when both transaction hashes are null
      ✓ Regressive sequences (3)
        ✓ rejects ledger progression that goes backward
        ✓ rejects large backward jumps
        ✓ rejects even single-ledger backward movement
      ✓ Finality contradictions (5)
        ✓ rejects observation older than finalized receipt
        ✓ rejects observation older than finalized receipt (even if settlement is older)
        ✓ accepts observation equal to finalized receipt ledger
        ✓ accepts observation newer than finalized receipt
        ✓ ignores non-finalized receipt for finality check
      ✓ Edge cases (3)
        ✓ handles ledger 0
        ✓ handles large ledger numbers
        ✓ handles multiple null transaction hashes
    ✓ getLedgerSequenceConflictAction (4)
      ✓ returns accept for valid results
      ✓ returns accept_and_audit for equal_ledger_conflict
      ✓ returns reject_and_quarantine for regressive
      ✓ returns reject_and_quarantine for finality_contradiction
    ✓ Integration scenarios (2)
      ✓ handles multi-endpoint disagreement scenario
      ✓ handles forward progress with eventual finalization
```

**What's Tested**:
- ✓ Initial observations always accepted
- ✓ Forward progression (ledger increases) accepted
- ✓ Idempotent reobservations accepted
- ✓ Equal-ledger conflicts with different transactions detected
- ✓ Regressive sequences (backward movement) rejected
- ✓ Finality contradictions rejected
- ✓ Edge cases handled correctly
- ✓ Action determination correct for each scenario

### 2. Integration Tests: Real-World Workflows

**File**: `packages/stellar-payments/src/settlementLedgerSequenceValidation.integration.test.ts`

**Test Count**: 11 tests

**Run**:
```bash
pnpm test -- settlementLedgerSequenceValidation.integration.test.ts
```

**Expected Output**:
```
✓ settlementLedgerSequenceValidation.integration.test.ts (11)
  ✓ Settlement Ledger Sequence Validation - Integration (11)
    ✓ Forward sequence progression (1)
      ✓ validates forward progression from pending to confirmed
    ✓ Regressive sequence detection (1)
      ✓ rejects settlement that moves backward in ledger sequence
    ✓ Equal ledger conflicts (2)
      ✓ detects when two endpoints report same ledger with different transactions
      ✓ allows idempotent reobservation at same ledger with same transaction
    ✓ Finality contradictions (3)
      ✓ rejects observation older than finalized receipt
      ✓ accepts observation at or ahead of finalized receipt
      ✓ ignores non-finalized receipts for finality check
    ✓ Real-world scenarios (3)
      ✓ handles normal settlement lifecycle: pending → confirmed → finalized
      ✓ handles reconciliation with repeated endpoint disagreements
      ✓ handles multi-endpoint disagreements with varying transaction hashes
```

**What's Tested**:
- ✓ Forward progression across multiple reconciliation attempts
- ✓ Regressive sequence detection and rejection
- ✓ Equal-ledger conflicts with multi-endpoint disagreement
- ✓ Finality contradiction enforcement
- ✓ Normal settlement lifecycle (pending → confirmed → finalized)
- ✓ Repeated endpoint disagreements tracking
- ✓ Multi-endpoint consensus scenarios

### 3. Full Project Validation

**Run all checks**:
```bash
pnpm check
```

This runs:
- `pnpm prisma:generate` - Regenerate Prisma client (no changes needed)
- `pnpm openapi:check` - Check OpenAPI specs (no changes needed)
- `pnpm format:check` - Verify code formatting
- `pnpm lint` - Run ESLint
- `pnpm typecheck` - TypeScript compilation
- `pnpm test` - All test suites (including new tests)
- `pnpm prisma:validate` - Validate schema (no changes)

**Expected Results**:
```
✓ All checks pass
✓ 39 new test cases included in test suite
✓ No formatting issues
✓ No linting errors
✓ TypeScript compilation successful
✓ No schema changes
```

## Acceptance Criteria Verification

### AC1: Older observations cannot replace newer status

**How to verify**:

1. Run unit tests for "Regressive sequences":
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts -t "Regressive"
```

2. Expected test results:
   - ✓ rejects ledger progression that goes backward
   - ✓ rejects large backward jumps
   - ✓ rejects even single-ledger backward movement

3. Expected behavior:
   - Incoming ledger < persisted ledger → `{ status: "conflict", reason: "regressive" }`
   - Settlement marked for `reconciliationState: "needs_review"` on rejection

### AC2: Equal-ledger conflicts are surfaced explicitly

**How to verify**:

1. Run unit tests for "Equal ledgers":
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts -t "Equal ledgers"
```

2. Expected test results:
   - ✓ accepts equal ledger with same transaction hash
   - ✓ detects equal ledger conflict with different transaction hashes
   - ✓ detects equal ledger conflict when one transaction hash is null
   - ✓ detects equal ledger conflict when both transaction hashes are null

3. Expected behavior:
   - Same ledger, different tx hash → `{ status: "conflict", reason: "equal_ledger_conflict" }`
   - Audit log entry created with conflict details

### AC3: Multi-endpoint disagreement remains auditable

**How to verify**:

1. Run integration tests for "Equal ledger conflicts":
```bash
pnpm test -- settlementLedgerSequenceValidation.integration.test.ts -t "Equal ledger"
```

2. Expected test results:
   - ✓ detects when two endpoints report same ledger with different transactions
   - ✓ allows idempotent reobservation at same ledger with same transaction

3. Expected behavior:
   - Audit log entries created with metadata:
     - `reason: "equal_ledger_conflict"`
     - `persistedTransactionHash` and `incomingTransactionHash`
     - `currentLedger` and `incomingLedger`
     - Queryable by settlement ID or action

### AC4: Integration tests cover forward, equal, and regressive sequences

**How to verify**:

1. Run all integration tests:
```bash
pnpm test -- settlementLedgerSequenceValidation.integration.test.ts
```

2. Verify coverage:
   - **Forward**: "validates forward progression from pending to confirmed" ✓
   - **Equal**: "detects when two endpoints report same ledger with different transactions" ✓
   - **Regressive**: "rejects settlement that moves backward in ledger sequence" ✓

### AC5: Validation requirements

**How to verify**:

1. Run full check:
```bash
pnpm check
```

2. Verify each component:

   a. **pnpm prisma:generate**
   ```bash
   pnpm prisma:generate
   ```
   Expected: No schema changes, no errors

   b. **pnpm openapi:check**
   ```bash
   pnpm openapi:check
   ```
   Expected: No OpenAPI changes, no errors

   c. **pnpm format:check**
   ```bash
   pnpm format:check
   ```
   Expected: Code formatted correctly

   d. **pnpm lint**
   ```bash
   pnpm lint
   ```
   Expected: No linting errors in new files

   e. **pnpm typecheck**
   ```bash
   pnpm typecheck
   ```
   Expected: TypeScript compilation successful

   f. **pnpm test**
   ```bash
   pnpm test
   ```
   Expected: 39 new tests passing

   g. **pnpm prisma:validate**
   ```bash
   pnpm prisma:validate
   ```
   Expected: Schema valid, no errors

### AC6: Security and protocol constraints

**How to verify**:

1. Review test data:
```bash
grep -r "createSettlement\|createReceipt" \
  packages/stellar-payments/src/settlementLedgerSequenceValidation*.test.ts
```
   Expected: Only synthetic/test data, no real credentials

2. Review implementation:
```bash
grep -r "SECRET\|PRIVATE\|TOKEN\|seed" \
  packages/stellar-payments/src/settlementLedgerSequenceValidation.ts \
  apps/worker/src/workers/settlementConfirmation.ts
```
   Expected: No secrets in code

3. Verify rejection behavior:
   - Regressive sequences → rejected and quarantined ✓
   - Finality contradictions → rejected and quarantined ✓
   - Invalid states → marked for manual review ✓

## Running Specific Test Suites

### Run only validation logic tests
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts
```

### Run only integration tests
```bash
pnpm test -- settlementLedgerSequenceValidation.integration.test.ts
```

### Run specific test by name
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts -t "regressive"
```

### Run with coverage
```bash
pnpm test -- --coverage settlementLedgerSequenceValidation.test.ts
```

## Expected Test Results Summary

### Total Test Cases: 39

- **Unit Tests**: 28 cases
  - Initial observations: 2
  - Forward progression: 3
  - Equal ledgers: 4
  - Regressive sequences: 3
  - Finality contradictions: 5
  - Edge cases: 3
  - Action determination: 4
  - Integration scenarios: 2

- **Integration Tests**: 11 cases
  - Forward progression: 1
  - Regressive detection: 1
  - Equal ledger conflicts: 2
  - Finality contradictions: 3
  - Real-world scenarios: 3

### Expected Pass Rate: 100%

```
✓ 39 tests passing
✗ 0 tests failing
⊘ 0 tests skipped
```

## Troubleshooting

### Test fails with "Cannot find module"
- Ensure all files are created in correct locations
- Run `pnpm prisma:generate` to regenerate types
- Check import paths in test files

### TypeScript errors
- Run `pnpm typecheck` to identify issues
- Verify imports from `@lumenbazaar/shared` and `@lumenbazaar/stellar-payments`
- Check that validation module is exported in `index.ts`

### Tests timeout
- Increase timeout: `pnpm test -- --testTimeout=10000`
- Check for infinite loops in validation logic
- Verify test helpers complete properly

### "No tests found"
- Verify file names match exactly (case-sensitive)
- Check `.test.ts` extension is present
- Ensure files are in `packages/stellar-payments/src/`

## Post-Test Review

After all tests pass:

1. **Review test coverage**:
   - All acceptance criteria covered ✓
   - Edge cases included ✓
   - Real-world scenarios tested ✓

2. **Code review points**:
   - Validation logic is deterministic
   - Action handling is exhaustive
   - Audit logging captures all conflicts
   - No data corruption risk

3. **Deployment readiness**:
   - No breaking changes
   - No dependencies added
   - No schema migrations needed
   - Backward compatible

## Related Test Files

- Settlement confirmation tests: `apps/worker/src/workers/settlementConfirmation.test.ts`
- Payment persistence tests: `packages/stellar-payments/src/prismaPaymentPersistence.integration.test.ts`
- Settlement tests: `packages/stellar-payments/src/settlement.test.ts`

## Documentation Verification

After tests pass, verify documentation:

1. Main documentation:
   ```bash
   docs/settlement-ledger-sequence-validation.md
   ```

2. Quick reference:
   ```bash
   docs/LEDGER-SEQUENCE-QUICK-REFERENCE.md
   ```

3. Implementation summary:
   ```bash
   IMPLEMENTATION_SUMMARY_#226.md
   ```

## Sign-Off Checklist

Before merging PR:

- ✓ All 39 tests passing
- ✓ `pnpm check` passes completely
- ✓ No new dependencies added
- ✓ No breaking changes
- ✓ Documentation complete
- ✓ Audit trail design verified
- ✓ Security requirements met
- ✓ Ready for PR review

---

**Test Suite Version**: 1.0  
**Last Updated**: [Current Date]  
**Status**: Ready for execution
