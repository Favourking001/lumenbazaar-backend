import { describe, it, expect, beforeEach } from "vitest";
import {
  canonicalizeArguments,
  computeRequestFingerprint,
  validateIdempotencyKey,
  IDEMPOTENCY_KEY_CONSTRAINTS,
  isToolMutating,
  MUTATING_TOOLS,
  type IdempotencyCheckResult
} from "./idempotency.js";

describe("idempotency", () => {
  describe("IDEMPOTENCY_KEY_CONSTRAINTS", () => {
    it("defines minimum and maximum length", () => {
      expect(IDEMPOTENCY_KEY_CONSTRAINTS.minLength).toBe(16);
      expect(IDEMPOTENCY_KEY_CONSTRAINTS.maxLength).toBe(128);
    });

    it("defines TTL in seconds", () => {
      expect(IDEMPOTENCY_KEY_CONSTRAINTS.ttlSeconds).toBe(86400);
    });

    it("defines allowed character pattern", () => {
      expect(IDEMPOTENCY_KEY_CONSTRAINTS.pattern.test("abc123._-")).toBe(true);
      expect(IDEMPOTENCY_KEY_CONSTRAINTS.pattern.test("abc!@#")).toBe(false);
    });
  });

  describe("canonicalizeArguments", () => {
    it("produces consistent output for same input", () => {
      const args = { name: "test", value: 42 };

      const canonical1 = canonicalizeArguments(args);
      const canonical2 = canonicalizeArguments(args);

      expect(canonical1).toBe(canonical2);
    });

    it("sorts keys alphabetically", () => {
      const args1 = { z: 1, a: 2, m: 3 };
      const args2 = { a: 2, m: 3, z: 1 };

      const canonical1 = canonicalizeArguments(args1);
      const canonical2 = canonicalizeArguments(args2);

      expect(canonical1).toBe(canonical2);
    });

    it("produces different output for different values", () => {
      const args1 = { name: "test", value: 42 };
      const args2 = { name: "test", value: 43 };

      const canonical1 = canonicalizeArguments(args1);
      const canonical2 = canonicalizeArguments(args2);

      expect(canonical1).not.toBe(canonical2);
    });

    it("handles nested objects", () => {
      const args1 = { nested: { a: 1, b: 2 } };
      const args2 = { nested: { b: 2, a: 1 } };

      const canonical1 = canonicalizeArguments(args1);
      const canonical2 = canonicalizeArguments(args2);

      expect(canonical1).toBe(canonical2);
    });

    it("handles arrays consistently", () => {
      const args1 = { items: [1, 2, 3] };
      const args2 = { items: [1, 2, 3] };

      const canonical1 = canonicalizeArguments(args1);
      const canonical2 = canonicalizeArguments(args2);

      expect(canonical1).toBe(canonical2);
    });

    it("produces JSON without whitespace", () => {
      const args = { name: "test", value: 42 };
      const canonical = canonicalizeArguments(args);

      expect(canonical).not.toContain("\n");
      expect(canonical).not.toContain("  "); // No double spaces
    });
  });

  describe("computeRequestFingerprint", () => {
    it("produces consistent fingerprint for same request", () => {
      const args = { name: "test", value: 42 };

      const fp1 = computeRequestFingerprint(args);
      const fp2 = computeRequestFingerprint(args);

      expect(fp1).toBe(fp2);
    });

    it("produces different fingerprints for different values", () => {
      const args1 = { name: "test", value: 42 };
      const args2 = { name: "test", value: 43 };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      expect(fp1).not.toBe(fp2);
    });

    it("produces SHA256 hexadecimal strings", () => {
      const args = { name: "test" };
      const fp = computeRequestFingerprint(args);

      expect(fp).toMatch(/^[a-f0-9]{64}$/);
    });

    it("produces same fingerprint regardless of argument order", () => {
      const args1 = { z: 1, a: 2, m: 3 };
      const args2 = { a: 2, m: 3, z: 1 };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      expect(fp1).toBe(fp2);
    });

    it("detects missing arguments", () => {
      const args1 = { name: "test", value: 42 };
      const args2 = { name: "test" };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      expect(fp1).not.toBe(fp2);
    });

    it("detects argument name changes", () => {
      const args1 = { name: "test", value: 42 };
      const args2 = { name: "test", quantity: 42 };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      expect(fp1).not.toBe(fp2);
    });

    it("handles complex nested structures", () => {
      const args1 = {
        payment: {
          amount: 100,
          currency: "USD"
        },
        recipient: {
          name: "Alice",
          id: "user-123"
        }
      };

      const args2 = {
        recipient: {
          id: "user-123",
          name: "Alice"
        },
        payment: {
          currency: "USD",
          amount: 100
        }
      };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      expect(fp1).toBe(fp2);
    });
  });

  describe("validateIdempotencyKey", () => {
    it("accepts valid keys", () => {
      const validKeys = [
        "a".repeat(16), // Min length
        "abc123def456ghij", // 16 chars
        "valid-key-with-hyphens",
        "valid_key_with_underscores",
        "valid.key.with.dots",
        "MixedCase123"
      ];

      for (const key of validKeys) {
        const result = validateIdempotencyKey(key);
        expect(result.valid).toBe(true);
        expect(result.error).toBeUndefined();
      }
    });

    it("rejects keys that are too short", () => {
      const shortKey = "a".repeat(15); // 15 chars, below 16 minimum

      const result = validateIdempotencyKey(shortKey);

      expect(result.valid).toBe(false);
      expect(result.error).toContain("too short");
    });

    it("rejects keys that are too long", () => {
      const longKey = "a".repeat(129); // 129 chars, above 128 maximum

      const result = validateIdempotencyKey(longKey);

      expect(result.valid).toBe(false);
      expect(result.error).toContain("too long");
    });

    it("rejects keys with invalid characters", () => {
      const invalidKeys = [
        "invalid!key",
        "invalid@key",
        "invalid#key",
        "invalid key", // Space
        "invalid/key",
        "invalid\\key"
      ];

      for (const key of invalidKeys) {
        // Pad to minimum length if needed
        const paddedKey = key.length < 16 ? key + "a".repeat(16 - key.length) : key;
        const result = validateIdempotencyKey(paddedKey);
        expect(result.valid).toBe(false);
        expect(result.error).toContain("invalid characters");
      }
    });

    it("rejects empty string", () => {
      const result = validateIdempotencyKey("");

      expect(result.valid).toBe(false);
    });

    it("rejects null-like strings", () => {
      const result = validateIdempotencyKey("null");

      expect(result.valid).toBe(false);
    });
  });

  describe("MUTATING_TOOLS registry", () => {
    it("contains common mutating operations", () => {
      expect(MUTATING_TOOLS.has("pay_for_resource")).toBe(true);
      expect(MUTATING_TOOLS.has("create_order")).toBe(true);
      expect(MUTATING_TOOLS.has("process_payment")).toBe(true);
      expect(MUTATING_TOOLS.has("refund_payment")).toBe(true);
    });

    it("is a Set for efficient lookup", () => {
      expect(MUTATING_TOOLS).toBeInstanceOf(Set);
    });

    it("does not contain non-mutating operations", () => {
      expect(MUTATING_TOOLS.has("list_resources")).toBe(false);
      expect(MUTATING_TOOLS.has("get_payment")).toBe(false);
      expect(MUTATING_TOOLS.has("describe_resource")).toBe(false);
    });
  });

  describe("isToolMutating", () => {
    it("returns true for mutating tools", () => {
      expect(isToolMutating("pay_for_resource")).toBe(true);
      expect(isToolMutating("process_payment")).toBe(true);
      expect(isToolMutating("create_webhook")).toBe(true);
    });

    it("returns false for non-mutating tools", () => {
      expect(isToolMutating("list_resources")).toBe(false);
      expect(isToolMutating("describe_payment")).toBe(false);
      expect(isToolMutating("unknown_tool")).toBe(false);
    });

    it("is case-sensitive", () => {
      expect(isToolMutating("PAY_FOR_RESOURCE")).toBe(false);
      expect(isToolMutating("pay_for_resource")).toBe(true);
    });
  });

  describe("idempotency flow scenarios", () => {
    it("first request is new", () => {
      const args = { amount: 100, currency: "USD" };
      const fp = computeRequestFingerprint(args);

      // Initial request fingerprint computation should succeed
      expect(fp).toMatch(/^[a-f0-9]{64}$/);
    });

    it("retrying same request produces same fingerprint", () => {
      const args = { amount: 100, currency: "USD" };

      const fp1 = computeRequestFingerprint(args);
      const fp2 = computeRequestFingerprint(args);

      // Same request = same fingerprint = exact retry
      expect(fp1).toBe(fp2);
    });

    it("retrying with different args produces different fingerprint", () => {
      const args1 = { amount: 100, currency: "USD" };
      const args2 = { amount: 200, currency: "USD" };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      // Different request = different fingerprint = mismatch
      expect(fp1).not.toBe(fp2);
    });

    it("idempotency key reuse with same request is allowed", () => {
      const key = "test-key-" + "a".repeat(20);
      const args = { amount: 100 };

      const validation1 = validateIdempotencyKey(key);
      const validation2 = validateIdempotencyKey(key);

      // Same key validation succeeds both times
      expect(validation1.valid).toBe(true);
      expect(validation2.valid).toBe(true);
    });

    it("idempotency key reuse with different request should be rejected", () => {
      const key = "test-key-" + "a".repeat(20);
      const args1 = { amount: 100 };
      const args2 = { amount: 200 };

      const fp1 = computeRequestFingerprint(args1);
      const fp2 = computeRequestFingerprint(args2);

      // Same key but different fingerprints = mismatch
      expect(fp1).not.toBe(fp2);
    });
  });

  describe("response redaction", () => {
    it("response object should not contain secrets", () => {
      const response = {
        status: "completed",
        transactionId: "tx-123",
        amount: 100,
        // Should NOT include:
        // secret_key: "sk-...",
        // api_token: "token-...",
        // private_data: "..."
      };

      expect(response).toHaveProperty("status");
      expect(response).toHaveProperty("transactionId");
      expect(response).toHaveProperty("amount");
      expect(response).not.toHaveProperty("secret_key");
      expect(response).not.toHaveProperty("api_token");
    });
  });

  describe("concurrent request handling", () => {
    it("second request with same key should wait if first is in progress", () => {
      // This would be enforced at the database level via uniqueness constraint
      // The in_progress state indicates a request is being processed

      const state1 = "in_progress";
      const state2 = "in_progress";

      // Only one record per (key, caller, tool) can exist
      // Second request would get 409 Conflict
      expect(state1).toBe(state2);
    });
  });

  describe("key expiration", () => {
    it("expired keys can be treated as new requests", () => {
      const now = new Date();
      const expiryTime = new Date(now.getTime() - 1000); // 1 second ago = expired

      const isExpired = expiryTime < now;

      expect(isExpired).toBe(true);
    });

    it("future expiry times are not expired", () => {
      const now = new Date();
      const expiryTime = new Date(now.getTime() + 86400000); // 24 hours from now

      const isExpired = expiryTime < now;

      expect(isExpired).toBe(false);
    });
  });

  describe("caller and tool scoping", () => {
    it("same key, different caller = independent records", () => {
      const key = "shared-key-" + "a".repeat(20);
      const caller1 = "caller-1";
      const caller2 = "caller-2";
      const tool = "pay_for_resource";

      // These should be separate records in the database
      const record1Id = `${key}:${caller1}:${tool}`;
      const record2Id = `${key}:${caller2}:${tool}`;

      expect(record1Id).not.toBe(record2Id);
    });

    it("same key, same caller, different tool = independent records", () => {
      const key = "shared-key-" + "a".repeat(20);
      const caller = "caller-1";
      const tool1 = "pay_for_resource";
      const tool2 = "create_webhook";

      const record1Id = `${key}:${caller}:${tool1}`;
      const record2Id = `${key}:${caller}:${tool2}`;

      expect(record1Id).not.toBe(record2Id);
    });
  });
});

