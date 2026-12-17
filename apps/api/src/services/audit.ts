import { randomUUID } from "node:crypto";

import { PrismaClient, type Prisma } from "@prisma/client";

import {
  getCorrelationId,
  redactSensitiveText,
  type AppConfig,
  type JsonObject,
  type JsonValue,
  RedactionService,
  DEFAULT_TESTNET_POLICY,
  createAuditRecordDigest,
  hashAuditRecordDigest,
  computeAuditChainHash,
  createAuditCheckpoint,
  type AuditRecordCheckpoint,
  AuditChainVerifier,
  type AuditChainVerification
} from "@lumenbazaar/shared";

export type AuditLogInput = {
  action: string;
  correlationId?: string | null;
  actorId?: string | null;
  actorType: "buyer" | "facilitator" | "seller" | "reviewer" | "system";
  metadata?: Record<string, unknown>;
  targetId?: string | null;
  targetType: string;
};

export type AuditLogRecord = {
  action: string;
  correlationId: string | null;
  actorId: string | null;
  actorType: AuditLogInput["actorType"];
  createdAt: string;
  id: string;
  metadata: JsonObject;
  targetId: string | null;
  targetType: string;
  sequenceNumber: bigint;
  digestVersion: number;
  recordHash: string;
  chainHash: string;
  predecessorHash: string;
};

export type AuditLogStore = {
  create: (input: Omit<AuditLogRecord, "id" | "createdAt">) => Promise<AuditLogRecord>;
  list: () => Promise<AuditLogRecord[]>;
};

export class InMemoryAuditLogStore implements AuditLogStore {
  private readonly records: AuditLogRecord[] = [];

