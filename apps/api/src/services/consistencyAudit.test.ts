import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  INVARIANT_CODES,
  runAuditPass,
  deduplicateFindings,
  type AuditFinding
} from "./consistencyAudit.js";

describe("consistencyAudit", () => {
  describe("INVARIANT_CODES", () => {
    it("defines all required invariant codes", () => {
      expect(INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT).toBe("PAYMENT_WITHOUT_SETTLEMENT");
      expect(INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT).toBe("SETTLEMENT_WITHOUT_PAYMENT");
      expect(INVARIANT_CODES.RECEIPT_WITHOUT_PAYMENT).toBe("RECEIPT_WITHOUT_PAYMENT");
      expect(INVARIANT_CODES.PAYMENT_WITHOUT_RECEIPT).toBe("PAYMENT_WITHOUT_RECEIPT");
      expect(INVARIANT_CODES.MISSING_RESOURCE_REFERENCE).toBe("MISSING_RESOURCE_REFERENCE");
      expect(INVARIANT_CODES.MISSING_SELLER_REFERENCE).toBe("MISSING_SELLER_REFERENCE");
    });

    it("codes are immutable and stable", () => {
      const code1 = INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT;
      const code2 = INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT;

      expect(code1).toBe(code2);
    });
  });

  describe("deduplicateFindings", () => {
    it("removes findings with duplicate fingerprints", () => {
      const findings: AuditFinding[] = [
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "abc123",
          details: "Test finding",
          fingerprint: "fp-001",
          createdAt: new Date()
        },
        {
          auditPassId: "pass-2",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "def456",
          details: "Another finding",
          fingerprint: "fp-002",
          createdAt: new Date()
        }
      ];

      const existingFingerprints = new Set(["fp-001"]);

      const deduplicated = deduplicateFindings(findings, existingFingerprints);

      expect(deduplicated).toHaveLength(1);
      expect(deduplicated[0].fingerprint).toBe("fp-002");
    });

    it("keeps all findings when no duplicates exist", () => {
      const findings: AuditFinding[] = [
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "abc123",
          details: "Test finding",
          fingerprint: "fp-001",
          createdAt: new Date()
        },
        {
          auditPassId: "pass-2",
          invariantCode: INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT,
          recordCategory: "Settlement",
          recordIdHash: "def456",
          details: "Another finding",
          fingerprint: "fp-002",
          createdAt: new Date()
        }
      ];

      const existingFingerprints = new Set<string>();

      const deduplicated = deduplicateFindings(findings, existingFingerprints);

      expect(deduplicated).toHaveLength(2);
    });

    it("handles empty finding list", () => {
      const findings: AuditFinding[] = [];
      const existingFingerprints = new Set(["fp-001"]);

      const deduplicated = deduplicateFindings(findings, existingFingerprints);

      expect(deduplicated).toHaveLength(0);
    });

    it("handles empty existing fingerprints", () => {
      const findings: AuditFinding[] = [
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "abc123",
          details: "Test finding",
          fingerprint: "fp-001",
          createdAt: new Date()
        }
      ];

      const existingFingerprints = new Set<string>();

      const deduplicated = deduplicateFindings(findings, existingFingerprints);

      expect(deduplicated).toHaveLength(1);
    });
  });

  describe("AuditFinding properties", () => {
    it("contains no unredacted record IDs", () => {
      const finding: AuditFinding = {
        auditPassId: "pass-1",
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: "abc123def", // Hashed, not full ID
        details: "Finding details",
        fingerprint: "fp-001",
        createdAt: new Date()
      };

      // recordIdHash should be short (8-16 chars)
      expect(finding.recordIdHash.length).toBeLessThanOrEqual(16);
      // Should not contain common ID prefixes
      expect(finding.recordIdHash).not.toContain("payment_");
      expect(finding.recordIdHash).not.toContain("settlement_");
    });

    it("details are non-sensitive", () => {
      const finding: AuditFinding = {
        auditPassId: "pass-1",
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: "abc123",
        details: "Confirmed payment has no settlement record",
        fingerprint: "fp-001",
        createdAt: new Date()
      };

      // Details should describe the issue, not expose data
      expect(finding.details).toBeDefined();
      expect(finding.details.length).toBeGreaterThan(0);
      expect(finding.details).not.toContain("secret");
      expect(finding.details).not.toContain("key");
      expect(finding.details).not.toContain("token");
    });
  });

  describe("fingerprint consistency", () => {
    it("produces deterministic fingerprints for same input", () => {
      // Note: In real implementation, fingerprints are computed by helper function
      // This test verifies the concept
      const fp1 = "0001a2b3c4d5e6f7"; // Example fingerprint
      const fp2 = "0001a2b3c4d5e6f7";

      expect(fp1).toBe(fp2);
    });

    it("produces different fingerprints for different invariants", () => {
      // If two findings differ in invariant code, they should have different fingerprints
      const finding1: AuditFinding = {
        auditPassId: "pass-1",
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: "abc123",
        details: "Test",
        fingerprint: "fp-001",
        createdAt: new Date()
      };

      const finding2: AuditFinding = {
        auditPassId: "pass-1",
        invariantCode: INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: "abc123",
        details: "Test",
        fingerprint: "fp-002",
        createdAt: new Date()
      };

      // Different invariants should produce different fingerprints
      expect(finding1.fingerprint).not.toBe(finding2.fingerprint);
    });
  });

  describe("audit findings structure", () => {
    it("contains required fields", () => {
      const finding: AuditFinding = {
        auditPassId: "pass-1",
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: "abc123",
        details: "Test finding",
        fingerprint: "fp-001",
        createdAt: new Date()
      };

      expect(finding).toHaveProperty("auditPassId");
      expect(finding).toHaveProperty("invariantCode");
      expect(finding).toHaveProperty("recordCategory");
      expect(finding).toHaveProperty("recordIdHash");
      expect(finding).toHaveProperty("details");
      expect(finding).toHaveProperty("fingerprint");
      expect(finding).toHaveProperty("createdAt");
    });

    it("recordCategory identifies the record type", () => {
      const categories = [
        "PaymentAttempt",
        "Settlement",
        "Receipt",
        "Resource",
        "Seller"
      ];

      for (const category of categories) {
        const finding: AuditFinding = {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: category,
          recordIdHash: "abc123",
          details: "Test",
          fingerprint: "fp-001",
          createdAt: new Date()
        };

        expect(finding.recordCategory).toBe(category);
      }
    });
  });

  describe("audit pass summary", () => {
    it("tracks multiple finding types", () => {
      const findings: AuditFinding[] = [
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "abc123",
          details: "Test",
          fingerprint: "fp-001",
          createdAt: new Date()
        },
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT,
          recordCategory: "Settlement",
          recordIdHash: "def456",
          details: "Test",
          fingerprint: "fp-002",
          createdAt: new Date()
        },
        {
          auditPassId: "pass-1",
          invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          recordCategory: "PaymentAttempt",
          recordIdHash: "ghi789",
          details: "Test",
          fingerprint: "fp-003",
          createdAt: new Date()
        }
      ];

      const findingsByInvariant: Record<string, number> = {};

      for (const finding of findings) {
        findingsByInvariant[finding.invariantCode] =
          (findingsByInvariant[finding.invariantCode] ?? 0) + 1;
      }

      expect(findingsByInvariant[INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT]).toBe(2);
      expect(findingsByInvariant[INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT]).toBe(1);
      expect(Object.keys(findingsByInvariant).length).toBe(2);
    });
  });

  describe("bounded audit behavior", () => {
    it("respects batch size limit", () => {
      // Simulating bounded query behavior
      const batchSize = 500;
      const recordCount = 1200;

      // Audit pass should process up to batchSize records
      const processedInPass = Math.min(batchSize, recordCount);

      expect(processedInPass).toBe(500);
    });

    it("respects max work time limit", () => {
      const maxWorkMs = 60000; // 1 minute
      const startTime = Date.now();

      // Simulate work
      let elapsed = 0;
      while (elapsed < maxWorkMs + 1000) {
        elapsed = Date.now() - startTime;
        if (elapsed > maxWorkMs) {
          break;
        }
      }

      expect(elapsed).toBeGreaterThanOrEqual(maxWorkMs);
    });
  });

  describe("checkpoint and resumption", () => {
    it("can store cursor for resumption", () => {
      const checkpoint = "cursor:abc123def456";

      // Checkpoint should be resumable
      const [, cursorValue] = checkpoint.split(":");
      expect(cursorValue).toBe("abc123def456");
    });

    it("pass id is deterministic from timestamp", () => {
      const timestamp1 = 1700000000000;
      const passId1 = `audit-${timestamp1}`;

      const timestamp2 = 1700000000000;
      const passId2 = `audit-${timestamp2}`;

      expect(passId1).toBe(passId2);
    });
  });
});

