import { createHash } from "node:crypto";
import type { JsonObject } from "../index.js";

/**
 * Canonicalization version. Increment when changing the digest format to maintain
 * deterministic verification across versions.
 */
export const AUDIT_DIGEST_VERSION = 1;

/**
 * Canonical representation of an audit record for hash chaining.
 * Excludes sensitive fields and maintains deterministic ordering.
 */
export type AuditRecordDigest = {
  version: typeof AUDIT_DIGEST_VERSION;
  id: string;
  correlationId: string | null;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: string;
  metadata: JsonObject;
};

/**
 * Redacted audit digest for external communication. Excludes fields that may
 * contain user data or be sensitive in context of external verification.
 */
export type AuditRecordCheckpoint = {
  version: typeof AUDIT_DIGEST_VERSION;
  sequenceNumber: number;
  recordId: string;
  recordHash: string;
  predecessorHash: string;
  createdAt: string;
  action: string;
  targetType: string;
};

/**
 * Verification result when checking hash chain integrity.
 */
export type AuditChainVerification = {
  isValid: boolean;
  brokenAt?: {
    recordId: string;
    sequenceNumber: number;
    expectedHash: string;
    actualHash: string;
  };
  missingRecords?: {
    gap: [number, number]; // [from, to] inclusive
    reason: "deletion" | "unknown";
  }[];
  versionGap?: {
    before: number;
    after: number;
  };
};

/**
 * Sensitive fields excluded from the audit digest before hashing.
 * These may be present in metadata but should not affect chain integrity.
 */
const REDACTED_FIELDS = new Set([
  "signature",
  "signatureHash",
  "usageHash",
  "paymentHash",
  "idempotencyKey",
  "secretKey",
  "privateKey",
  "seedPhrase",
  "mnemonic",
  "credential",
  "token",
  "password",
  "secret",
  "apiKey",
  "signingSecret",
  "signingKey",
  "authToken",
  "bearerToken",
  "refreshToken",
  "accessToken",
  "jwt",
  "jti",
  "nonce",
  "proof"
]);

/**
 * Canonicalize metadata by redacting sensitive fields and sorting keys.
 * Returns a copy with sensitive values removed, maintaining structure.
 */
function canonicalizeMetadata(metadata: JsonObject): JsonObject {
  const result: JsonObject = {};

  // Sort keys for deterministic order
  const keys = Object.keys(metadata).sort();

  for (const key of keys) {
    const lowerKey = key.toLowerCase();
    if (REDACTED_FIELDS.has(lowerKey) || REDACTED_FIELDS.has(key)) {
      // Skip sensitive fields entirely
      continue;
    }

    const value = metadata[key];

    if (value === null || typeof value === "boolean" || typeof value === "number") {
      result[key] = value;
    } else if (typeof value === "string") {
      result[key] = value;
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) =>
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? canonicalizeMetadata(item as JsonObject)
          : item
      );
    } else if (typeof value === "object") {
      result[key] = canonicalizeMetadata(value as JsonObject);
    }
  }

  return result;
}

/**
 * Create a canonical digest of an audit record for hashing.
 * This digest is deterministic and version-independent for verification.
 */
export function createAuditRecordDigest(record: {
  id: string;
  correlationId: string | null;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  createdAt: string;
  metadata: JsonObject;
}): AuditRecordDigest {
  return {
    version: AUDIT_DIGEST_VERSION,
    id: record.id,
    correlationId: record.correlationId,
    actorType: record.actorType,
    actorId: record.actorId,
    action: record.action,
    targetType: record.targetType,
    targetId: record.targetId,
    createdAt: record.createdAt,
    metadata: canonicalizeMetadata(record.metadata)
  };
}

/**
 * Compute SHA-256 hash of an audit record digest.
 * Uses canonical JSON serialization for deterministic output.
 */
export function hashAuditRecordDigest(digest: AuditRecordDigest): string {
  const canonical = JSON.stringify(digest);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Compute the hash chain link for an audit record.
 * Chains the current record hash with its predecessor to detect insertion/deletion/reordering.
 */
export function computeAuditChainHash(
  recordHash: string,
  predecessorHash: string,
  sequenceNumber: number
): string {
  const link = {
    record: recordHash,
    predecessor: predecessorHash,
    sequence: sequenceNumber
  };
  const canonical = JSON.stringify(link);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Verify a single record's position in the chain.
 */
export function verifyAuditChainLink(
  record: AuditRecordDigest,
  recordHash: string,
  chainHash: string,
  predecessorHash: string,
  sequenceNumber: number
): boolean {
  const computedRecordHash = hashAuditRecordDigest(record);
  const computedChainHash = computeAuditChainHash(
    computedRecordHash,
    predecessorHash,
    sequenceNumber
  );

  return recordHash === computedRecordHash && chainHash === computedChainHash;
}

/**
 * Create a checkpoint record for external verification.
 * Redacts non-essential fields to reduce storage and external data exposure.
 */
export function createAuditCheckpoint(
  sequenceNumber: number,
  record: AuditRecordDigest,
  recordHash: string,
  predecessorHash: string,
  createdAt: string
): AuditRecordCheckpoint {
  return {
    version: AUDIT_DIGEST_VERSION,
    sequenceNumber,
    recordId: record.id,
    recordHash,
    predecessorHash,
    createdAt,
    action: record.action,
    targetType: record.targetType
  };
}
