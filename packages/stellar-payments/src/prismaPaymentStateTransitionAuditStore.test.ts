import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import {
  PrismaPaymentStateTransitionAuditStore,
  type PaymentStateTransitionAuditDatabaseClient
} from "./prismaPaymentStateTransitionAuditStore.js";

describe("PrismaPaymentStateTransitionAuditStore", () => {
  it("maps database rows with Date timestamps correctly", async () => {
    const now = new Date("2026-10-20T12:00:00.000Z");
    const mockRow = {
      id: "transition_mock_1",
      sessionId: "session_mock_1",
      correlationId: "corr_123",
      priorStatus: "open",
      nextStatus: "settling",
      timestamp: now,
      actorCategory: "facilitator",
      metadata: { amount: "1.50", assetCode: "USDC" }
    };

    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(async () => mockRow),
        findMany: vi.fn(async () => [mockRow]),
        count: vi.fn(async () => 1),
        findFirst: vi.fn(async () => mockRow)
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    const transition = await store.recordTransition({
      sessionId: "session_mock_1",
      correlationId: "corr_123",
      priorStatus: "open",
      nextStatus: "settling",
      timestamp: now.toISOString(),
      actorCategory: "facilitator",
      metadata: { amount: "1.50", assetCode: "USDC" }
    });

    expect(transition.id).toBe("transition_mock_1");
    expect(transition.timestamp).toBe(now.toISOString());
    expect(transition.metadata.assetCode).toBe("USDC");
  });

  it("translates Prisma unique constraint violation (P2002) to REPLAY_DETECTED", async () => {
    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(async () => {
          throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "6.0.0",
            meta: { target: "PaymentStateTransitionAudit_sessionId_priorStatus_nextStatus_timestamp_key" }
          });
        }),
        findMany: vi.fn(),
        count: vi.fn(),
        findFirst: vi.fn()
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    await expect(
      store.recordTransition({
        sessionId: "session_duplicate",
        correlationId: "corr_dup",
        priorStatus: "open",
        nextStatus: "settling",
        timestamp: "2026-10-20T12:00:00.000Z",
        actorCategory: "facilitator",
        metadata: {}
      })
    ).rejects.toMatchObject({
      code: "REPLAY_DETECTED"
    });
  });

  it("retrieves transitions with pagination", async () => {
    const mockRows = [
      {
        id: "transition_1",
        sessionId: "session_123",
        correlationId: "corr_1",
        priorStatus: "open",
        nextStatus: "settling",
        timestamp: new Date("2026-10-20T12:00:00Z"),
        actorCategory: "facilitator",
        metadata: { amount: "1.50" }
      },
      {
        id: "transition_2",
        sessionId: "session_123",
        correlationId: "corr_2",
        priorStatus: "settling",
        nextStatus: "settled",
        timestamp: new Date("2026-10-20T12:01:00Z"),
        actorCategory: "facilitator",
        metadata: { transactionHash: "tx_123" }
      }
    ];

    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(),
        findMany: vi.fn(async (input: Prisma.PaymentStateTransitionAuditFindManyArgs) => {
          const offset = input.skip ?? 0;
          const limit = input.take ?? 100;
          return mockRows.slice(offset, offset + limit);
        }),
        count: vi.fn(async () => mockRows.length),
        findFirst: vi.fn()
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    // Get first page
    const page1 = await store.getTransitions("session_123", { limit: 1, offset: 0 });
    expect(page1).toHaveLength(1);
    expect(page1[0].id).toBe("transition_1");

    // Get second page
    const page2 = await store.getTransitions("session_123", { limit: 1, offset: 1 });
    expect(page2).toHaveLength(1);
    expect(page2[0].id).toBe("transition_2");

    // Get all without pagination
    const all = await store.getTransitions("session_123");
    expect(all).toHaveLength(2);

    // Count
    const count = await store.countTransitions("session_123");
    expect(count).toBe(2);
  });

  it("checks for existing transitions by all criteria", async () => {
    const now = new Date("2026-10-20T12:00:00Z");
    const mockRow = {
      id: "transition_check",
      sessionId: "session_check",
      correlationId: "corr_check",
      priorStatus: "open",
      nextStatus: "settling",
      timestamp: now,
      actorCategory: "facilitator",
      metadata: {}
    };

    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(),
        findMany: vi.fn(),
        count: vi.fn(),
        findFirst: vi.fn(async (input: Prisma.PaymentStateTransitionAuditFindFirstArgs) => {
          const where = input.where as Record<string, unknown>;
          if (
            where.sessionId === "session_check" &&
            where.priorStatus === "open" &&
            where.nextStatus === "settling" &&
            where.timestamp === now
          ) {
            return mockRow;
          }
          return null;
        })
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    // Should find the transition
    const hasTransition = await store.hasTransition(
      "session_check",
      "open",
      "settling",
      now.toISOString()
    );
    expect(hasTransition).toBe(true);

    // Should not find with different criteria
    const noTransition = await store.hasTransition(
      "session_check",
      "open",
      "settled",
      now.toISOString()
    );
    expect(noTransition).toBe(false);
  });

  it("preserves metadata as JSON through round-trip", async () => {
    const complexMetadata = {
      amount: "1.50",
      assetCode: "USDC",
      nested: {
        level1: {
          level2: "value",
          array: [1, 2, 3]
        }
      },
      flag: true,
      count: 42
    };

    const now = new Date("2026-10-20T12:00:00Z");
    const mockRow = {
      id: "transition_meta",
      sessionId: "session_meta",
      correlationId: "corr_meta",
      priorStatus: "open",
      nextStatus: "settling",
      timestamp: now,
      actorCategory: "facilitator",
      metadata: complexMetadata as Prisma.JsonValue
    };

    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(async () => mockRow),
        findMany: vi.fn(),
        count: vi.fn(),
        findFirst: vi.fn()
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    const transition = await store.recordTransition({
      sessionId: "session_meta",
      correlationId: "corr_meta",
      priorStatus: "open",
      nextStatus: "settling",
      timestamp: now.toISOString(),
      actorCategory: "facilitator",
      metadata: complexMetadata
    });

    expect(transition.metadata).toEqual(complexMetadata);
  });

  it("orders transitions by timestamp ascending", async () => {
    const mockRows = [
      {
        id: "transition_first",
        sessionId: "session_ordered",
        correlationId: "corr_1",
        priorStatus: "open",
        nextStatus: "settling",
        timestamp: new Date("2026-10-20T12:00:00Z"),
        actorCategory: "facilitator",
        metadata: {}
      },
      {
        id: "transition_second",
        sessionId: "session_ordered",
        correlationId: "corr_2",
        priorStatus: "settling",
        nextStatus: "settled",
        timestamp: new Date("2026-10-20T12:01:00Z"),
        actorCategory: "facilitator",
        metadata: {}
      }
    ];

    const mockDb: PaymentStateTransitionAuditDatabaseClient = {
      paymentStateTransitionAudit: {
        create: vi.fn(),
        findMany: vi.fn(async (input: Prisma.PaymentStateTransitionAuditFindManyArgs) => {
          // Verify orderBy is requested correctly
          expect(input.orderBy).toEqual({ timestamp: "asc" });
          return mockRows;
        }),
        count: vi.fn(),
        findFirst: vi.fn()
      } as unknown as PaymentStateTransitionAuditDatabaseClient["paymentStateTransitionAudit"]
    };

    const store = new PrismaPaymentStateTransitionAuditStore(mockDb);

    const transitions = await store.getTransitions("session_ordered");
    expect(transitions).toHaveLength(2);
    expect(transitions[0].timestamp).toBeLessThan(transitions[1].timestamp);
  });
});
