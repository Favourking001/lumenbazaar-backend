import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { AuditLogService } from "./audit.js";
import { PrismaAuditLogStore } from "./audit.js";
import {
  AuditChainVerifier,
  createAuditRecordDigest,
  hashAuditRecordDigest,
  type AuditChainVerification
} from "@lumenbazaar/shared";

describe("Audit Hash Chaining Integration", () => {
  let db: PrismaClient;
  let service: AuditLogService;

  beforeEach(async () => {
    // Use test database
    db = new PrismaClient();
    // Clean audit logs before each test
    await db.auditLog.deleteMany({});
    service = new AuditLogService(new PrismaAuditLogStore(db));
  });

  afterEach(async () => {
    await db.$disconnect();
  });

  describe("recording with hash chain", () => {
    it("records first audit log with GENESIS predecessor", async () => {
      await service.record({
        action: "resource.created",
        actorType: "seller",
        actorId: "seller_1",
        targetType: "resource",
        targetId: "res_1",
        metadata: { name: "Test API" }
      });

      const records = await service.list();
      expect(records).toHaveLength(1);
      expect(records[0].sequenceNumber).toBe(BigInt(1));
      expect(records[0].predecessorHash).toBe("GENESIS");
      expect(records[0].recordHash).toBeTruthy();
      expect(records[0].chainHash).toBeTruthy();
    });

    it("chains multiple records with predecessor links", async () => {
      await service.record({
        action: "resource.created",
        actorType: "seller",
        actorId: "seller_1",
        targetType: "resource",
        targetId: "res_1",
        metadata: { name: "API 1" }
      });

      await service.record({
        action: "resource.indexed",
        actorType: "system",
        targetType: "resource",
        targetId: "res_1",
        metadata: { indexed: true }
      });

      await service.record({
        action: "resource.updated",
        actorType: "seller",
        actorId: "seller_1",
        targetType: "resource",
        targetId: "res_1",
        metadata: { name: "API 1 Updated" }
      });

      const records = await service.list();
      expect(records).toHaveLength(3);

      // Check sequence numbers
      expect(records[0].sequenceNumber).toBe(BigInt(1));
      expect(records[1].sequenceNumber).toBe(BigInt(2));
      expect(records[2].sequenceNumber).toBe(BigInt(3));

      // Check chain linking
      expect(records[0].predecessorHash).toBe("GENESIS");
      expect(records[1].predecessorHash).toBe(records[0].chainHash);
      expect(records[2].predecessorHash).toBe(records[1].chainHash);

      // All records should have hashes
      records.forEach((record) => {
        expect(record.recordHash).toHaveLength(64);
        expect(record.chainHash).toHaveLength(64);
      });
    });

    it("creates unique hashes for identical actions at different times", async () => {
      const record1 = await service.record({
        action: "payment.verified",
        actorType: "facilitator",
        targetType: "payment_attempt",
        targetId: "pay_1",
        metadata: { amount: "100" }
      });

      const record2 = await service.record({
        action: "payment.verified",
        actorType: "facilitator",
        targetType: "payment_attempt",
        targetId: "pay_2",
        metadata: { amount: "100" }
      });

      expect(record1.recordHash).not.toBe(record2.recordHash);
      expect(record1.chainHash).not.toBe(record2.chainHash);
    });
  });

  describe("checkpoint generation", () => {
    it("generates checkpoint without sensitive metadata", async () => {
      await service.record({
        action: "payment.settled",
        actorType: "buyer",
        correlationId: "corr_123",
        targetType: "settlement",
        targetId: "settle_1",
        metadata: {
          amount: "100",
          transactionHash: "abc123",
          signature: "secret-sig"
        }
      });

      const checkpoints = await service.getCheckpoint();
      expect(checkpoints).toHaveLength(1);

      const checkpoint = checkpoints[0];
      expect(checkpoint.sequenceNumber).toBe(1);
      expect(checkpoint.recordId).toBeTruthy();
      expect(checkpoint.action).toBe("payment.settled");
      expect(checkpoint.targetType).toBe("settlement");
      expect(checkpoint.recordHash).toBeTruthy();
      expect(checkpoint.predecessorHash).toBe("GENESIS");

      // Verify checkpoint doesn't expose sensitive data
      const checkpointStr = JSON.stringify(checkpoint);
      expect(checkpointStr).not.toContain("corr_123");
      expect(checkpointStr).not.toContain("secret-sig");
    });

    it("gets checkpoint from specific sequence", async () => {
      for (let i = 0; i < 5; i++) {
        await service.record({
          action: `action_${i}`,
          actorType: "system",
          targetType: "resource",
          metadata: {}
        });
      }

      const checkpoints = await service.getCheckpoint(3);
      expect(checkpoints).toHaveLength(3); // Sequences 3, 4, 5
      expect(checkpoints[0].sequenceNumber).toBe(3);
      expect(checkpoints[2].sequenceNumber).toBe(5);
    });
  });

  describe("chain verification", () => {
    it("verifies valid chain", async () => {
      for (let i = 0; i < 5; i++) {
        await service.record({
          action: `action_${i}`,
          actorType: "system",
          targetType: "resource",
          metadata: {}
        });
      }

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(true);
      expect(verification.brokenAt).toBeUndefined();
    });

    it("verifies chain with single record", async () => {
      await service.record({
        action: "resource.created",
        actorType: "seller",
        actorId: "seller_1",
        targetType: "resource",
        targetId: "res_1",
        metadata: {}
      });

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(true);
    });

    it("detects tampering via direct database modification", async () => {
      // Record normal audit logs
      await service.record({
        action: "action_1",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      await service.record({
        action: "action_2",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      // Tamper with the second record's metadata directly
      const records = await db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });
      await db.auditLog.update({
        where: { id: records[1].id },
        data: {
          metadata: { action: "malicious_action" }
        }
      });

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(false);
      expect(verification.brokenAt?.sequenceNumber).toBe(2);
    });

    it("detects deletion of records", async () => {
      // Record three audit logs
      for (let i = 0; i < 3; i++) {
        await service.record({
          action: `action_${i}`,
          actorType: "system",
          targetType: "resource",
          metadata: {}
        });
      }

      // Delete the middle record
      const records = await db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });
      await db.auditLog.delete({ where: { id: records[1].id } });

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(false);
      expect(verification.missingRecords).toBeDefined();
      expect(verification.missingRecords?.[0].gap).toEqual([2, 2]);
    });

    it("detects tampering of predecessor link", async () => {
      await service.record({
        action: "action_1",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      await service.record({
        action: "action_2",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      // Break the chain link
      const records = await db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });
      await db.auditLog.update({
        where: { id: records[1].id },
        data: { predecessorHash: "tampered_hash" }
      });

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(false);
      expect(verification.brokenAt?.sequenceNumber).toBe(2);
    });

    it("detects insertion via reordering", async () => {
      await service.record({
        action: "action_1",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      await service.record({
        action: "action_2",
        actorType: "system",
        targetType: "resource",
        metadata: {}
      });

      // Reorder sequences
      const records = await db.auditLog.findMany({ orderBy: { sequenceNumber: "asc" } });
      await db.auditLog.update({
        where: { id: records[0].id },
        data: { sequenceNumber: BigInt(2) }
      });

      await db.auditLog.update({
        where: { id: records[1].id },
        data: { sequenceNumber: BigInt(1) }
      });

      const verification = await service.verifyChain();
      expect(verification.isValid).toBe(false);
    });
  });

  describe("sensitive data exclusion", () => {
    it("excludes signature and secret fields from record hash", async () => {
      const record = await service.record({
        action: "payment.verified",
        actorType: "facilitator",
        targetType: "payment_attempt",
        targetId: "pay_1",
        metadata: {
          amount: "100",
          signature: "secret-sig-do-not-log",
          apiKey: "secret-key-123",
          network: "stellar:testnet"
        }
      });

      // Create digest with same metadata but different secrets
      const digest = createAuditRecordDigest({
        id: record.id,
        correlationId: record.correlationId,
        actorType: record.actorType,
        actorId: record.actorId,
        action: record.action,
        targetType: record.targetType,
        targetId: record.targetId,
        createdAt: record.createdAt,
        metadata: {
          amount: "100",
          signature: "different-secret",
          apiKey: "different-key",
          network: "stellar:testnet"
        }
      });

      // Hashes should match because sensitive fields are excluded
      const computedHash = hashAuditRecordDigest(digest);
      expect(computedHash).toBe(record.recordHash);
    });
  });

  describe("version tracking", () => {
    it("tracks digest version in records", async () => {
      await service.record({
        action: "resource.created",
        actorType: "seller",
        actorId: "seller_1",
        targetType: "resource",
        targetId: "res_1",
        metadata: {}
      });

      const records = await service.list();
      expect(records[0].digestVersion).toBe(1);
    });
  });
});
