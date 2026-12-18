# Stellar RPC Response Validation

This document describes the runtime schema and semantic validation for Stellar RPC responses at the trust boundary.

## Overview

RPC responses need validation before they influence payment, catalog, or deployment decisions. This module ensures:

- **Schema compliance**: All responses match JSON Schema
- **Network invariants**: Responses match the expected network
- **Ledger invariants**: Ledger sequences and timestamps are consistent
- **Semantic validation**: Responses cannot contain impossible states
- **Size bounds**: Responses are bounded to prevent DoS attacks

## Validation Architecture

```
┌─────────────────────────────────────┐
│ Stellar RPC Endpoint                │
└────────────┬────────────────────────┘
             │ JSON response
             ▼
┌─────────────────────────────────────┐
│ rpcValidation.ts                    │
│ - Schema validation (Zod)           │
│ - Invariant checks                  │
│ - Size bounds                       │
└────────────┬────────────────────────┘
             │ Validated response
             ▼
┌─────────────────────────────────────┐
│ rpcIntegration.ts                   │
│ - Network consistency check         │
│ - Settlement boundary enforcement   │
│ - Error classification              │
└────────────┬────────────────────────┘
             │ SafetyValidatedRpcResponse
             ▼
┌─────────────────────────────────────┐
│ Settlement / Catalog / Deployment   │
│ (never receives unvalidated data)   │
└─────────────────────────────────────┘
```

## Validation Functions

### `validateGetLatestLedgerResponse(response: unknown)`

Validates a `getLatestLedger` RPC response.

**Checks:**
- Response matches JSON Schema
- `sequence` is a positive integer
- `protocolVersion` is non-negative
- `closedAt` is a valid ISO 8601 timestamp
- `closedAt` is not more than 60 seconds in the future

**Returns:** The validated result object

**Throws:** `RpcValidationError` with kind:
- `MALFORMED` - schema violation
- `SEMANTIC_IMPOSSIBLE` - invariant violation

```typescript
import { validateGetLatestLedgerResponse } from "@lumenbazaar/stellar-payments";

const response = await fetch(rpcUrl, {
  method: "POST",
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getLatestLedger"
  })
});

const result = validateGetLatestLedgerResponse(await response.json());
console.log(result.sequence); // ✓ Safe to use
```

### `validateGetTransactionResponse(response: unknown)`

Validates a `getTransaction` RPC response.

**Checks:**
- Response matches JSON Schema
- Ledger ordering: `oldestLedger <= latestLedger`
- Timestamp ordering: `oldestLedgerCloseTime <= latestLedgerCloseTime`
- For SUCCESS/FAILED:
  - `envelope` field is present
  - `ledger` field is present
  - `createdAt` field is present
  - Transaction ledger is within known range

**Returns:** The validated result object

**Throws:** `RpcValidationError` with kind:
- `MALFORMED` - schema violation
- `CONFLICT` - ordering invariant violation
- `MISSING_FIELD` - missing required field for status

```typescript
import { validateGetTransactionResponse } from "@lumenbazaar/stellar-payments";

const result = validateGetTransactionResponse(await response.json());

if (result.status === "SUCCESS") {
  console.log(result.ledger); // ✓ Guaranteed to exist
  console.log(result.envelope); // ✓ Guaranteed to exist
}
```

### `validateSendTransactionResponse(response: unknown)`

Validates a `sendTransaction` RPC response.

**Checks:**
- Response matches JSON Schema
- `hash` is a valid hex string
- For ERROR status: `errorResultXdr` is present

**Returns:** The validated result object

**Throws:** `RpcValidationError` with kind:
- `MALFORMED` - schema violation
- `SEMANTIC_IMPOSSIBLE` - invalid hash format
- `MISSING_FIELD` - missing required field for status

```typescript
import { validateSendTransactionResponse } from "@lumenbazaar/stellar-payments";

const result = validateSendTransactionResponse(await response.json());
console.log(result.hash); // ✓ Valid hex string
```

### `validateNetworkConsistency(network: NetworkId, responseId: unknown)`

Validates that the network identifier is supported.

**Checks:**
- Network is one of `stellar:testnet` or `stellar:pubnet`

**Throws:** `RpcValidationError` with kind `WRONG_NETWORK`

```typescript
import { validateNetworkConsistency } from "@lumenbazaar/stellar-payments";

validateNetworkConsistency("stellar:testnet", responseId);
// ✓ OK

validateNetworkConsistency("stellar:invalid" as never, responseId);
// ✗ Throws RpcValidationError
```

### `validateResponseSize(response: unknown, maxSizeBytes = 10 * 1024 * 1024)`

Validates that the response is within size bounds.

**Checks:**
- Serialized response is not larger than `maxSizeBytes` (default: 10 MB)

**Throws:** `RpcValidationError` with kind `OVERSIZED`

```typescript
import { validateResponseSize } from "@lumenbazaar/stellar-payments";

validateResponseSize(response); // ✓ Default 10 MB limit
validateResponseSize(response, 1024 * 1024); // ✓ Custom 1 MB limit
```

## Integration Layer

The `rpcIntegration.ts` module provides higher-level functions that apply validation at settlement boundaries.

### `processGetLatestLedgerResponse(response: unknown, network: NetworkId)`

Applies all validations and returns a `ValidatedRpcResponse`.

**Returns:**
```typescript
{
  data: /* validated result */,
  network: "stellar:testnet" | "stellar:pubnet",
  validatedAt: Date
}
```