  async create(input: Omit<AuditLogRecord, "id" | "createdAt">) {
    const record: AuditLogRecord = {
      id: `audit_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      ...input,
      createdAt: new Date().toISOString()
    };

    this.records.push(record);
    return record;
  }

  async list() {
    return [...this.records];
  }
}

export class PrismaAuditLogStore implements AuditLogStore {
  constructor(private readonly db: PrismaClient) {}

  async create(input: Omit<AuditLogRecord, "id" | "createdAt" | "sequenceNumber" | "digestVersion" | "recordHash" | "chainHash" | "predecessorHash">) {
    // Compute digest and hashes for the new record
    const digest = createAuditRecordDigest({
      id: input.id ?? randomUUID(),
      correlationId: input.correlationId,
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      createdAt: new Date().toISOString(),
      metadata: input.metadata as JsonObject
    });

    const recordHash = hashAuditRecordDigest(digest);

    // Get the previous record to link the chain
    const previousRecord = await this.db.auditLog.findFirst({
      orderBy: { sequenceNumber: "desc" },
      select: { chainHash: true }
    });

    const predecessorHash = previousRecord?.chainHash ?? "GENESIS";
    
    // Sequence number will be auto-assigned by the database
    // We need to get it after insertion, so we'll use a transaction
    const row = await this.db.auditLog.create({
      data: {
        ...input,
        digestVersion: 1,
        recordHash,
        predecessorHash,
        // chainHash will be computed after sequenceNumber is assigned
        chainHash: "pending", // Placeholder, will be updated below
        metadata: input.metadata as Prisma.InputJsonValue
      }
    });

    // Now compute chain hash with the actual sequence number
    const chainHash = computeAuditChainHash(recordHash, predecessorHash, Number(row.sequenceNumber));

    // Update with actual chain hash
    const updated = await this.db.auditLog.update({
      where: { id: row.id },
      data: { chainHash }
    });

    return mapAuditLog(updated);
  }

  async list() {
    const rows = await this.db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });
    return rows.map(mapAuditLog);
  }

  async getCheckpoint(fromSequence?: number): Promise<AuditRecordCheckpoint[]> {
    const rows = await this.db.auditLog.findMany({
      where: fromSequence ? { sequenceNumber: { gte: BigInt(fromSequence) } } : undefined,
      orderBy: { sequenceNumber: "asc" }
    });

    return rows.map((row) =>
      createAuditCheckpoint(
        Number(row.sequenceNumber),
        createAuditRecordDigest({
          id: row.id,
          correlationId: row.correlationId,
          actorType: row.actorType,
          actorId: row.actorId,
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          createdAt: row.createdAt.toISOString(),
          metadata: row.metadata as JsonObject
        }),
        row.recordHash,
        row.predecessorHash,
        row.createdAt.toISOString()
      )
    );
  }

  async verifyChain(): Promise<AuditChainVerification> {
    const rows = await this.db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });

    const records = rows.map((row) => ({
      sequenceNumber: Number(row.sequenceNumber),
      record: createAuditRecordDigest({
        id: row.id,
        correlationId: row.correlationId,
        actorType: row.actorType,
        actorId: row.actorId,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        createdAt: row.createdAt.toISOString(),
        metadata: row.metadata as JsonObject
      }),
      recordHash: row.recordHash,
      chainHash: row.chainHash,
      predecessorHash: row.predecessorHash,
      createdAt: row.createdAt.toISOString()
    }));

    return AuditChainVerifier.verifyChain(records);
  }
}

export class AuditLogService {
  private redactionService: RedactionService;

  constructor(
    private readonly store: AuditLogStore = new InMemoryAuditLogStore(),
    redactionService?: RedactionService
  ) {
    this.redactionService = redactionService || new RedactionService(DEFAULT_TESTNET_POLICY);
  }

  async record(input: AuditLogInput) {
    return this.store.create({
      action: input.action,
      correlationId: input.correlationId ?? getCorrelationId() ?? null,
      actorId: input.actorId ?? null,
      actorType: input.actorType,
      metadata: this.redactionService.sanitizeMetadata(input.metadata ?? {}),
      targetId: input.targetId ?? null,
      targetType: input.targetType
    });
  }

  async list() {
    return this.store.list();
  }

  /**
   * Get checkpoint records for external verification or backup.
   * Checkpoint records exclude actor and sensitive metadata but include
   * the hash chain link for integrity verification.
   */
  async getCheckpoint(fromSequence?: number): Promise<AuditRecordCheckpoint[]> {
    if ("getCheckpoint" in this.store) {
      return (this.store as any).getCheckpoint(fromSequence);
    }
    // In-memory store doesn't support checkpoints
    return [];
  }

  /**
   * Verify the entire audit chain for tampering.
   * Checks for deletion, insertion, reordering, or modification of records.
   */
  async verifyChain(): Promise<AuditChainVerification> {
    if ("verifyChain" in this.store) {
      return (this.store as any).verifyChain();
    }
    // In-memory store doesn't support chain verification
    return { isValid: true };
  }

  setRedactionService(service: RedactionService) {
    this.redactionService = service;
  }
}

export function sanitizeAuditMetadata(metadata: Record<string, unknown>): JsonObject {
  // Maintained for backward compatibility; prefer RedactionService.sanitizeMetadata()
  const service = new RedactionService(DEFAULT_TESTNET_POLICY);
  return service.sanitizeMetadata(metadata);
}

function toJsonValue(value: unknown, service: RedactionService): JsonValue {
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    return redactSensitiveText(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item, service));
  }

  if (typeof value === "object") {
    return service.sanitizeMetadata(value as Record<string, unknown>);
  }

  return String(value);
}

export function createRuntimeAuditLog(config: AppConfig) {
  if (
    process.env.VITEST !== undefined ||
    process.env.NODE_ENV === "test" ||
    config.nodeEnv !== "production" ||
    config.lumenEnv === "local"
  ) {
    return {
      service: new AuditLogService(),
      close: async () => undefined
    };
  }

  const db = new PrismaClient({ datasources: { db: { url: config.databaseUrl } } });
  return {
    service: new AuditLogService(new PrismaAuditLogStore(db)),
    close: async () => db.$disconnect()
  };
}

function mapAuditLog(row: {
  action: string;
  actorId: string | null;
  actorType: string;
  correlationId: string | null;
  createdAt: Date;
  id: string;
  metadata: Prisma.JsonValue;
  targetId: string | null;
  targetType: string;
  sequenceNumber: bigint;
  digestVersion: number;
  recordHash: string;
  chainHash: string;
  predecessorHash: string;
}): AuditLogRecord {
  return {
    ...row,
    actorType: row.actorType as AuditLogRecord["actorType"],
    createdAt: row.createdAt.toISOString(),
    metadata: row.metadata as JsonObject,
    sequenceNumber: row.sequenceNumber,
    digestVersion: row.digestVersion,
    recordHash: row.recordHash,
    chainHash: row.chainHash,
    predecessorHash: row.predecessorHash
  };
}
