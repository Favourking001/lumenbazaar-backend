import { describe, it, expect } from "vitest";
import { AuditChainVerifier, type StoredAuditChainRecord } from "./auditChainVerification.js";
import {
  createAuditRecordDigest,
  hashAuditRecordDigest,
  computeAuditChainHash,
  AUDIT_DIGEST_VERSION,
  type AuditRecordDigest
} from "./auditDigest.js";

describe("AuditChainVerifier", () => {
  function createTestRecord(
    id: string,
    sequence: number,
    action: string,
    predecessorHash: string
  ): StoredAuditChainRecord {
    const digest: AuditRecordDigest = {
      version: AUDIT_DIGEST_VERSION,
      id,
      correlationId: null,
      actorType: "system",
      actorId: null,
      action,
      targetType: "resource",
      targetId: `res_${sequence}`,
      createdAt: `2025-01-01T00:00:${String(sequence).padStart(2, "0")}Z`,
      metadata: { order: sequence }
    };

    const recordHash = hashAuditRecordDigest(digest);
    const chainHash = computeAuditChainHash(recordHash, predecessorHash, sequence);

    return {
      sequenceNumber: sequence,
      record: digest,
      recordHash,
      chainHash,
      predecessorHash,
      createdAt: digest.createdAt
    };
  }

  describe("verifyChain", () => {
    it("validates an empty chain", () => {
      const result = AuditChainVerifier.verifyChain([]);
      expect(result.isValid).toBe(true);
    });

    it("validates a single genesis record", () => {
      const record = createTestRecord("audit_1", 1, "created", "GENESIS");
      const result = AuditChainVerifier.verifyChain([record]);

      expect(result.isValid).toBe(true);
    });

    it("validates a chain of three records", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);
      const record3 = createTestRecord("audit_3", 3, "finalized", record2.chainHash);

      const result = AuditChainVerifier.verifyChain([record1, record2, record3]);
      expect(result.isValid).toBe(true);
    });

    it("detects tampering of record content", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);

      // Tamper with record2's data
      const tamperedRecord2: StoredAuditChainRecord = {
        ...record2,
        record: {
          ...record2.record,
          action: "malicious_action" // Changed action
        }
      };

      const result = AuditChainVerifier.verifyChain([record1, tamperedRecord2]);
      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(2);
      expect(result.brokenAt?.reason).toBeUndefined(); // Hash mismatch, not chain link
    });

    it("detects deletion of records (gap in sequence)", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record3 = createTestRecord("audit_3", 3, "finalized", "some_hash");

      const result = AuditChainVerifier.verifyChain([record1, record3]);
      expect(result.isValid).toBe(false);
      expect(result.missingRecords).toBeDefined();
      expect(result.missingRecords?.[0].gap).toEqual([2, 2]);
      expect(result.missingRecords?.[0].reason).toBe("deletion");
    });

    it("detects insertion of records with wrong sequence", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);
      // Insert a record with skipped sequence (3 is missing)
      const record4 = createTestRecord("audit_4", 4, "finalized", record2.chainHash);

      const result = AuditChainVerifier.verifyChain([record1, record2, record4]);
      expect(result.isValid).toBe(false);
      expect(result.missingRecords?.[0].gap).toEqual([3, 3]);
    });

    it("detects reordering of records", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);
      const record3 = createTestRecord("audit_3", 3, "finalized", record2.chainHash);

      // Reorder: present as [1, 3, 2]
      const result = AuditChainVerifier.verifyChain([record1, record3, record2]);
      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(3); // Record3 at position 2 breaks
    });

    it("detects broken chain link (modified predecessor reference)", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);
      const record3 = createTestRecord("audit_3", 3, "finalized", record2.chainHash);

      // Tamper with record3's predecessor link
      const tamperedRecord3: StoredAuditChainRecord = {
        ...record3,
        predecessorHash: "wrong_predecessor"
      };

      const result = AuditChainVerifier.verifyChain([record1, record2, tamperedRecord3]);
      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(3);
    });

    it("detects multiple deletions", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record5 = createTestRecord("audit_5", 5, "finalized", "some_hash");

      const result = AuditChainVerifier.verifyChain([record1, record5]);
      expect(result.isValid).toBe(false);
      expect(result.missingRecords?.[0].gap).toEqual([2, 4]);
    });

    it("rejects non-genesis at sequence 1", () => {
      const record = createTestRecord("audit_1", 1, "created", "not-genesis");
      const result = AuditChainVerifier.verifyChain([record]);

      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(1);
      expect(result.brokenAt?.expectedHash).toBe("GENESIS");
    });

    it("detects wrong starting sequence number", () => {
      const record = createTestRecord("audit_1", 2, "created", "GENESIS");
      const result = AuditChainVerifier.verifyChain([record]);

      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(2);
    });

    it("validates long chains correctly", () => {
      const records: StoredAuditChainRecord[] = [];
      let previousHash = "GENESIS";

      for (let i = 1; i <= 100; i++) {
        const record = createTestRecord(`audit_${i}`, i, `action_${i}`, previousHash);
        records.push(record);
        previousHash = record.chainHash;
      }

      const result = AuditChainVerifier.verifyChain(records);
      expect(result.isValid).toBe(true);
    });

    it("detects tampering in the middle of a long chain", () => {
      const records: StoredAuditChainRecord[] = [];
      let previousHash = "GENESIS";

      for (let i = 1; i <= 100; i++) {
        const record = createTestRecord(`audit_${i}`, i, `action_${i}`, previousHash);
        records.push(record);
        previousHash = record.chainHash;
      }

      // Tamper with record at position 50
      records[49] = {
        ...records[49],
        record: {
          ...records[49].record,
          metadata: { order: 999 } // Changed metadata
        }
      };

      const result = AuditChainVerifier.verifyChain(records);
      expect(result.isValid).toBe(false);
      expect(result.brokenAt?.sequenceNumber).toBe(50);
    });
  });

  describe("verifyRecordPresence", () => {
    it("verifies a record was at a specific position in chain", () => {
      const record1 = createTestRecord("audit_1", 1, "created", "GENESIS");
      const record2 = createTestRecord("audit_2", 2, "updated", record1.chainHash);

      const isValid = AuditChainVerifier.verifyRecordPresence(record2, record1.chainHash);
      expect(isValid).toBe(true);
    });

    it("rejects record with wrong predecessor", () => {
      const record = createTestRecord("audit_2", 2, "updated", "wrong_predecessor");
      const isValid = AuditChainVerifier.verifyRecordPresence(record, "correct_predecessor");

      expect(isValid).toBe(false);
    });
  });
});
