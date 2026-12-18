import { Prisma, type PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it } from "vitest";

import {
  getTransactionRetryMetrics,
  resetTransactionRetryMetrics,
  TransactionRetryExhaustedError,
  type PaymentAttempt
} from "@lumenbazaar/shared";

import { PrismaPaymentStatePersistence } from "./prismaPaymentPersistence.js";

const network = "stellar:testnet" as const;
const issuer = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const now = new Date("2026-12-17T00:00:00.000Z");

const attempt: PaymentAttempt = {
  id: "attempt_1",
  correlationId: "correlation_1",
  paymentHash: "payment_hash_1",
  idempotencyKey: "verify:payment_hash_1",
  network,
  assetCode: "USDC",
  assetIssuer: issuer,
  amount: "0.0500000",
  payTo: issuer,
  status: "settling",
  resourceId: null,
  sellerId: null,
  expiresAtLedger: null,
  failureCode: null,
  failureReason: null,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString()
} as PaymentAttempt;

function settlementRow(data: Record<string, unknown>) {
  return {
    id: "settlement_1",
    correlationId: data.correlationId,
    paymentAttemptId: data.paymentAttemptId,
    network: data.network,
    amount: { toString: () => String(data.amount) },
    assetCode: data.assetCode,
    assetIssuer: data.assetIssuer,
    status: data.status,
    reconciliationState: data.reconciliationState ?? "not_required",
    reconciliationReason: null,
    reconciliationAttempts: 0,
    lastReconciledAt: null,
    transactionHash: data.transactionHash ?? null,
    ledger: data.ledger ?? null,
    settledAt: data.settledAt ?? null,
    createdAt: now
  };
}

function attemptRow() {
  return {
    ...attempt,
    amount: { toString: () => attempt.amount },
    status: "confirmed",
    createdAt: now,
    updatedAt: now
  };
}

function receiptRow(data: Record<string, unknown>) {
  return {
    ...data,
    amount: { toString: () => String(data.amount) },
    settledAt: data.settledAt === null ? null : new Date(String(data.settledAt)),
    createdAt: now,
    updatedAt: now
  };
}

/**
 * Fake Prisma client whose $transaction stages writes and only commits
 * when the body succeeds; queued failures simulate a rollback caused by
 * a serialization/deadlock conflict at commit time.
 */
function fakeClient(failures: unknown[]) {
  const committed: string[] = [];
  let boundaries = 0;
  const client = {
    async $transaction<T>(body: (tx: unknown) => Promise<T>) {
      boundaries += 1;
      const staged: string[] = [];
      const tx = {
        settlement: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            staged.push(`settlement:${String(data.paymentAttemptId)}`);
            return settlementRow(data);
          }
        },
        paymentAttempt: {
          updateMany: async () => ({ count: 1 }),
          findUniqueOrThrow: async () => attemptRow()
        },
        receipt: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            staged.push(`receipt:${String(data.paymentAttemptId)}`);
            return receiptRow(data);
          }
        },
        outboxEvent: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            staged.push(`outbox:${String(data.eventType)}`);
            return data;
          }
        }
      };
      const result = await body(tx);
      const failure = failures.shift();
      if (failure !== undefined) {
        throw failure;
      }
      committed.push(...staged);
      return result;
    }
  };
  return {
    client: client as unknown as PrismaClient,
    committed,
    boundaries: () => boundaries
  };
}

function conflict(code: string, message: string) {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: "6.19.3"
  });
}

const confirmedInput = {
  attempt,
  settlement: {
    paymentAttemptId: attempt.id,
    network,
    amount: attempt.amount,
    assetCode: attempt.assetCode,
    assetIssuer: attempt.assetIssuer,
    status: "confirmed" as const,
    transactionHash: "transaction_hash_1",
    ledger: 12345,
    settledAt: now.toISOString()
  }
};

beforeEach(() => {
  resetTransactionRetryMetrics();
});

describe("PrismaPaymentStatePersistence transaction retry policy", () => {
  it("recordConfirmed succeeds after a serialization conflict and commits once", async () => {
    const { client, committed, boundaries } = fakeClient([
      conflict("P2034", "Transaction failed due to a write conflict or a deadlock.")
    ]);
    const persistence = new PrismaPaymentStatePersistence(client);

    const result = await persistence.recordConfirmed(confirmedInput);

    expect(result.attempt.status).toBe("confirmed");
    expect(result.settlement.transactionHash).toBe("transaction_hash_1");
    expect(boundaries()).toBe(2);
    expect(committed).toEqual([
      "settlement:attempt_1",
      "receipt:attempt_1",
      "outbox:receipt.status_changed"
    ]);
    expect(getTransactionRetryMetrics()).toContainEqual({
      operation: "payment.record_confirmed",
      conflict: "deadlock",
      outcome: "succeeded_after_retry",
      count: 1
    });
  });

  it("recordConfirmed does not retry a permanent unique-constraint failure", async () => {
    const { client, committed, boundaries } = fakeClient([
      conflict("P2002", "Unique constraint failed")
    ]);
    const persistence = new PrismaPaymentStatePersistence(client);

    await expect(persistence.recordConfirmed(confirmedInput)).rejects.toMatchObject({
      code: "REPLAY_DETECTED"
    });
    expect(boundaries()).toBe(1);
    expect(committed).toEqual([]);
  });

  it("recordConfirmed exhaustion returns the stable error and metric", async () => {
    const { client, committed, boundaries } = fakeClient([
      conflict("40001", "could not serialize access due to concurrent update"),
      conflict("40001", "could not serialize access due to concurrent update"),
      conflict("40001", "could not serialize access due to concurrent update")
    ]);
    const persistence = new PrismaPaymentStatePersistence(client);

    const error = await persistence
      .recordConfirmed(confirmedInput)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransactionRetryExhaustedError);
    expect((error as TransactionRetryExhaustedError).details).toEqual({
      reason: "database_transaction_conflict_exhausted",
      conflict: "serialization",
      attempts: 3,
      operation: "payment.record_confirmed"
    });
    expect(boundaries()).toBe(3);
    expect(committed).toEqual([]);
    expect(getTransactionRetryMetrics()).toContainEqual({
      operation: "payment.record_confirmed",
      conflict: "serialization",
      outcome: "exhausted",
      count: 1
    });
  });
});
