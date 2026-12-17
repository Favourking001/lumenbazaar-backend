# Tamper-Evident Hash Chaining for Audit Logs

## Overview

This system implements tamper-evident hash chaining for audit logs to provide cryptographic evidence of record deletion, insertion, reordering, or modification without storing sensitive data or private keys.

## Design Principles

### No Secrets in the Chain

The hash chain excludes:
- API keys, tokens, and credentials
- Signatures and signed payloads
- Seed phrases and mnemonics
- Private keys
- Sensitive identifiers (wallet addresses, email, phone)

Sensitive metadata fields are redacted before computing digests, ensuring that the chain integrity is verifiable without exposing secrets or PII.

### Deterministic Canonicalization

Record digests use canonical JSON serialization with:
- Sorted object keys for deterministic ordering
- Fixed field ordering (version, id, correlationId, actorType, actorId, action, targetType, targetId, createdAt, metadata)
- Redacted sensitive fields excluded entirely

This ensures that identical audit events produce identical hashes regardless of how metadata was formatted or ordered.

### Version-Aware Verification

The digest version (`AUDIT_DIGEST_VERSION = 1`) enables future changes to the canonicalization format without breaking chain verification. All records in a chain must have the same version.

### Monotonic Ordering with Sequence Numbers

Each audit log record receives a monotonically increasing `sequenceNumber` assigned by the database:
- Enables gap detection (records deleted)
- Prevents reordering attacks
- Anchors records to a specific position in the chain

## Hash Chain Structure

### Canonical Record Digest

For each audit record, a digest is created:

```typescript
{
  version: 1,
  id: "audit_xyz",
  correlationId: "corr_abc",
  actorType: "seller",
  actorId: "seller_123",
  action: "resource.created",
  targetType: "resource",
  targetId: "res_456",
  createdAt: "2025-01-01T00:00:00Z",
  metadata: {
    // Sensitive fields excluded; remaining fields sorted
    name: "API",
    network: "stellar:testnet"
  }
}
```

### Record Hash

SHA-256 of the canonical digest JSON:
```
recordHash = SHA256(JSON.stringify(canonicalDigest))
```

### Chain Hash

Links the record to its predecessor to detect insertion, deletion, or reordering:
```
chainHash = SHA256(JSON.stringify({
  record: recordHash,
  predecessor: previousChainHash,
  sequence: sequenceNumber
}))
```

### Predecessor Link

Each record stores the previous record's chain hash:
- Genesis record (sequence 1): `predecessorHash = "GENESIS"`
- Subsequent records: `predecessorHash = previousRecord.chainHash`

Modifying any record invalidates all successor chain hashes.

## Database Schema Changes

```sql
ALTER TABLE "AuditLog" ADD COLUMN "sequenceNumber" BIGINT UNIQUE;
ALTER TABLE "AuditLog" ADD COLUMN "digestVersion" INT DEFAULT 1;
ALTER TABLE "AuditLog" ADD COLUMN "recordHash" TEXT UNIQUE;
ALTER TABLE "AuditLog" ADD COLUMN "chainHash" TEXT UNIQUE;
ALTER TABLE "AuditLog" ADD COLUMN "predecessorHash" TEXT;
```

## Verification Checks

The `AuditChainVerifier` performs comprehensive verification:

### 1. Genesis Validation
- First record (sequence 1) has `predecessorHash = "GENESIS"`
- Record hash matches canonical digest

### 2. Chain Continuity
- Sequence numbers are monotonic without gaps
- Each record's `predecessorHash` matches the previous record's `chainHash`
- All records have same digest version

### 3. Record Integrity
- Record hash matches canonical digest (detects content tampering)
- Chain hash correctly links to predecessor (detects insertion/deletion/reordering)

### 4. Anomaly Detection
- **Deletion**: Missing sequence numbers indicate deleted records
- **Insertion**: Records inserted would break chain hash links
- **Reordering**: Out-of-order sequences or predecessor mismatches
- **Tampering**: Modified content produces different record hash

## Redacted Fields

Sensitive metadata fields are automatically excluded from digests:
- `signature`, `signatureHash`
- `usageHash`, `paymentHash`, `idempotencyKey`
- `secretKey`, `privateKey`, `seedPhrase`, `mnemonic`
- `credential`, `token`, `password`, `secret`
- `apiKey`, `signingSecret`, `signingKey`
- `authToken`, `bearerToken`, `refreshToken`, `accessToken`
- `jwt`, `jti`, `nonce`, `proof`

Redaction is case-insensitive on key names for robustness.

## API Endpoints

### GET /audit/checkpoints
Retrieve checkpoint records for external verification or backup.

**Query Parameters:**
- `fromSequence` (optional): Start from specific sequence number

**Response:**
```json
{
  "success": true,
  "checkpoints": [
    {
      "version": 1,
      "sequenceNumber": 1,
      "recordId": "audit_abc",
      "recordHash": "abc123...",
      "predecessorHash": "GENESIS",
      "createdAt": "2025-01-01T00:00:00Z",
      "action": "resource.created",
      "targetType": "resource"
    }
  ],
  "count": 42
}
```

**Security Note:** Checkpoints exclude actor identifiers, correlationId, and metadata content to minimize data exposure for external verification.

### POST /audit/verify
Verify the entire audit chain for tampering.

**Response (Valid Chain):**
```json
{
  "success": true,
  "verification": {
    "isValid": true
  },
  "isValid": true
}
```

**Response (Broken Chain):**
```json
{
  "success": true,
  "verification": {
    "isValid": false,
    "brokenAt": {
      "recordId": "audit_xyz",
      "sequenceNumber": 42,
      "expectedHash": "computed_hash...",
      "actualHash": "stored_hash..."
    }
  },
  "isValid": false
}
```

