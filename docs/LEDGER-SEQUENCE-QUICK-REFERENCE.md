# Settlement Ledger Sequence Validation - Quick Reference

## What It Does

Prevents settlement observations from moving backward in ledger sequence. Rejects regressive updates while detecting and auditing multi-endpoint disagreements.

## Key Functions

### `validateLedgerSequenceMonotonicity(incoming, persisted, receipt)`

```typescript
import { validateLedgerSequenceMonotonicity } from "@lumenbazaar/stellar-payments";

const validation = validateLedgerSequenceMonotonicity(
  { ledger: 100, transactionHash: "tx_123" },     // New observation
  settlement,                                       // Persisted settlement
  receipt                                           // Finalized receipt (if any)
);

// Result examples:
// { status: "valid", reason: "forward" }
// { status: "valid", reason: "initial" }
// { status: "conflict", reason: "regressive", ... }
// { status: "conflict", reason: "equal_ledger_conflict", ... }
// { status: "conflict", reason: "finality_contradiction", ... }
```

### `getLedgerSequenceConflictAction(validation)`

```typescript
import { getLedgerSequenceConflictAction } from "@lumenbazaar/stellar-payments";

const action = getLedgerSequenceConflictAction(validation);

// Returns one of:
// "accept"                    - Proceed normally
// "accept_and_audit"          - Accept but record conflict
// "reject_and_quarantine"     - Reject and mark for review
```

## Decision Tree

```
Is there persisted state?
  NO  → ACCEPT (initial)
  YES → Continue

Is incoming ledger > persisted ledger?
  YES → ACCEPT (forward) ✓
  NO  → Continue

Are ledgers equal?
  YES → Continue
  NO  → REJECT (regressive) ✗

Same transaction hash?
  YES → ACCEPT (idempotent) ✓
  NO  → CONFLICT (equal_ledger_conflict) ⚠
  
Is receipt finalized?
  YES → Is incoming < finalized ledger?
    YES → REJECT (finality_contradiction) ✗
    NO  → ACCEPT
  NO  → Continue

ACCEPT (forward) ✓
```

## Status Meanings

| Status | Reason | Action | Meaning |
|--------|--------|--------|---------|
| `valid` | `forward` | Accept | Ledger advanced, expected progression |
| `valid` | `initial` | Accept | First observation or idempotent reobservation |
| `conflict` | `regressive` | Reject | Ledger moved backward, likely stale data |
| `conflict` | `equal_ledger_conflict` | Audit | Same ledger, different transactions (endpoint disagreement) |
| `conflict` | `finality_contradiction` | Reject | Observation older than finalized receipt |

## Integration in Settlement Confirmation

```typescript
// In apps/worker/src/workers/settlementConfirmation.ts

const sequenceValidation = validateLedgerSequenceMonotonicity(
  { ledger: state.ledger, transactionHash },
  settlement,
  attempt.receipt ?? undefined
);

const sequenceAction = getLedgerSequenceConflictAction(sequenceValidation);

switch (sequenceAction) {
  case "reject_and_quarantine":
    await recordNeedsReview(db, attempt.id, settlement.id, reason);
    return; // Stop reconciliation

  case "accept_and_audit":
    await db.auditLog.create({
      data: {
        action: "settlement.ledger_sequence_conflict",
        targetId: settlement.id,
        metadata: { ...sequenceValidation }
      }
    });
    // Continue to persistence

  case "accept":
    // Normal flow, continue to persistence
}
```

## Audit Log Queries

### Find all conflicts
```sql
SELECT * FROM "AuditLog"
WHERE action = 'settlement.ledger_sequence_conflict'
ORDER BY "createdAt" DESC
LIMIT 100;
```

### Find regressive sequences only
```sql
SELECT * FROM "AuditLog"
WHERE action = 'settlement.ledger_sequence_conflict'
AND metadata->>'reason' = 'regressive'
ORDER BY "createdAt" DESC;
```

### Find conflicts for a specific settlement
```sql
SELECT * FROM "AuditLog"
WHERE "targetId" = 'set_...'
AND action = 'settlement.ledger_sequence_conflict'
ORDER BY "createdAt" DESC;
```

### Count conflicts by type
```sql
SELECT 
  metadata->>'reason' as reason,
  COUNT(*) as count
FROM "AuditLog"
WHERE action = 'settlement.ledger_sequence_conflict'
GROUP BY reason
ORDER BY count DESC;
```

## Common Scenarios

### ✓ Normal reconciliation: Advances ledger
```typescript
// First attempt: confirms at ledger 100
{ status: "valid", reason: "forward" }

// Later attempt: advances to ledger 150
{ status: "valid", reason: "forward" }

// Even later: same at 150 (idempotent)
{ status: "valid", reason: "initial" }
```

### ✗ Stale endpoint: Returns older ledger
```typescript
// Confirmed at ledger 150, but endpoint returns 100
{ status: "conflict", reason: "regressive" }
// Action: reject_and_quarantine
// Settlement marked for manual review
```

### ⚠ Endpoint disagreement: Same ledger, different tx
```typescript
// Endpoint A: ledger 100, tx_123
// Endpoint B: ledger 100, tx_456
{ status: "conflict", reason: "equal_ledger_conflict" }
// Action: accept_and_audit
// Audit log created for investigation
```

### ✗ Finality violation: Observation older than receipt
```typescript
// Receipt finalized at ledger 150
// New observation at ledger 120
{ status: "conflict", reason: "finality_contradiction" }
// Action: reject_and_quarantine
// Settlement marked for manual review
```

## Testing

### Unit Tests
```bash
pnpm test -- settlementLedgerSequenceValidation.test.ts
```

### Integration Tests
```bash
pnpm test -- settlementLedgerSequenceValidation.integration.test.ts
```

### Full Validation
```bash
pnpm check
```

## Troubleshooting

### Settlement stuck in "needs_review"
- Check audit log for `settlement.ledger_sequence_conflict` entries
- Determine if regressive sequence or finality contradiction
- Manually verify correct ledger from trusted Horizon instance
- Explicitly approve or reject in operational dashboard

### Many equal_ledger_conflict entries
- Indicates multi-endpoint disagreement
- Investigate which endpoint is authoritative
- May indicate network fork or stale cache
- Check all Horizon endpoints for consensus

### No conflicts detected (expected behavior)
- Normal reconciliation flow
- Settlements advance monotonically
- Equal-ledger conflicts unlikely with single endpoint
- Regressive sequences should be rare (indicates network issues)

## See Also

- Full documentation: `docs/settlement-ledger-sequence-validation.md`
- Implementation: `packages/stellar-payments/src/settlementLedgerSequenceValidation.ts`
- Integration: `apps/worker/src/workers/settlementConfirmation.ts`
- Tests: `packages/stellar-payments/src/settlementLedgerSequenceValidation*.test.ts`
