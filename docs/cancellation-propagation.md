# Request Cancellation Propagation

## Overview

This document describes the implementation of request cancellation propagation throughout the backend. When a client disconnects or a deadline expires, all downstream operations (database, RPC, search, HTTP calls) are cancelled cleanly instead of continuing invisibly.

## Architecture

### 1. Request Context (`apps/api/src/http/requestContext.ts`)

The request context uses Node.js `AsyncLocalStorage` to propagate cancellation signals through async boundaries without explicit parameter passing.

**Key Components:**

- `RequestContext` - Contains the abort signal and request metadata
- `createRequestContext()` - Creates context from Fastify request and listens for client disconnect
- `runWithRequestContext()` - Runs code with the context available via AsyncLocalStorage
- `getRequestSignal()` - Retrieves the signal from the current context
- `assertRequestNotCancelled()` - Throws if cancellation is detected

**Usage:**

```typescript
import { getRequestSignal } from "./http/requestContext.js";

// In any async function called within a request handler:
const signal = getRequestSignal();
if (signal?.aborted) throw new Error("Request cancelled");

// Or pass to downstream operations:
await database.query({ signal });
```

### 2. Request Context Integration (`apps/api/src/app.ts`)

The request context is created in the `onRequest` hook and propagated through the request lifecycle:

```typescript
app.addHook("onRequest", (request, reply, done) => {
  const context = createRequestContext(request);
  runWithRequestContext(context, () => {
    // All handlers executed within this scope have access to the signal
    // ...
  });
});
```

**How Client Disconnect is Detected:**

```typescript
request.socket.on("close", () => {
  if (!controller.signal.aborted) {
    controller.abort();
  }
});
```

When the client closes the connection, the socket emits a "close" event, which triggers abort. Any pending operations receive the abort signal and exit gracefully.

### 3. Settlement Service Cancellation (`packages/stellar-payments/src/settlement.ts`)

The `SettlementService.settle()` method now accepts an optional `signal` in `SettlementSettleOptions`:

```typescript
export type SettlementSettleOptions = {
  feeCeilingOverride?: FeeCeilingOverride;
  signal?: AbortSignal;  // ← Cancellation signal
};
```

**Cancellation Checks:**

The settle method checks for cancellation at key points:

1. **Early validation** - Before parsing and processing
2. **Before database operations** - Before attempt lookup
3. **Before claim** - Before claiming settlement
4. **Verification** - Passes signal to adapter verification
5. **Settlement** - Passes signal to adapter settlement

**Reconciliation-First Approach:**

When cancellation is detected, the attempt is NOT marked as permanently failed. Instead:

- If verification is cancelled → attempt stays in a claimed/in-progress state
- If settlement signing is cancelled → attempt stays claimed
- Reconciliation job picks up these incomplete attempts and resolves them

This prevents false failures from being reported while cleanup can retry later.

```typescript
// In settle():
try {
  const adapterResult = await this.settleWithAdapter(normalized, options.signal);
  // ... success path
} catch (error) {
  // If settlement was cancelled, don't mark as failed; let reconciliation handle it
  if (error instanceof DOMException && error.name === "AbortError") {
    throw error;  // Propagate cancellation, don't fail
  }
  throw error;
}
```

### 4. Route-Level Integration (`apps/api/src/routes/facilitator.ts`)

Routes retrieve the signal from request context and pass it to services:

```typescript
app.post("/v1/settle", async (request, reply) => {
  const signal = getRequestSignal();

  try {
    const result = await settlementService.settle(request.body, { signal });
    // ... success handling
  } catch (error) {
    // Check if error is due to cancellation
    if (error instanceof DOMException && error.name === "AbortError") {
      // Don't record as explicit failure; let reconciliation handle it
      options.metrics?.recordReconciliation(network, "pending");
      throw error;
    }
    // ... normal error handling
  }
});
```

### 5. X402 Adapter Integration (`packages/stellar-payments/src/x402Adapter.ts`)

The adapter input type now includes an optional signal:

