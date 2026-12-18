import type { Prisma, PrismaClient } from "@prisma/client";

import { LumenError } from "../errors.js";

/**
 * Bounded retry policy for database transaction conflicts.
 *
 * Only explicitly retryable database errors trigger a retry: PostgreSQL
 * serialization failures (SQLSTATE 40001), deadlocks (SQLSTATE 40P01), and
 * Prisma's write-conflict/deadlock error (P2034). Every other failure —
 * unique-constraint violations, not-found errors, domain errors
 * ({@link LumenError}), validation failures, and unknown errors — is
 * permanent for this policy and propagates on the first attempt.
 *
 * Approved call sites wrap a single database transaction whose body is
 * DB-only and safe to re-run after a rollback. Network calls and signer
 * operations must stay outside the retried body: a retry re-executes the
 * body from the start, so anything irreversible inside it would repeat.
 * Inputs captured before the first attempt (including idempotency keys)
 * are passed unchanged to every attempt so transaction boundaries and
 * idempotency semantics are preserved across retries.
 */

export type DatabaseConflictKind = "serialization" | "deadlock";

export type TransactionRetryOutcome = "retry_scheduled" | "succeeded_after_retry" | "exhausted";

export type TransactionRetryEvent = {
  /** Bounded operation label supplied by the call site. */
  operation: string;
  conflict: DatabaseConflictKind;
  outcome: TransactionRetryOutcome;
  /** 1-based attempt that produced this event. */
  attempt: number;
  /** Jittered delay before the next attempt; only for `retry_scheduled`. */
  delayMs?: number;
};

export type TransactionRetryMetric = {
  operation: string;
  conflict: DatabaseConflictKind;
  outcome: TransactionRetryOutcome;
  count: number;
};

export type TransactionRetryContext = {
  /** 1-based attempt number. */
  attempt: number;
  /** Idempotency key captured before the first attempt, unchanged per attempt. */
  idempotencyKey: string | undefined;
};

export type TransactionRetryOptions = {
  /**
   * Bounded label for metrics and errors, e.g. "payment.record_confirmed".
   * Labels outside `[a-z0-9_.-]` are replaced with "unknown" so metric
   * cardinality stays bounded and no caller data leaks into labels.
   */
  operation: string;
  /** Captured once and handed to every attempt unchanged. */
  idempotencyKey?: string;
  /** Total attempts including the first. Default 3, allowed 1–5. */
  maxAttempts?: number;
  /** First backoff ceiling in milliseconds. Default 25. */
  baseDelayMs?: number;
  /** Backoff ceiling cap in milliseconds. Default 500. */
  maxDelayMs?: number;
  /** Random source in [0, 1) for full jitter. Injectable for tests. */
  random?: () => number;
  /** Sleep implementation. Injectable for tests. */
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  /** Observer for retry events; observer failures never affect the transaction. */
  onEvent?: (event: TransactionRetryEvent) => void;
  /** Aborting stops further attempts; the abort reason propagates. */
  signal?: AbortSignal;
};

export const transactionRetryDefaults = {
  maxAttempts: 3,
  baseDelayMs: 25,
  maxDelayMs: 500
} as const;

const maxAllowedAttempts = 5;
const maxAllowedDelayMs = 5_000;
const operationLabelPattern = /^[a-z][a-z0-9_.-]{0,63}$/;

/**
 * Stable error returned when every attempt hits a retryable conflict.
 * The code, message, and details shape are fixed so callers and clients
 * can rely on them; the last database error is preserved as `cause`.
 */
export class TransactionRetryExhaustedError extends LumenError {
  readonly conflict: DatabaseConflictKind;
  readonly attempts: number;
  readonly operation: string;

