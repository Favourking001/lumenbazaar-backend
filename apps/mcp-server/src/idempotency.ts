import { createHash } from "crypto";
import { type PrismaClient } from "@prisma/client";
import { logger } from "@lumenbazaar/shared";

/**
 * Idempotency key validation and format constraints.
 */
export const IDEMPOTENCY_KEY_CONSTRAINTS = {
  minLength: 16,
  maxLength: 128,
  pattern: /^[a-zA-Z0-9._-]+$/, // Alphanumeric, dots, hyphens, underscores
  ttlSeconds: 86400 // 24 hours
};

/**
 * Request state for idempotent mutations.
 */
export type RequestState = "in_progress" | "completed" | "failed" | "expired";

/**
 * Idempotency record persisted in the database.
 */
export interface IdempotencyRecord {
  id: string;
  idempotencyKey: string;
  callerId: string; // Authenticated caller
  toolName: string;
  requestFingerprint: string; // Hash of canonicalized request
  state: RequestState;
  terminalResponse?: unknown; // Safe response for exact retries
  createdAt: Date;
  expiresAt: Date;
  updatedAt: Date;
}

/**
 * Result of idempotency check.
 */
export interface IdempotencyCheckResult {
  isNewRequest: boolean;
  isExactRetry: boolean;
  isMismatchedRetry: boolean;
  record?: IdempotencyRecord;
  error?: {
    code: string;
    message: string;
  };
}

/**
 * Canonicalize tool arguments for consistent fingerprinting.
 * Order keys, convert to JSON, normalize whitespace.
 */
export function canonicalizeArguments(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  const canonical = keys.reduce(
    (acc, key) => {
      acc[key] = args[key];
      return acc;
    },
    {} as Record<string, unknown>
  );

  return JSON.stringify(canonical, null, 0); // No whitespace
}

/**
 * Compute deterministic fingerprint (SHA256) of request arguments.
 * Same arguments (in any order) always produce the same fingerprint.
 */
export function computeRequestFingerprint(args: Record<string, unknown>): string {
  const canonical = canonicalizeArguments(args);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Validate idempotency key format and constraints.
 */
export function validateIdempotencyKey(key: string): {
  valid: boolean;
  error?: string;
} {
  if (key.length < IDEMPOTENCY_KEY_CONSTRAINTS.minLength) {
    return { valid: false, error: "Idempotency key too short" };
  }

  if (key.length > IDEMPOTENCY_KEY_CONSTRAINTS.maxLength) {
    return { valid: false, error: "Idempotency key too long" };
  }

  if (!IDEMPOTENCY_KEY_CONSTRAINTS.pattern.test(key)) {
    return { valid: false, error: "Idempotency key contains invalid characters" };
  }

  return { valid: true };
}

/**
 * Check if a request with the given idempotency key has been processed.
 * Handles exact retries, mismatched retries, and new requests.
 */
export async function checkIdempotency(
  prisma: PrismaClient,
  idempotencyKey: string,
  callerId: string,
  toolName: string,
  requestFingerprint: string
): Promise<IdempotencyCheckResult> {
  // Validate key format first
  const validation = validateIdempotencyKey(idempotencyKey);
  if (!validation.valid) {
    return {
      isNewRequest: false,
      isExactRetry: false,
      isMismatchedRetry: false,
      error: {
        code: "INVALID_IDEMPOTENCY_KEY",
        message: validation.error ?? "Invalid idempotency key"
      }
    };
  }

  try {
    // Look up existing record (scoped to caller + tool + key)
    const existing = await prisma.idempotencyRecord.findFirst({
      where: {
        idempotencyKey,
        callerId,
        toolName
      }
    });

    if (!existing) {
      // New request
      return {
        isNewRequest: true,
        isExactRetry: false,
        isMismatchedRetry: false
      };
    }

    // Check if key is expired
    if (existing.expiresAt < new Date()) {
      return {
        isNewRequest: true,
        isExactRetry: false,
        isMismatchedRetry: false,
        record: existing
      };
    }

    // Check if request fingerprint matches
    if (existing.requestFingerprint === requestFingerprint) {
      // Exact retry: same key, same request
      if (existing.state === "completed") {
        return {
          isNewRequest: false,
          isExactRetry: true,
          isMismatchedRetry: false,
          record: existing
        };
      }

      // Still in progress: return 409 Conflict
      if (existing.state === "in_progress") {
        return {
          isNewRequest: false,
          isExactRetry: false,
          isMismatchedRetry: false,
          error: {
            code: "REQUEST_IN_PROGRESS",
            message: "Request with this idempotency key is still in progress"
          }
        };
      }

      // Failed or expired
      if (existing.state === "failed" || existing.state === "expired") {
        return {
          isNewRequest: true,
          isExactRetry: false,
          isMismatchedRetry: false,
          record: existing
        };
      }
    } else {
      // Mismatched retry: same key, different request
      return {
        isNewRequest: false,
        isExactRetry: false,
        isMismatchedRetry: true,
        error: {
          code: "IDEMPOTENCY_KEY_REUSE_MISMATCH",
          message: "Idempotency key reused with different request arguments"
        }
      };
    }

    return {
      isNewRequest: true,
      isExactRetry: false,
      isMismatchedRetry: false,
      record: existing
    };
  } catch (error) {
    logger.error(
      { error: (error as Error).message, callerId, toolName },
      "Error checking idempotency"
    );
    throw error;
  }
}

/**
 * Record the start of a new request.
 * Uses database-level uniqueness to handle concurrency.
 */
export async function recordRequestInProgress(
  prisma: PrismaClient,
  idempotencyKey: string,
  callerId: string,
  toolName: string,
  requestFingerprint: string
): Promise<IdempotencyRecord> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_KEY_CONSTRAINTS.ttlSeconds * 1000);

  try {
    const record = await prisma.idempotencyRecord.create({
      data: {
        idempotencyKey,
        callerId,
        toolName,
        requestFingerprint,
        state: "in_progress",
        expiresAt
      }
    });

    return record;
  } catch (error) {
    // Handle uniqueness constraint violation (concurrent duplicate)
    if ((error as any).code === "P2002") {
      // Constraint violation: key + caller + tool already exists
      // Return error so caller knows to wait or retry
      throw new Error("CONCURRENT_DUPLICATE_REQUEST");
    }
    throw error;
  }
}

