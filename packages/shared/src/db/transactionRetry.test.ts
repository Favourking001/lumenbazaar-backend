import { type PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LumenError } from "../errors.js";
import {
  classifyDatabaseConflict,
  computeTransactionRetryDelayMs,
  getTransactionRetryMetrics,
  resetTransactionRetryMetrics,
  runTransactionWithRetry,
  runWithTransactionRetry,
  TransactionRetryExhaustedError,
  type TransactionRetryEvent
} from "./transactionRetry.js";

function dbError(code: string, message = "database error") {
  return Object.assign(new Error(message), { code });
}

const noSleep = async () => undefined;

beforeEach(() => {
  resetTransactionRetryMetrics();
});

describe("classifyDatabaseConflict", () => {
  it("classifies serialization and deadlock SQLSTATEs separately", () => {
    expect(classifyDatabaseConflict(dbError("40001"))).toBe("serialization");
    expect(classifyDatabaseConflict(dbError("40P01"))).toBe("deadlock");
  });

  it("classifies Prisma P2034 by its message", () => {
    expect(
      classifyDatabaseConflict(
        dbError("P2034", "Transaction failed due to a write conflict or a deadlock.")
      )
    ).toBe("deadlock");
    expect(
      classifyDatabaseConflict(dbError("P2034", "Transaction failed due to a write conflict."))
    ).toBe("serialization");
  });

  it("classifies PostgreSQL messages and wrapped causes", () => {
    expect(
      classifyDatabaseConflict(new Error("could not serialize access due to concurrent update"))
    ).toBe("serialization");
    expect(classifyDatabaseConflict(new Error("deadlock detected"))).toBe("deadlock");
    const wrapped = new Error("query failed", { cause: dbError("40P01") });
    expect(classifyDatabaseConflict(wrapped)).toBe("deadlock");
    const meta = Object.assign(new Error("raw query failed"), { meta: { code: "40001" } });
    expect(classifyDatabaseConflict(meta)).toBe("serialization");
  });

  it("treats permanent failures as not retryable", () => {
    expect(classifyDatabaseConflict(dbError("P2002", "Unique constraint failed"))).toBeUndefined();
    expect(classifyDatabaseConflict(dbError("P2025", "Record not found"))).toBeUndefined();
    expect(classifyDatabaseConflict(new Error("connection refused"))).toBeUndefined();
    expect(classifyDatabaseConflict(undefined)).toBeUndefined();
    expect(classifyDatabaseConflict("40001")).toBeUndefined();
    // Domain errors never retry, even when they wrap a conflict.
    const domain = new LumenError("RESOURCE_VERSION_CONFLICT", "Modified by another writer.");
    expect(classifyDatabaseConflict(domain)).toBeUndefined();
  });

  it("is cycle-safe on cause chains", () => {
    const a: { cause?: unknown } = {};
    const b: { cause?: unknown } = { cause: a };
    a.cause = b;
    expect(classifyDatabaseConflict(Object.assign(new Error("x"), a))).toBeUndefined();
  });
});

describe("computeTransactionRetryDelayMs", () => {
  it("applies full jitter within exponential ceilings", () => {
    const atCeiling = () => 1;
    expect(computeTransactionRetryDelayMs(1, { random: atCeiling })).toBe(25);
    expect(computeTransactionRetryDelayMs(2, { random: atCeiling })).toBe(50);
    expect(computeTransactionRetryDelayMs(3, { random: atCeiling })).toBe(100);
    expect(computeTransactionRetryDelayMs(10, { random: atCeiling })).toBe(500);
    expect(computeTransactionRetryDelayMs(1, { random: () => 0 })).toBe(0);
    expect(computeTransactionRetryDelayMs(2, { random: () => 0.5 })).toBe(25);
  });

  it("clamps out-of-range random samples", () => {
    expect(computeTransactionRetryDelayMs(1, { random: () => 42 })).toBe(25);
    expect(computeTransactionRetryDelayMs(1, { random: () => -1 })).toBe(0);
    expect(computeTransactionRetryDelayMs(1, { random: () => Number.NaN })).toBe(12);
  });
});

