import { describe, it, expect } from "vitest";
import {
  createAuditRecordDigest,
  hashAuditRecordDigest,
  computeAuditChainHash,
  createAuditCheckpoint,
  AUDIT_DIGEST_VERSION,
  type AuditRecordDigest
} from "./auditDigest.js";

describe("auditDigest", () => {
  describe("createAuditRecordDigest", () => {
    it("creates a deterministic digest from a record", () => {
      const record = {
        id: "audit_1",
        correlationId: "corr_123",
        actorType: "seller",
        actorId: "seller_1",
        action: "resource.created",
        targetType: "resource",
        targetId: "res_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: {
          name: "Test API",
          network: "stellar:testnet"
        }
      };

      const digest1 = createAuditRecordDigest(record);
      const digest2 = createAuditRecordDigest(record);

      expect(digest1).toEqual(digest2);
      expect(digest1.version).toBe(AUDIT_DIGEST_VERSION);
      expect(digest1.id).toBe("audit_1");
    });

    it("excludes sensitive metadata fields from digest", () => {
      const recordWithSecret = {
        id: "audit_1",
        correlationId: "corr_123",
        actorType: "seller",
        actorId: "seller_1",
        action: "payment.verified",
        targetType: "payment_attempt",
        targetId: "pay_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: {
          network: "stellar:testnet",
          signature: "super-secret-sig",
          amount: "100",
          apiKey: "secret-key-123"
        }
      };

      const digest = createAuditRecordDigest(recordWithSecret);
      const digestStr = JSON.stringify(digest);

      expect(digestStr).not.toContain("super-secret-sig");
      expect(digestStr).not.toContain("secret-key-123");
      expect(digestStr).toContain("stellar:testnet");
      expect(digestStr).toContain("100");
    });

    it("sorts metadata keys for deterministic ordering", () => {
      const record1 = {
        id: "audit_1",
        correlationId: null,
        actorType: "system",
        actorId: null,
        action: "resource.indexed",
        targetType: "resource",
        targetId: "res_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: {
          z_field: "last",
          a_field: "first",
          m_field: "middle"
        }
      };

      const record2 = {
        ...record1,
        metadata: {
          m_field: "middle",
          z_field: "last",
          a_field: "first"
        }
      };

      const digest1 = createAuditRecordDigest(record1);
      const digest2 = createAuditRecordDigest(record2);

      expect(hashAuditRecordDigest(digest1)).toBe(hashAuditRecordDigest(digest2));
    });

    it("handles nested metadata objects", () => {
      const record = {
        id: "audit_1",
        correlationId: null,
        actorType: "buyer",
        actorId: null,
        action: "payment.settled",
        targetType: "settlement",
        targetId: "settle_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: {
          network: "stellar:testnet",
          details: {
            transactionHash: "abc123",
            ledger: 42,
            secret: "do-not-log"
          }
        }
      };

      const digest = createAuditRecordDigest(record);
      const digestStr = JSON.stringify(digest);

      expect(digestStr).toContain("abc123");
      expect(digestStr).toContain("42");
      expect(digestStr).not.toContain("do-not-log");
    });
  });

  describe("hashAuditRecordDigest", () => {
    it("produces consistent SHA-256 hashes", () => {
      const digest: AuditRecordDigest = {
        version: AUDIT_DIGEST_VERSION,
        id: "audit_1",
        correlationId: "corr_123",
        actorType: "seller",
        actorId: "seller_1",
        action: "resource.created",
        targetType: "resource",
        targetId: "res_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: { name: "Test API" }
      };

      const hash1 = hashAuditRecordDigest(digest);
      const hash2 = hashAuditRecordDigest(digest);

      expect(hash1).toBe(hash2);
      expect(hash1).toHaveLength(64); // SHA-256 hex length
      expect(/^[a-f0-9]{64}$/.test(hash1)).toBe(true);
    });

    it("produces different hashes for different records", () => {
      const digest1: AuditRecordDigest = {
        version: AUDIT_DIGEST_VERSION,
        id: "audit_1",
        correlationId: null,
        actorType: "seller",
        actorId: null,
        action: "resource.created",
        targetType: "resource",
        targetId: "res_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: { name: "API 1" }
      };

      const digest2: AuditRecordDigest = {
        ...digest1,
        metadata: { name: "API 2" }
      };

      expect(hashAuditRecordDigest(digest1)).not.toBe(hashAuditRecordDigest(digest2));
    });
  });

  describe("computeAuditChainHash", () => {
    it("creates chain hash from record and predecessor", () => {
      const recordHash = "abc123def456";
      const predecessorHash = "GENESIS";
      const sequenceNumber = 1;

      const chainHash = computeAuditChainHash(recordHash, predecessorHash, sequenceNumber);

      expect(chainHash).toHaveLength(64);
      expect(/^[a-f0-9]{64}$/.test(chainHash)).toBe(true);
    });

    it("produces different chain hashes for different sequences", () => {
      const recordHash = "abc123def456";
      const predecessorHash = "parent_hash";

      const hash1 = computeAuditChainHash(recordHash, predecessorHash, 1);
      const hash2 = computeAuditChainHash(recordHash, predecessorHash, 2);

      expect(hash1).not.toBe(hash2);
    });

    it("produces different chain hashes for different predecessors", () => {
      const recordHash = "abc123def456";
      const sequence = 5;

      const hash1 = computeAuditChainHash(recordHash, "parent1", sequence);
      const hash2 = computeAuditChainHash(recordHash, "parent2", sequence);

      expect(hash1).not.toBe(hash2);
    });

    it("is deterministic", () => {
      const recordHash = "abc123def456";
      const predecessorHash = "parent_hash";
      const sequence = 42;

      const hash1 = computeAuditChainHash(recordHash, predecessorHash, sequence);
      const hash2 = computeAuditChainHash(recordHash, predecessorHash, sequence);

      expect(hash1).toBe(hash2);
    });
  });

  describe("createAuditCheckpoint", () => {
    it("creates a checkpoint without sensitive metadata", () => {
      const digest: AuditRecordDigest = {
        version: AUDIT_DIGEST_VERSION,
        id: "audit_1",
        correlationId: "corr_123",
        actorType: "seller",
        actorId: "seller_1",
        action: "payment.verified",
        targetType: "payment",
        targetId: "pay_1",
        createdAt: "2025-01-01T00:00:00Z",
        metadata: {
          amount: "100",
          secret: "should-be-excluded"
        }
      };

      const recordHash = "hash_123";
      const predecessorHash = "GENESIS";
      const checkpointTime = "2025-01-01T00:00:00Z";

      const checkpoint = createAuditCheckpoint(1, digest, recordHash, predecessorHash, checkpointTime);

      expect(checkpoint).toEqual({
        version: AUDIT_DIGEST_VERSION,
        sequenceNumber: 1,
        recordId: "audit_1",
        recordHash: "hash_123",
        predecessorHash: "GENESIS",
        createdAt: checkpointTime,
        action: "payment.verified",
        targetType: "payment"
      });

      // Ensure sensitive fields are not in checkpoint
      const checkpointStr = JSON.stringify(checkpoint);
      expect(checkpointStr).not.toContain("seller_1");
      expect(checkpointStr).not.toContain("corr_123");
    });
  });
});
