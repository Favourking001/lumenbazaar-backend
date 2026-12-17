# Cancellation Architecture Diagram

## Request Lifecycle with Cancellation

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         CLIENT REQUEST                                  │
└────────────────────┬────────────────────────────────────────────────────┘
                     │
                     ▼
        ┌────────────────────────────┐
        │   Fastify Server           │
        │  onRequest Hook            │
        └────────┬───────────────────┘
                 │
                 ├─ Create AbortController()
                 ├─ Create RequestContext { signal, requestId, path, method }
                 ├─ Store in AsyncLocalStorage
                 └─ Listen to request.socket.close event
                     │
                     ▼
        ┌────────────────────────────┐
        │  Route Handler             │
        │  /v1/settle                │
        └────────┬───────────────────┘
                 │
                 ├─ const signal = getRequestSignal()
                 ├─ settlementService.settle(payload, { signal })
                 │
                 ▼
     ┌─────────────────────────────────────────────┐
     │  SettlementService.settle()                 │
     │                                             │
     │  1. Check cancellation (early exit)         │
     │     if (signal?.aborted) throw AbortError   │
     │                                             │
     │  2. Parse and validate request              │
     │                                             │
     │  3. Check cancellation                      │
     │     if (signal?.aborted) throw AbortError   │
     │                                             │
     │  4. Database lookup                         │
     │     const attempt = await attemptStore      │
     │                     .find(paymentHash)      │
     │                                             │
     │  5. Check cancellation                      │
     │     if (signal?.aborted) throw AbortError   │
     │                                             │
     │  6. Claim settlement                        │
     │     const claimed = await attemptStore      │
     │                     .claimSettlement()      │
     │                                             │
     │  7. Verify payment (passes signal)          │
     │     const verification = await adapter      │
     │                          .verifyExact({     │
     │                            signal           │
     │                          })                 │
     │                                             │
     │  8. Check fee ceiling                       │
     │                                             │
     │  9. Settlement (passes signal)              │
     │     const result = await adapter            │
     │                    .settleExact({           │
     │                      signal                 │
     │                    })                       │
     │                                             │
     │ 10. Record settlement                       │
     │                                             │
     └────────┬────────────────────────────────────┘
              │
              ├─ Success: Return SettlementServiceResult
              │
              └─ Cancelled (AbortError):
                 ├─ Catch AbortError
                 ├─ Don't mark attempt as "failed"
                 ├─ Leave attempt in claimed state
                 ├─ Throw AbortError (don't record failure)
                 │
                 ▼
         ┌────────────────────────┐
         │  Error Handler         │
         │  /facilitator.ts       │
         └────────┬───────────────┘
                  │
                  ├─ Catch AbortError
                  ├─ Record as "pending" reconciliation
                  │  (NOT as failure)
                  ├─ Throw error to client
                  │
                  ▼
         ┌────────────────────────┐
         │ Client Gets Error      │
         │ HTTP 500 or similar    │
         └────────────────────────┘
```

## Cancellation Trigger

```
                    CLIENT DISCONNECTS
                           │
                           ▼
            ┌──────────────────────────────┐
            │  request.socket.close event  │
            └──────────────┬───────────────┘
                           │
                           ▼
            ┌──────────────────────────────┐
            │  AbortController.abort()     │
            └──────────────┬───────────────┘
                           │
                           ▼
            ┌──────────────────────────────┐
            │  signal.aborted = true       │
            │  signal.reason = AbortError  │
            └──────────────┬───────────────┘
                           │
                    ┌──────┴──────┐
                    ▼             ▼
        ┌──────────────────┐ ┌──────────────────┐
        │ All pending      │ │ All listeners    │
        │ operations throw │ │ receive "abort"  │
        │ AbortError       │ │ event            │
        └──────────────────┘ └──────────────────┘
                    │             │
                    └──────┬──────┘
                           ▼
            ┌──────────────────────────────┐
            │ Downstream code handles:     │
            │ - Catch AbortError           │
            │ - Cleanup resources          │
            │ - Report to reconciliation   │
            └──────────────────────────────┘
```

## Signal Flow Through Services

```
                    Request Handler
                           │
                    getRequestSignal()
                           │
                           ▼
        ┌──────────────────────────────┐
        │  SettlementService.settle()  │
        │  ({ signal })                │
        └──────────────┬───────────────┘
                       │
           ┌───────────┴───────────┐
           │                       │
           ▼                       ▼
    ┌──────────────────┐  ┌──────────────────┐
    │  Pass to adapter │  │  Pass to stores  │
    │  verification    │  │  (if supported)  │
    └──────────────────┘  └──────────────────┘
           │                       │
           ▼                       ▼
    ┌──────────────────┐  ┌──────────────────┐
    │  X402Adapter     │  │  Prisma/Storage  │
    │  .verifyExact({  │  │  .find({         │
    │    signal        │  │    signal (opt)  │
    │  })              │  │  })              │
    └──────────────────┘  └──────────────────┘
           │
           ├─ Check if signal.aborted
           │  throw DOMException("AbortError")
           │
           ├─ Pass to fetch/HTTP calls
           │  fetch(url, { signal })
           │
           └─ Throw when network aborts
              throw DOMException("AbortError")
```

## Reconciliation After Cancellation

```
                    Cancelled Settlement
                           │
                    throw AbortError
                           │
                           ▼
        ┌────────────────────────────────┐
        │  Error Caught in Route Handler │
        └────────────────┬───────────────┘
                         │
                         ├─ Check: instanceof DOMException
                         ├─ Check: error.name === "AbortError"
                         │
                         ▼
        ┌────────────────────────────────┐
        │  SPECIAL HANDLING              │
        │                                │
        │  ✓ Record as "pending"         │
        │    reconciliation              │
        │  ✓ DON'T mark attempt failed   │
        │  ✓ Attempt stays claimed       │
        │  ✓ Throw AbortError to client  │
        └────────────────┬───────────────┘
                         │
                         ▼
        ┌────────────────────────────────┐
        │  Reconciliation Job Runs       │
        │  (async background task)       │
        │                                │
        │  1. Find "claimed" attempts    │
        │  2. Query Stellar ledger       │
        │  3. Determine actual status    │
        │  4. Update attempt + settlement│
        │  5. Create receipt if settled  │
        └────────────────────────────────┘
```

## Signal Composition

```
                 Request Signal (from client disconnect)
                            │
                 AbortSignal.any([
                    requestSignal,
                    timeoutSignal (optional),
                    operationSignal (optional)
                 ])
                            │
                            ▼
                    Composed Signal
                            │
              Aborts when ANY input aborts:
              ├─ Client disconnects (most common)
              ├─ Operation times out (alternative)
              └─ Other triggers (future enhancement)
```

## Error Handling Path

```
Settlement Operation
        │
        ├─ Success
        │  ├─ Record settlement
        │  ├─ Create receipt
        │  └─ Return SettlementServiceResult
        │
        ├─ Cancelled (AbortError)
        │  ├─ Catch AbortError
        │  ├─ Leave attempt claimed
        │  ├─ Throw AbortError
        │  └─ Route records as "pending"
        │
        ├─ Verification failed
        │  ├─ Catch verification error
        │  ├─ Mark attempt "failed"
        │  ├─ Create failed settlement record
        │  └─ Throw LumenError
        │
        ├─ Fee ceiling exceeded
        │  ├─ Catch fee decision error
        │  ├─ Audit the ceiling excess
        │  ├─ Mark attempt "failed"
        │  └─ Throw LumenError
        │
        └─ Settlement failed
           ├─ Catch settlement result
           ├─ Mark attempt "failed" (or failed + reconcile)
           ├─ Create settlement record
           ├─ Possibly enqueue reconciliation
           └─ Throw LumenError
```

## Context Storage Lifecycle

```
Request Arrives
        │
        ▼
Request Enters onRequest Hook
        │
        ├─ Create RequestContext
        ├─ Create AbortController
        ├─ Store in AsyncLocalStorage.run()
        │
        ▼
Handler Executes
        │
        ├─ All async code can call getRequestSignal()
        ├─ Signal available across service boundaries
        ├─ No explicit parameter passing needed
        │
        ▼
Request Completes (or disconnects)
        │
        ├─ onResponse hook runs
        ├─ Request context removed from AsyncLocalStorage
        ├─ AbortController garbage collected
        │
        ▼
Listener Cleanup
        ├─ Socket listener removed
        ├─ No resource leaks
        └─ Ready for next request
```

## Comparison: Before vs After

### BEFORE (No Cancellation)
```
Client Disconnects
        │
        ▼
Socket closes (ignored)
        │
        ▼
Backend continues processing
        ├─ Database query in progress
        ├─ Stellar RPC call in progress
        ├─ Settlement signing in progress
        │
        ▼
Resources wasted on disconnected client
        │
        ▼
Potential zombie connections/queries
        │
        ▼
Latency increases under high churn
```

### AFTER (With Cancellation)
```
Client Disconnects
        │
        ▼
Socket close event
        │
        ▼
AbortController.abort()
        │
        ▼
All pending operations receive abort signal
        ├─ Database query exits
        ├─ Stellar RPC call exits
        ├─ Settlement signing exits
        │
        ▼
AbortError propagates to handlers
        │
        ▼
Error handler records as "pending" (not failed)
        │
        ▼
Reconciliation picks up later
        │
        ▼
Resources freed immediately
        │
        ▼
No resource waste
        │
        ▼
Better latency under high churn
```

## State Transition Diagram

```
                  PAYMENT ATTEMPT STATES
                        │
        ┌───────────────┼───────────────┐
        │               │               │
        ▼               ▼               ▼
    "pending"      "settling"      "confirmed"
    (initial)      (in progress)   (success)
        │               │
        │               ├─ Client disconnect (cancellation)
        │               │
        │               ▼
        │           CLAIMED
        │           (waiting for reconciliation)
        │               │
        │               ├─ Reconciliation job runs
        │               ├─ Queries Stellar ledger
        │               │
        │               ├─ Found on-chain?
        │               │  YES → "confirmed"
        │               │  NO  → "failed"
        │
        ├─ Verification failed
        │  ▼
        └─ "failed"
           └─ Requires reconciliation if
              settlement was attempted
```

## Signal Propagation Path

```
REQUEST CONTEXT (AsyncLocalStorage)
    │
    ├─ RequestContext {
    │  ├─ signal: AbortSignal
    │  ├─ requestId: string
    │  ├─ path: string
    │  └─ method: string
    │  }
    │
    ├─ Available to all async code via
    │  ├─ getRequestSignal()
    │  ├─ getRequestContext()
    │  └─ Implicitly through async_hooks
    │
    ├─ Retrieved in facilitator routes
    │  ├─ /v1/settle
    │  ├─ /v1/verify
    │  └─ Other endpoints
    │
    ├─ Passed to services
    │  ├─ SettlementService.settle({ signal })
    │  ├─ PaymentVerificationService.verify({ signal })
    │  └─ Other services
    │
    ├─ Passed to adapters
    │  ├─ X402StellarAdapter.verifyExact({ signal })
    │  ├─ X402StellarAdapter.settleExact({ signal })
    │  └─ Adapters use for HTTP/RPC calls
    │
    └─ Triggers cleanup cascade
       ├─ Database operations exit
       ├─ HTTP requests abort
       ├─ RPC calls terminate
       └─ Resources freed
```

This architecture ensures graceful cancellation propagation throughout the entire request lifecycle.