### GET /audit/chain/status
Lightweight health check for chain integrity.

**Response:**
```json
{
  "success": true,
  "chainValid": true,
  "hasIssues": false
}
```

## Usage Examples

### Recording an Audit Event

```typescript
import { AuditLogService } from "./services/audit.js";

const auditService = new AuditLogService(store);

// Record an action
const record = await auditService.record({
  action: "payment.settled",
  actorType: "facilitator",
  targetType: "settlement",
  targetId: "settle_123",
  metadata: {
    amount: "100.00",
    network: "stellar:testnet",
    ledger: 42,
    signature: "secret-sig" // Will be redacted before hashing
  }
});

console.log(record.recordHash);    // SHA-256 of canonical digest
console.log(record.chainHash);     // SHA-256 of chain link
console.log(record.sequenceNumber); // Position in chain
```

### Verifying Chain Integrity

```typescript
// Get verification status
const verification = await auditService.verifyChain();

if (!verification.isValid) {
  console.error("Chain tampering detected!");
  console.error("Broken at sequence:", verification.brokenAt?.sequenceNumber);
  console.error("Expected hash:", verification.brokenAt?.expectedHash);
  console.error("Actual hash:", verification.brokenAt?.actualHash);
  
  if (verification.missingRecords) {
    console.error("Missing records:", verification.missingRecords);
  }
}
```

### Exporting Checkpoints for External Verification

```typescript
// Get all checkpoints
const checkpoints = await auditService.getCheckpoint();

// Get checkpoints from sequence 1000 onward
const recent = await auditService.getCheckpoint(1000);

// Save to file for external verification
import fs from "fs/promises";
await fs.writeFile("audit-checkpoints.json", JSON.stringify(checkpoints, null, 2));
```

## Compliance and Incident Response

### Payment Incidents

Use correlation IDs to trace related audit events:

```sql
SELECT * FROM "AuditLog"
WHERE "correlationId" = $1
ORDER BY "sequenceNumber" ASC;
```

Then verify chain integrity for the entire period:

```typescript
const verification = await auditService.verifyChain();
// Evidence is preserved and tamper-evident regardless of outcomes
```

### Redaction Without Invalidation

Redaction of sensitive fields (e.g., from metadata) does not invalidate the chain because:
1. Sensitive fields are excluded from digest computation
2. Changing redacted fields doesn't change the record hash
3. Chain hash only depends on record hash and predecessor hash

This allows safe retention policies without breaking evidence.

### Retention and Purging

Records can be archived or purged with their hash values preserved:
1. Export checkpoints before purging
2. Document the final chainHash before removal
3. Verify chain one last time
4. Retain checkpoint for future reference

## Testing

### Unit Tests

Located in `packages/shared/src/audit/`:
- `auditDigest.test.ts`: Digest creation, hashing, canonicalization
- `auditChainVerification.test.ts`: Chain verification, tampering detection

Run with:
```bash
pnpm test packages/shared/src/audit/
```

### Integration Tests

Located in `apps/api/src/services/`:
- `auditHashChaining.integration.test.ts`: Full chain lifecycle, database integration

Run with:
```bash
pnpm test apps/api/src/services/auditHashChaining.integration.test.ts
```

Test coverage includes:
- Recording with hash chain
- Chaining multiple records
- Checkpoint generation
- Chain verification (valid and broken chains)
- Tampering detection (content, deletion, insertion, reordering)
- Sensitive field exclusion
- Version tracking

## Performance Considerations

### Hash Computation

- Record hash: O(1) SHA-256 of canonical digest (typically <1ms)
- Chain hash: O(1) SHA-256 with sequence number (typically <1ms)
- Verification: O(n) where n = number of records

### Database Indexes

Create indexes for verification queries:
```sql
CREATE INDEX "AuditLog_sequenceNumber_idx" ON "AuditLog" ("sequenceNumber");
CREATE INDEX "AuditLog_createdAt_sequenceNumber_idx" ON "AuditLog" ("createdAt", "sequenceNumber");
```

### Checkpoint Export

For large audit logs (100k+ records), checkpoint export is paginated:
```typescript
// Export in batches
let fromSequence = 1;
while (fromSequence < totalRecords) {
  const batch = await auditService.getCheckpoint(fromSequence);
  await exportBatch(batch);
  fromSequence += batch.length;
}
```

## Limitations and Future Work

### Current Version (1)

- Single chain per system (no sharding)
- In-memory verification for small-to-medium audit logs
- No external timestamp anchor (e.g., timestamping service)

### Future Enhancements

1. **Timestamping Service**: Cryptographic timestamp for external verification
2. **Multiple Chains**: Partition by domain (resource, payment, seller) for scalability
3. **Merkle Trees**: Efficient verification of arbitrary record ranges
4. **Blockchain Anchoring**: Periodic checkpoint anchoring for strong external evidence

## Security Considerations

### Threat Model

The hash chain detects:
- ✅ Record modification (content tampering)
- ✅ Record deletion
- ✅ Record insertion
- ✅ Record reordering
- ✅ Predecessor link tampering

The hash chain does **not**:
- ❌ Prove records occurred at claimed time (requires timestamping service)
- ❌ Prevent creation of false records (requires application-level authorization)
- ❌ Prevent concurrent modification of records (use transactions)

### Cryptographic Guarantees

- **SHA-256**: Collision-resistant for practical purposes (~2^128 effort)
- **Deterministic Ordering**: Any modification detectable via hash mismatch
- **Chain Linking**: Any deletion/insertion/reordering breaks all successor hashes

## References

- [Records Management and Audit](../security/records-management.md)
- [Payment Incidents Runbook](../operations/payment-incidents.md)
- [Sensitive Data Redaction](../security/redaction-policy.md)