  constructor(input: {
    operation: string;
    conflict: DatabaseConflictKind;
    attempts: number;
    cause: unknown;
  }) {
    super(
      "INTERNAL_ERROR",
      "Database transaction could not complete due to a conflicting concurrent transaction. Retry the request.",
      {
        details: {
          reason: "database_transaction_conflict_exhausted",
          conflict: input.conflict,
          attempts: input.attempts,
          operation: input.operation
        }
      }
    );
    this.name = "TransactionRetryExhaustedError";
    this.conflict = input.conflict;
    this.attempts = input.attempts;
    this.operation = input.operation;
    this.cause = input.cause;
  }
}

/**
 * Classify a database error as a retryable conflict, or return undefined
 * for permanent failures. Walks the `cause` chain (bounded, cycle-safe)
 * because Prisma and drivers may wrap the underlying PostgreSQL error.
 * Domain errors are never retryable, even if they wrap a conflict.
 */
export function classifyDatabaseConflict(error: unknown): DatabaseConflictKind | undefined {
  if (error instanceof LumenError) {
    return undefined;
  }

  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    if (seen.has(current)) {
      return undefined;
    }
    seen.add(current);

    const kind = classifySingleError(current);
    if (kind !== undefined) {
      return kind;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function classifySingleError(error: object): DatabaseConflictKind | undefined {
  const codes = collectErrorCodes(error);
  if (codes.includes("40P01")) {
    return "deadlock";
  }
  if (codes.includes("40001")) {
    return "serialization";
  }

  const message =
    typeof (error as { message?: unknown }).message === "string"
      ? ((error as { message: string }).message as string).toLowerCase()
      : "";

  if (codes.includes("P2034")) {
    // Prisma reports write conflicts and deadlocks under one code; the
    // message distinguishes a deadlock from a serialization conflict.
    return message.includes("deadlock") ? "deadlock" : "serialization";
  }
  if (message.includes("deadlock detected")) {
    return "deadlock";
  }
  if (message.includes("could not serialize access") || message.includes("serialization failure")) {
    return "serialization";
  }
  return undefined;
}

function collectErrorCodes(error: object): string[] {
  const codes: string[] = [];
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") {
    codes.push(direct);
  }
  const meta = (error as { meta?: unknown }).meta;
  if (meta !== null && typeof meta === "object") {
    for (const key of ["code", "sqlstate", "sqlState"] as const) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === "string") {
        codes.push(value);
      }
    }
  }
  return codes;
}

/**
 * Full-jitter exponential backoff: the delay is uniform in
 * `[0, min(maxDelayMs, baseDelayMs * 2^(attempt-1))]`, where `attempt`
 * is the attempt that just failed (1-based).
 */
export function computeTransactionRetryDelayMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number; random?: () => number } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? transactionRetryDefaults.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? transactionRetryDefaults.maxDelayMs;
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const sample = (options.random ?? Math.random)();
  const unit = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0.5;
  return Math.floor(unit * ceiling);
}

/**
 * Run an approved, DB-only, re-runnable operation under the retry policy.
 * Prefer {@link runTransactionWithRetry} for Prisma transactions so the
 * transaction boundary is explicit at the call site.
 */
export async function runWithTransactionRetry<T>(
  options: TransactionRetryOptions,
  operation: (context: TransactionRetryContext) => Promise<T>
): Promise<T> {
  const policy = resolvePolicy(options);
  const operationLabel = boundedOperationLabel(options.operation);
  const idempotencyKey = options.idempotencyKey;
  let lastConflict: DatabaseConflictKind | undefined;

  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(options.signal);
    try {
      const result = await operation({ attempt, idempotencyKey });
      if (attempt > 1) {
        // The conflict kind of the recovered attempt is not retained; the
        // retry_scheduled events already recorded it. Report recovery
        // against the last conflict seen.
        recordEvent(options, {
          operation: operationLabel,
          conflict: lastConflict ?? "serialization",
          outcome: "succeeded_after_retry",
          attempt
        });
      }
      return result;
    } catch (error) {
      const conflict = classifyDatabaseConflict(error);
      if (conflict === undefined) {
        throw error;
      }
      lastConflict = conflict;
      if (attempt >= policy.maxAttempts) {
        recordEvent(options, {
          operation: operationLabel,
          conflict,
          outcome: "exhausted",
          attempt
        });
        throw new TransactionRetryExhaustedError({
          operation: operationLabel,
          conflict,
          attempts: attempt,
          cause: error
        });
      }
      const delayMs = computeTransactionRetryDelayMs(attempt, {
        baseDelayMs: policy.baseDelayMs,
        maxDelayMs: policy.maxDelayMs,
        ...(options.random === undefined ? {} : { random: options.random })
      });
      recordEvent(options, {
        operation: operationLabel,
        conflict,
        outcome: "retry_scheduled",
        attempt,
        delayMs
      });
      await (options.sleep ?? defaultSleep)(delayMs, options.signal);
    }
  }
}