describe("runWithTransactionRetry", () => {
  it("succeeds after a conflict, preserving the idempotency key", async () => {
    const keys: Array<string | undefined> = [];
    const events: TransactionRetryEvent[] = [];
    let calls = 0;

    const result = await runWithTransactionRetry(
      {
        operation: "test.success_after_conflict",
        idempotencyKey: "key-123",
        sleep: noSleep,
        random: () => 0.5,
        onEvent: (event) => events.push(event)
      },
      async ({ attempt, idempotencyKey }) => {
        calls += 1;
        keys.push(idempotencyKey);
        if (attempt === 1) {
          throw dbError("40001", "could not serialize access due to concurrent update");
        }
        return "committed";
      }
    );

    expect(result).toBe("committed");
    expect(calls).toBe(2);
    expect(keys).toEqual(["key-123", "key-123"]);
    expect(events).toEqual([
      {
        operation: "test.success_after_conflict",
        conflict: "serialization",
        outcome: "retry_scheduled",
        attempt: 1,
        delayMs: 12
      },
      {
        operation: "test.success_after_conflict",
        conflict: "serialization",
        outcome: "succeeded_after_retry",
        attempt: 2
      }
    ]);
    expect(getTransactionRetryMetrics()).toContainEqual({
      operation: "test.success_after_conflict",
      conflict: "serialization",
      outcome: "retry_scheduled",
      count: 1
    });
  });

  it("does not retry permanent failures", async () => {
    const operation = vi.fn(async () => {
      throw dbError("P2002", "Unique constraint failed");
    });

    await expect(
      runWithTransactionRetry({ operation: "test.permanent", sleep: noSleep }, operation)
    ).rejects.toMatchObject({ code: "P2002" });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(getTransactionRetryMetrics()).toEqual([]);
  });

  it("does not retry domain errors thrown inside the transaction", async () => {
    const operation = vi.fn(async () => {
      throw new LumenError("REPLAY_DETECTED", "Payment evidence already exists.");
    });

    await expect(
      runWithTransactionRetry({ operation: "test.domain", sleep: noSleep }, operation)
    ).rejects.toBeInstanceOf(LumenError);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("exhaustion returns a stable error and metric", async () => {
    const operation = vi.fn(async () => {
      throw dbError("40P01", "deadlock detected");
    });

    const error = await runWithTransactionRetry(
      { operation: "test.exhausted", sleep: noSleep, random: () => 0 },
      operation
    ).catch((caught: unknown) => caught);

    expect(operation).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(TransactionRetryExhaustedError);
    const exhausted = error as TransactionRetryExhaustedError;
    expect(exhausted.code).toBe("INTERNAL_ERROR");
    expect(exhausted.conflict).toBe("deadlock");
    expect(exhausted.attempts).toBe(3);
    expect(exhausted.operation).toBe("test.exhausted");
    expect(exhausted.details).toEqual({
      reason: "database_transaction_conflict_exhausted",
      conflict: "deadlock",
      attempts: 3,
      operation: "test.exhausted"
    });
    expect((exhausted.cause as { code?: string }).code).toBe("40P01");
    expect(getTransactionRetryMetrics()).toContainEqual({
      operation: "test.exhausted",
      conflict: "deadlock",
      outcome: "exhausted",
      count: 1
    });
    expect(getTransactionRetryMetrics()).toContainEqual({
      operation: "test.exhausted",
      conflict: "deadlock",
      outcome: "retry_scheduled",
      count: 2
    });
    // An exhausted error is a domain error: an outer wrapper must not retry it.
    expect(classifyDatabaseConflict(exhausted)).toBeUndefined();
  });

  it("bounds attempts and validates the policy before running", async () => {
    const operation = vi.fn(async () => "ok");
    await expect(
      runWithTransactionRetry({ operation: "test.invalid", maxAttempts: 6 }, operation)
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      runWithTransactionRetry({ operation: "test.invalid", maxAttempts: 0 }, operation)
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      runWithTransactionRetry({ operation: "test.invalid", baseDelayMs: -1 }, operation)
    ).rejects.toBeInstanceOf(RangeError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("stops retrying when aborted during backoff", async () => {
    const controller = new AbortController();
    let calls = 0;
    const promise = runWithTransactionRetry(
      { operation: "test.aborted", signal: controller.signal, random: () => 1 },
      async () => {
        calls += 1;
        throw dbError("40001");
      }
    );
    controller.abort(new Error("request cancelled"));
    await expect(promise).rejects.toThrow("request cancelled");
    expect(calls).toBe(1);
  });

  it("bounds operation labels used for metrics", async () => {
    await expect(
      runWithTransactionRetry(
        { operation: "Not A Label / with user data", maxAttempts: 1, sleep: noSleep },
        async () => {
          throw dbError("40001");
        }
      )
    ).rejects.toBeInstanceOf(TransactionRetryExhaustedError);
    expect(getTransactionRetryMetrics()).toEqual([
      { operation: "unknown", conflict: "serialization", outcome: "exhausted", count: 1 }
    ]);
  });
});

describe("runTransactionWithRetry (integration-style, fake transaction client)", () => {
  /**
   * Simulates transaction boundaries: writes are staged per attempt and
   * only committed when the body resolves; a conflict discards them.
   */
  function fakeClient(failures: unknown[]) {
    const committed: string[] = [];
    let boundaries = 0;
    const client = {
      async $transaction<T>(body: (tx: { stage: (value: string) => void }) => Promise<T>) {
        boundaries += 1;
        const staged: string[] = [];
        const result = await body({ stage: (value) => staged.push(value) });
        const failure = failures.shift();
        if (failure !== undefined) {
          throw failure; // rollback: staged writes are discarded
        }
        committed.push(...staged);
        return result;
      }
    };
    return { client: client as unknown as PrismaClient, committed, boundaries: () => boundaries };
  }

  it("commits exactly once after a deadlock, with the same idempotency key", async () => {
    const { client, committed, boundaries } = fakeClient([dbError("40P01", "deadlock detected")]);
    const keys: Array<string | undefined> = [];

    const result = await runTransactionWithRetry(
      client,
      { operation: "test.tx_commit_once", idempotencyKey: "verify:hash", sleep: noSleep },
      async (tx, { idempotencyKey }) => {
        keys.push(idempotencyKey);
        (tx as unknown as { stage: (value: string) => void }).stage(`attempt:${idempotencyKey}`);
        return "done";
      }
    );

    expect(result).toBe("done");
    expect(boundaries()).toBe(2);
    expect(keys).toEqual(["verify:hash", "verify:hash"]);
    expect(committed).toEqual(["attempt:verify:hash"]);
  });

  it("permanent failure inside the transaction commits nothing and does not retry", async () => {
    const { client, committed, boundaries } = fakeClient([]);
    await expect(
      runTransactionWithRetry(
        client,
        { operation: "test.tx_permanent", sleep: noSleep },
        async (tx) => {
          (tx as unknown as { stage: (value: string) => void }).stage("never-committed");
          throw dbError("P2002", "Unique constraint failed");
        }
      )
    ).rejects.toMatchObject({ code: "P2002" });
    expect(boundaries()).toBe(1);
    expect(committed).toEqual([]);
  });

  it("exhaustion commits nothing", async () => {
    const { client, committed, boundaries } = fakeClient([
      dbError("40001"),
      dbError("40001"),
      dbError("40001")
    ]);
    await expect(
      runTransactionWithRetry(
        client,
        { operation: "test.tx_exhausted", sleep: noSleep, random: () => 0 },
        async (tx) => {
          (tx as unknown as { stage: (value: string) => void }).stage("never-committed");
          return "unreachable";
        }
      )
    ).rejects.toBeInstanceOf(TransactionRetryExhaustedError);
    expect(boundaries()).toBe(3);
    expect(committed).toEqual([]);
  });
});
