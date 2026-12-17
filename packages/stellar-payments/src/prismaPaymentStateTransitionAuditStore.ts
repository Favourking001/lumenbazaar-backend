import { type Prisma } from "@prisma/client";
import { LumenError } from "@lumenbazaar/shared";
import {
  type StateTransitionAuditStore,
  type StateTransitionRecord
} from "./paymentStateTransitionAudit.js";

export type PaymentStateTransitionAuditDatabaseClient = {
  paymentStateTransitionAudit: {
    create: (input: Prisma.PaymentStateTransitionAuditCreateInput) => Promise<{
      id: string;
      sessionId: string;
      correlationId: string;
      priorStatus: string;
      nextStatus: string;
      timestamp: Date;
      actorCategory: string;
      metadata: Prisma.JsonValue;
    }>;
    findMany: (input: Prisma.PaymentStateTransitionAuditFindManyArgs) => Promise<
      Array<{
        id: string;
        sessionId: string;
        correlationId: string;
        priorStatus: string;
        nextStatus: string;
        timestamp: Date;
        actorCategory: string;
        metadata: Prisma.JsonValue;
      }>
    >;
    count: (input: Prisma.PaymentStateTransitionAuditCountArgs) => Promise<number>;
    findFirst: (input: Prisma.PaymentStateTransitionAuditFindFirstArgs) => Promise<{
      id: string;
      sessionId: string;
      correlationId: string;
      priorStatus: string;
      nextStatus: string;
      timestamp: Date;
      actorCategory: string;
      metadata: Prisma.JsonValue;
    } | null>;
  };
};

export class PrismaPaymentStateTransitionAuditStore implements StateTransitionAuditStore {
  constructor(private readonly db: PaymentStateTransitionAuditDatabaseClient) {}

  async recordTransition(
    input: Omit<StateTransitionRecord, "id">
  ): Promise<StateTransitionRecord> {
    try {
      const record = await this.db.paymentStateTransitionAudit.create({
        data: {
          sessionId: input.sessionId,
          correlationId: input.correlationId,
          priorStatus: input.priorStatus,
          nextStatus: input.nextStatus,
          timestamp: new Date(input.timestamp),
          actorCategory: input.actorCategory,
          metadata: input.metadata
        }
      });

      return {
        id: record.id,
        sessionId: record.sessionId,
        correlationId: record.correlationId,
        priorStatus: record.priorStatus,
        nextStatus: record.nextStatus,
        timestamp: record.timestamp.toISOString(),
        actorCategory: record.actorCategory as "buyer" | "facilitator" | "seller" | "system",
        metadata: record.metadata as Record<string, unknown>
      };
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "P2002" &&
        "meta" in error &&
        (error.meta as Record<string, unknown>)?.target === "PaymentStateTransitionAudit_sessionId_priorStatus_nextStatus_timestamp_key"
      ) {
        throw new LumenError(
          "REPLAY_DETECTED",
          `State transition from ${input.priorStatus} to ${input.nextStatus} at ${input.timestamp} was already recorded.`
        );
      }
      throw error;
    }
  }

  async getTransitions(
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<StateTransitionRecord[]> {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;

    const records = await this.db.paymentStateTransitionAudit.findMany({
      where: { sessionId },
      orderBy: { timestamp: "asc" },
      take: limit,
      skip: offset
    });

    return records.map((record) => ({
      id: record.id,
      sessionId: record.sessionId,
      correlationId: record.correlationId,
      priorStatus: record.priorStatus,
      nextStatus: record.nextStatus,
      timestamp: record.timestamp.toISOString(),
      actorCategory: record.actorCategory as "buyer" | "facilitator" | "seller" | "system",
      metadata: record.metadata as Record<string, unknown>
    }));
  }

  async countTransitions(sessionId: string): Promise<number> {
    return this.db.paymentStateTransitionAudit.count({
      where: { sessionId }
    });
  }

  async hasTransition(
    sessionId: string,
    priorStatus: string,
    nextStatus: string,
    timestamp: string
  ): Promise<boolean> {
    const record = await this.db.paymentStateTransitionAudit.findFirst({
      where: {
        sessionId,
        priorStatus,
        nextStatus,
        timestamp: new Date(timestamp)
      }
    });
    return record !== null;
  }
}