/**
 * Update request to completed with terminal response.
 * Response should be redacted (no secrets/keys/tokens).
 */
export async function recordRequestCompleted(
  prisma: PrismaClient,
  idempotencyKey: string,
  callerId: string,
  toolName: string,
  terminalResponse: unknown
): Promise<void> {
  try {
    await prisma.idempotencyRecord.update({
      where: {
        idempotencyKey_callerId_toolName: {
          idempotencyKey,
          callerId,
          toolName
        }
      },
      data: {
        state: "completed",
        terminalResponse: terminalResponse as any, // Store safe response
        updatedAt: new Date()
      }
    });
  } catch (error) {
    logger.error(
      { error: (error as Error).message, callerId, toolName },
      "Error recording completed request"
    );
    throw error;
  }
}

/**
 * Update request to failed.
 * Does not store failure details to avoid leaking information.
 */
export async function recordRequestFailed(
  prisma: PrismaClient,
  idempotencyKey: string,
  callerId: string,
  toolName: string
): Promise<void> {
  try {
    await prisma.idempotencyRecord.update({
      where: {
        idempotencyKey_callerId_toolName: {
          idempotencyKey,
          callerId,
          toolName
        }
      },
      data: {
        state: "failed",
        updatedAt: new Date()
      }
    });
  } catch (error) {
    logger.error(
      { error: (error as Error).message, callerId, toolName },
      "Error recording failed request"
    );
  }
}

/**
 * Clean up expired idempotency records.
 * Run periodically to maintain bounded storage.
 */
export async function cleanupExpiredRecords(prisma: PrismaClient): Promise<number> {
  try {
    const result = await prisma.idempotencyRecord.deleteMany({
      where: {
        expiresAt: {
          lt: new Date()
        }
      }
    });

    logger.info({ deletedCount: result.count }, "Cleaned up expired idempotency records");
    return result.count;
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Error cleaning up expired idempotency records"
    );
    throw error;
  }
}

/**
 * Declare which MCP tools are mutating and require idempotency keys.
 * This is the registry of tools that need idempotent handling.
 */
export const MUTATING_TOOLS = new Set([
  "pay_for_resource",
  "create_order",
  "process_payment",
  "refund_payment",
  "settle_payment",
  "create_webhook",
  "update_webhook",
  "delete_webhook"
]);

/**
 * Check if a tool is mutating.
 */
export function isToolMutating(toolName: string): boolean {
  return MUTATING_TOOLS.has(toolName);
}