export type TransactionBoundaryOptions = {
  maxWait?: number;
  timeout?: number;
  isolationLevel?: Prisma.TransactionIsolationLevel;
};

/**
 * Run one interactive Prisma transaction under the retry policy. Each
 * attempt opens a fresh transaction with the same boundary options; the
 * body must be DB-only (no network calls, no signer operations) and safe
 * to re-run after a rollback.
 */
export async function runTransactionWithRetry<T>(
  client: PrismaClient,
  options: TransactionRetryOptions,
  operation: (tx: Prisma.TransactionClient, context: TransactionRetryContext) => Promise<T>,
  transactionOptions?: TransactionBoundaryOptions
): Promise<T> {
  return runWithTransactionRetry(options, (context) =>
    client.$transaction((tx) => operation(tx, context), transactionOptions)
  );
}

type ResolvedPolicy = { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };

function resolvePolicy(options: TransactionRetryOptions): ResolvedPolicy {
  const maxAttempts = options.maxAttempts ?? transactionRetryDefaults.maxAttempts;
  const baseDelayMs = options.baseDelayMs ?? transactionRetryDefaults.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? transactionRetryDefaults.maxDelayMs;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > maxAllowedAttempts) {
    throw new RangeError(
      `maxAttempts must be an integer between 1 and ${maxAllowedAttempts}; got ${maxAttempts}.`
    );
  }
  for (const [name, value] of [
    ["baseDelayMs", baseDelayMs],
    ["maxDelayMs", maxDelayMs]
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > maxAllowedDelayMs) {
      throw new RangeError(`${name} must be between 0 and ${maxAllowedDelayMs}; got ${value}.`);
    }
  }
  return { maxAttempts, baseDelayMs, maxDelayMs };
}

function boundedOperationLabel(operation: string): string {
  return operationLabelPattern.test(operation) ? operation : "unknown";
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Transaction retry aborted.");
  }
}

function defaultSleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Transaction retry aborted."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Transaction retry aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const metricCounters = new Map<string, TransactionRetryMetric>();

function recordEvent(options: TransactionRetryOptions, event: TransactionRetryEvent): void {
  const key = `${event.operation}|${event.conflict}|${event.outcome}`;
  const existing = metricCounters.get(key);
  if (existing === undefined) {
    metricCounters.set(key, {
      operation: event.operation,
      conflict: event.conflict,
      outcome: event.outcome,
      count: 1
    });
  } else {
    existing.count += 1;
  }
  try {
    options.onEvent?.(event);
  } catch {
    // Observers (metrics/logging) must never fail a database transaction.
  }
}

/**
 * Snapshot of retry counters for this process, for export by the API
 * metrics service. Labels are bounded (see `operation`).
 */
export function getTransactionRetryMetrics(): TransactionRetryMetric[] {
  return [...metricCounters.values()]
    .map((metric) => ({ ...metric }))
    .sort((a, b) =>
      `${a.operation}|${a.conflict}|${a.outcome}`.localeCompare(
        `${b.operation}|${b.conflict}|${b.outcome}`
      )
    );
}

/** Reset retry counters. Intended for tests. */
export function resetTransactionRetryMetrics(): void {
  metricCounters.clear();
}