**Guarantees:**
- Response schema is valid
- Network is supported
- Size is bounded
- Ledger sequence is positive
- Timestamp is recent

### `processGetTransactionResponse(response: unknown, network: NetworkId)`

Similar to above, for transaction responses.

**Guarantees:**
- For SUCCESS/FAILED: envelope, ledger, and createdAt are present
- Ledger is within known range
- Timestamps are consistent

### `processSendTransactionResponse(response: unknown, network: NetworkId)`

Similar to above, for send transaction responses.

**Guarantees:**
- Hash is a valid hex string
- For ERROR: errorResultXdr is present

### `handleRpcValidationError(error: unknown)`

Maps validation errors to settlement decisions.

**Returns:**
```typescript
{
  failClosed: true,  // Always true
  reason: string,
  code: "SETTLEMENT_FAILED"
}
```

**Guarantee:** Unvalidated RPC data never influences settlement state transitions.

## Error Classification

Validation errors are classified by kind:

| Kind | Meaning | Recovery |
|------|---------|----------|
| `MALFORMED` | Response doesn't match schema | Fail closed (settlement rejected) |
| `WRONG_NETWORK` | Unsupported network identifier | Fail closed (settlement rejected) |
| `SEMANTIC_IMPOSSIBLE` | Invariant violation (e.g., sequence=0) | Fail closed (settlement rejected) |
| `MISSING_FIELD` | Required field absent | Fail closed (settlement rejected) |
| `CONFLICT` | Inconsistent fields (e.g., ledger ordering) | Fail closed (settlement rejected) |
| `OVERSIZED` | Response exceeds size limit | Fail closed (settlement rejected) |

All validation failures result in `failClosed: true` — unvalidated data never reaches settlement decisions.

## Fixtures and Test Coverage

The test suite (`rpcValidation.test.ts`) covers:

### Missing Fields
- Absent top-level fields (jsonrpc, result, etc.)
- Absent nested fields (sequence, protocolVersion, etc.)
- For SUCCESS/FAILED: missing envelope, ledger, createdAt

### Extra Fields
- Additional fields in response (should be ignored by zod)

### Malformed Fields
- Wrong types (e.g., sequence as string instead of number)
- Invalid enums (e.g., status not in [SUCCESS, FAILED, NOT_FOUND])

### Conflicting Fields
- Ledger ordering violations (oldestLedger > latestLedger)
- Timestamp ordering violations
- Transaction outside known ledger range

### Semantic Impossibilities
- Zero or negative sequence numbers
- Negative protocol versions
- Timestamps far in future
- Invalid hash formats

## Usage in Settlement

Settlement operations validate RPC responses at key boundaries:

```typescript
import {
  processGetLatestLedgerResponse,
  processGetTransactionResponse,
  handleRpcValidationError
} from "@lumenbazaar/stellar-payments";

async function settlePayment(paymentData) {
  try {
    // Get current ledger and validate
    const latestLedgerResp = await rpc.getLatestLedger();
    const latestLedger = processGetLatestLedgerResponse(
      latestLedgerResp,
      "stellar:testnet"
    );

    // Check transaction status and validate
    const txResp = await rpc.getTransaction(txHash);
    const tx = processGetTransactionResponse(txResp, "stellar:testnet");

    if (tx.data.status === "SUCCESS") {
      // ✓ Envelope, ledger, createdAt guaranteed to exist
      await recordSettlement(tx.data.envelope, tx.data.ledger);
    }
  } catch (error) {
    const handled = handleRpcValidationError(error);
    if (handled.failClosed) {
      // Settlement rejected — unvalidated RPC data was rejected
      await recordFailure(handled.reason);
    }
  }
}
```

## Security Considerations

### Trust Boundary
Validation occurs at the trust boundary — when RPC responses first enter the system. Data inside the system after validation is treated as safe.

### DoS Prevention
- Size validation prevents oversized responses from consuming memory
- Schema validation ensures consistent parsing
- Validation is fast (Zod uses compiled schemas)

### Network Isolation
- Network consistency checks prevent cross-network confusion
- Wrong-network responses fail closed, never processed

### Fail-Closed Default
- All validation errors result in settlement rejection
- No fallback or retry at settlement boundary
- Ambiguous or invalid data never influences state transitions

## Schema Definitions

### getLatestLedger Result
```typescript
{
  id: string,
  protocolVersion: number,
  sequence: number (positive),
  closedAt: ISO 8601 timestamp (not too far in future)
}
```

### getTransaction Result
```typescript
{
  status: "SUCCESS" | "FAILED" | "NOT_FOUND",
  latestLedger: number,
  latestLedgerCloseTime: number,
  oldestLedger: number (≤ latestLedger),
  oldestLedgerCloseTime: number (≤ latestLedgerCloseTime),
  
  // Present for SUCCESS/FAILED:
  id?: string,
  ledger?: number (within [oldestLedger, latestLedger]),
  createdAt?: number,
  applicationOrder?: number,
  feeBump?: boolean,
  envelope?: string,
  result?: { txResultCode: string, results?: unknown[] },
  returnValue?: string
}
```

### sendTransaction Result
```typescript
{
  id: string,
  hash: hex string,
  status: "PENDING" | "DUPLICATE" | "ERROR",
  errorResultXdr?: string (required if status === "ERROR")
}
```

## Implementation Notes

- Validation uses Zod for schema parsing and type safety
- All validators are synchronous (no I/O)
- Validators are independent and composable
- Error details are included for debugging (then redacted before surfacing)
- Tests use synthetic data only (no production keys or credentials)