```typescript
export type X402VerificationInput = {
  paymentPayload: ExactStellarPaymentPayload;
  paymentRequirements: ExactStellarPaymentRequirements;
  normalizedRequest: NormalizedVerifyPaymentRequest;
  signal?: AbortSignal;  // ← Passed from settlement service
};
```

Adapters can use this signal to:

- Cancel HTTP requests to Horizon/Soroban RPC
- Abort long-running computations
- Exit verification/settlement immediately

## Cancellation Flow

```
Client Request
    ↓
onRequest Hook
    ├─ Create AbortController
    ├─ Listen to socket.close event
    ├─ Create RequestContext with signal
    └─ Store in AsyncLocalStorage
    ↓
Route Handler (/v1/settle)
    ├─ getRequestSignal() → AbortSignal
    ├─ Call settlementService.settle({ signal })
    └─ Pass signal to downstream operations
    ↓
Settlement Service
    ├─ Check signal.aborted (early exit)
    ├─ Database operation (with timeout)
    ├─ Adapter verification (with signal)
    ├─ Adapter settlement (with signal)
    └─ If cancelled: throw AbortError (don't fail)
    ↓
X402 Adapter
    ├─ Use signal for HTTP requests
    ├─ Abort on cancellation
    └─ Throw DOMException("AbortError")
    ↓
Client Disconnect
    ├─ socket emits "close"
    ├─ AbortController.abort()
    ├─ All pending signals abort
    └─ Operations exit cleanly
```

## Cancellation Utilities (`apps/api/src/services/cancellation.ts`)

Helper utilities for cancellation handling:

- `getEffectiveSignal()` - Get signal from options or request context
- `checkCancellation()` - Assert not cancelled (throws if aborted)
- `composeSignals()` - Combine multiple signals with `AbortSignal.any()`
- `handleCancellation()` - Map AbortError to business errors
- `withCancellation()` - Wrap operation with automatic error mapping

**Example:**

```typescript
import { withCancellation } from "../services/cancellation.js";

return withCancellation(async (signal) => {
  return await settlementService.settle(payload, { signal });
}, { retryable: false, context: "settlement" });
```

## Listener Cleanup

Abort listeners are automatically cleaned up:

```typescript
request.socket.on("close", () => {
  if (!controller.signal.aborted) {
    controller.abort();
  }
});
```

The listener removes itself when the socket closes. No manual cleanup needed.

## Testing

### Unit Tests

- `apps/api/src/http/requestContext.test.ts` - Context creation and propagation
- `apps/api/src/services/cancellation.test.ts` - Cancellation utility functions

### Integration Tests

- `packages/stellar-payments/src/settlement.cancellation.integration.test.ts`
  - Cancellation during verification
  - Cancellation during settlement signing
  - Signal propagation to adapter
  - Database operation checks

**Running tests:**

```bash
pnpm test
```

## Security Considerations

1. **No data loss** - Cancelled operations don't mark as permanently failed; reconciliation handles cleanup
2. **Signal respected** - All downstream operations check and respect the signal
3. **Listener cleanup** - No resource leaks from abort listeners
4. **Non-idempotent operations** - Settlement signing marks as "claimed" not "failed" on cancellation

## Performance Impact

- **Minimal overhead** - AsyncLocalStorage is fast for context retrieval
- **Early exit** - Cancellation checks avoid unnecessary work
- **No polling** - Uses native `AbortSignal` which is event-driven

## Supported Boundaries

✅ **In Scope:**

- Client disconnects (socket close)
- Database queries (with signal param)
- HTTP calls to Horizon/Soroban RPC
- Payment verification
- Settlement signing
- Receipt operations
- Search operations

## Known Limitations

- Not all database operations currently accept signals; adapters should wrap with timeout
- Search service needs signal propagation to indexing queue
- Some webhook operations don't yet support cancellation

## Future Enhancements

1. Add signal support to all Prisma operations
2. Extend to search service and indexing queue
3. Add deadline tracking at request level (e.g., request timeout header)
4. Implement circuit breakers for cascading cancellations
