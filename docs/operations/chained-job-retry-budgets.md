# Chained Job Lineage Retry Budgets

Per-job BullMQ `attempts` limits only cap retries of a single job. When a workflow spawns child, continuation, or recovery jobs across queues (for example `resource-indexing` -> `search-sync` or chained settlement recovery jobs), per-job limits alone allow unbounded aggregate retries.

## Architecture

- **Lineage-keyed aggregate accounting (`apps/worker/src/retryBudget.ts`):**
  - Every workflow shares a `lineageId` (UUID v4 from `@lumenbazaar/shared`).
  - `LineageRetryBudgetStore` tracks aggregate consumption across `initial`, `child`, `retry`, and `recovery` steps for each `lineageId` against a configured budget (`WORKER_LINEAGE_RETRY_BUDGET`, default `12`, max `1000`).
  - Step keys `(queueName, jobId, kind, attemptNumber)` make duplicate replay of an already-recorded job attempt idempotent without double-charging the budget, while distinct retry attempts, branching child jobs, and recovery jobs consume budget.
- **Durability across worker restarts:**
  - `BullMqWorkerBackend` uses `RedisLineageRetryBudgetStore` backed by the worker's Redis connection (`lumenbazaar:retry-budget:{state,steps,jobs}:{lineageId}` with a 7-day TTL).
  - Consumed counters, seen step keys, and terminal routed state survive worker restarts and horizontal scaling.
- **Enforcement points:**
  - **At enqueue time (`apps/worker/src/jobQueue.ts`):** `enforceEnqueueRetryBudget` checks and consumes lineage budget before adding child/retry/recovery jobs, throwing `RetryBudgetExhaustedError` when exhausted.
  - **At execution time (`apps/worker/src/worker.ts`):** `enforceWorkerRetryBudget` checks and consumes lineage budget before executing handlers in `BullMqWorkerBackend`, stopping further retries cleanly when exhausted.

## Exhaustion Routing & Settlement Ambiguity Preservation

When a workflow exhausts its lineage retry budget, `routeExhaustedWorkflow` deterministically transitions the lineage to a stable terminal state (`jobId: budget-exhausted-<lineageId>`):

- **Settlement workflows (`settlement-confirmation`, `receipt-finalizer`, or payloads carrying `paymentAttemptId`/`settlementId`):**
  - Routed to `reconciliation_needs_review`.
  - Records `settlementAmbiguityPreserved: true` and `reconciliationRequired: true` on the dead-letter queue and invokes `markReconciliationDeadLetter` so the payment remains flagged for manual reconciliation and is never silently dropped or falsely marked confirmed.
- **Non-settlement workflows (`resource-indexing`, `search-sync`, `catalog-reindex`, etc.):**
  - Routed to `dead_letter` on the `dead-letter` queue (`workflow-retry-budget-exhausted`) with full lineage and per-job budget consumption metadata.
