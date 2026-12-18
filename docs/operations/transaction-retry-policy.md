# Database transaction retry policy

Retryable database conflicts are handled by one bounded policy in
`packages/shared/src/db/transactionRetry.ts`
(`runTransactionWithRetry` for interactive Prisma transactions,
`runWithTransactionRetry` for batch transactions).

## What retries

Only explicitly retryable database errors trigger a retry:

- PostgreSQL serialization failures (SQLSTATE `40001`)
- PostgreSQL deadlocks (SQLSTATE `40P01`)
- Prisma write-conflict/deadlock errors (`P2034`), classified as deadlock
  or serialization from the error message

Everything else is permanent for this policy and propagates on the first
attempt: unique-constraint violations (`P2002`), not-found errors
(`P2025`), domain errors (`LumenError`, including version conflicts and
replay detection), validation failures, and unknown errors.

## Bounds and backoff

- At most 3 attempts by default (configurable per call site, hard cap 5).
- Full-jitter exponential backoff: the delay before a retry is uniform in
  `[0, min(500ms, 25ms * 2^(attempt-1))]`.
- Each attempt opens a fresh transaction with the same boundary options
  (timeout, max wait, isolation level) and the same idempotency key
  captured before the first attempt.

## Safety rules for call sites

- Wrap only approved transactions whose body is DB-only and safe to
  re-run after a rollback.
- Keep network calls and signer operations outside the retried body; a
  retry re-executes the body from the start, so irreversible side
  effects inside it would repeat.
- Capture inputs (including idempotency keys and generated identifiers
  that must stay stable) before the first attempt.

## Exhaustion

When every attempt conflicts, the caller receives
`TransactionRetryExhaustedError`: a stable `INTERNAL_ERROR` whose details
carry `reason: "database_transaction_conflict_exhausted"`, the conflict
kind (`serialization` or `deadlock`), the attempt count, and the bounded
operation label. The last database error is preserved as `cause`.

## Metrics

Retries, recoveries, and exhaustions are counted per bounded operation
label, conflict kind, and outcome, and exported by the API metrics
service as `lumenbazaar_db_transaction_retries_total{operation,conflict,outcome}`
with outcomes `retry_scheduled`, `succeeded_after_retry`, and `exhausted`.
A rising `exhausted` count for an operation indicates sustained write
contention on the rows that operation touches.
