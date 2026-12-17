# X402 Adapter Cancellation Guide

## Overview

The X402 Stellar adapter now receives an optional `AbortSignal` in `X402VerificationInput`. This signal should be respected to allow graceful cancellation of verification and settlement operations when clients disconnect or deadlines expire.

## Implementation

### Current Status

The `@x402/stellar` adapter is provided by the `@x402/stellar` package. The adapter implementation needs to:

1. **Accept the signal** from the input parameter
2. **Pass it to underlying operations** (Horizon API calls, Soroban RPC, signing)
3. **Throw `AbortError`** when the signal is aborted

### Signal Usage in Settlement

When the `signal` is provided to `verifyExact()` or `settleExact()`:

```typescript
async verifyExact(input: X402VerificationInput): Promise<X402VerificationResult> {
  // Check if already aborted
  if (input.signal?.aborted) {
    throw new DOMException("Operation cancelled", "AbortError");
  }

  // Pass signal to fetch/HTTP operations
  const response = await fetch(url, {
    signal: input.signal,
    // ... other options
  });

  return response;
}
```

### Best Practices

1. **Check early** - Abort before starting long operations
2. **Pass to I/O** - Include signal in fetch/HTTP requests
3. **Listen to events** - Add listeners for "abort" event if needed
4. **Throw on abort** - Propagate `AbortError` immediately
5. **Cleanup** - Clean up any resources when aborting

### Example

```typescript
export async function verifyExact(input: X402VerificationInput) {
  if (input.signal?.aborted) {
    throw new DOMException("Operation cancelled", "AbortError");
  }

  try {
    // Add signal to Horizon API calls
    const transaction = await horizonClient.fetch(txHash, {
      signal: input.signal
    });

    // Continue verification...
    return { valid: true, adapter: "@x402/stellar" };
  } catch (error) {
    // AbortError will be caught and re-thrown
    if (error.name === "AbortError") {
      throw error;
    }
    // Handle other errors...
  }
}
```

## Testing Cancellation

Create tests that verify the adapter respects the signal:

```typescript
it("respects abort signal during verification", async () => {
  const controller = new AbortController();
  const signal = controller.signal;

  // Start operation
  const verifyPromise = adapter.verifyExact({
    paymentPayload,
    paymentRequirements,
    normalizedRequest,
    signal
  });

  // Abort immediately
  controller.abort();

  // Should throw AbortError
  await expect(verifyPromise).rejects.toThrow("AbortError");
});
```

## HTTP Client Integration

The adapter uses Horizon API and Soroban RPC clients. These should support the `signal` option:

### Fetch API (Node.js 18+, Browsers)

```typescript
const response = await fetch(url, {
  signal: abortSignal,
  // ... other options
});
```

### axios

```typescript
const response = await axios.get(url, {
  signal: abortSignal
  // ... other options
});
```

### @stellar/stellar-sdk

The Stellar SDK's Horizon client may need a wrapper to support `signal`:

```typescript
async function fetchWithSignal(horizonUrl, options) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeout || 5000);

  try {
    if (options.signal?.aborted) {
      throw new DOMException("Operation cancelled", "AbortError");
    }

    const response = await fetch(horizonUrl, {
      signal: options.signal || controller.signal
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}
```

## Reconciliation Behavior

If an adapter throws `AbortError` during verification or settlement:

1. The settlement service **does not mark the attempt as failed**
2. The attempt remains in a **claimed/in-progress state**
3. The **reconciliation job** picks it up and resolves the status

This ensures cancelled operations can be retried without false failures.

## Error Handling

```typescript
export async function settleExact(input: X402VerificationInput) {
  if (input.signal?.aborted) {
    throw new DOMException("Operation cancelled", "AbortError");
  }

  try {
    // Verify signature and prepare transaction
    const response = await sign({
      payload: input.paymentPayload,
      signal: input.signal  // Pass signal
    });

    // Submit to Stellar
    const result = await submitToStellar({
      transaction: response,
      signal: input.signal  // Pass signal
    });

    return mapResult(result);
  } catch (error) {
    // Let AbortError propagate
    if (error.name === "AbortError") {
      throw error;
    }

    // Handle verification/settlement failures
    return {
      status: "failed",
      failureCode: error.code || "SETTLEMENT_FAILED",
      failureReason: error.message || "Settlement failed"
    };
  }
}
```

## Migration Checklist

- [ ] Update adapter to accept `signal` from `X402VerificationInput`
- [ ] Pass `signal` to all I/O operations (HTTP, RPC)
- [ ] Add early abort checks before long operations
- [ ] Add `AbortError` handling and propagation
- [ ] Update error logging to distinguish cancellations
- [ ] Add integration tests for cancellation
- [ ] Verify reconciliation behavior on cancellation

## References

- [MDN: AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal)
- [MDN: AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController)
- [Node.js: Cancellation](https://nodejs.org/api/abort_controller.html)
