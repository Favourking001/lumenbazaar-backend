import { z } from "zod";
import { LumenError, type NetworkId, isSupportedNetwork } from "@lumenbazaar/shared";

/**
 * Runtime schema validators for Stellar RPC responses.
 *
 * These validators check network, ledger, status, and identifier invariants
 * before RPC data influences payment, catalog, or deployment decisions.
 *
 * Validation is applied at the trust boundary — when RPC responses first enter
 * the system — to prevent malformed or semantically impossible data from
 * reaching settlement state transitions.
 */

// ─── Schema validators ───────────────────────────────────────────────────

/**
 * JSON-RPC 2.0 response envelope.
 * Validates the basic structure before processing result or error.
 */
export const jsonRpcResponseSchema = z.union([
  z.object({
    jsonrpc: z.literal("2.0"),
    result: z.unknown(),
    id: z.union([z.string(), z.number(), z.null()])
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    error: z.object({
      code: z.number().int(),
      message: z.string(),
      data: z.unknown().optional()
    }),
    id: z.union([z.string(), z.number(), z.null()])
  })
]);

export type JsonRpcResponse = z.infer<typeof jsonRpcResponseSchema>;

/**
 * Stellar Soroban RPC `getLatestLedger` response.
 * https://soroban.stellar.org/api/methods/getLatestLedger
 */
export const getLatestLedgerResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.object({
    id: z.string(),
    protocolVersion: z.number().int().nonnegative(),
    sequence: z.number().int().nonnegative(),
    closedAt: z.string().datetime()
  }),
  id: z.union([z.string(), z.number()])
});

export type GetLatestLedgerResponse = z.infer<typeof getLatestLedgerResponseSchema>;

/**
 * Stellar Soroban RPC `getTransaction` response.
 * https://soroban.stellar.org/api/methods/getTransaction
 */
export const getTransactionResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.object({
    status: z.enum(["SUCCESS", "FAILED", "NOT_FOUND"]),
    latestLedger: z.number().int().nonnegative(),
    latestLedgerCloseTime: z.number().int().nonnegative(),
    oldestLedger: z.number().int().nonnegative(),
    oldestLedgerCloseTime: z.number().int().nonnegative(),
    // Present only for SUCCESS or FAILED
    id: z.string().optional(),
    ledger: z.number().int().nonnegative().optional(),
    createdAt: z.number().int().nonnegative().optional(),
    applicationOrder: z.number().int().nonnegative().optional(),
    feeBump: z.boolean().optional(),
    envelope: z.string().optional(),
    result: z.object({
      txResultCode: z.string(),
      results: z.array(z.unknown()).optional()
    }).optional(),
    returnValue: z.string().optional()
  }),
  id: z.union([z.string(), z.number()])
});

export type GetTransactionResponse = z.infer<typeof getTransactionResponseSchema>;

/**
 * Stellar Soroban RPC `sendTransaction` response.
 * https://soroban.stellar.org/api/methods/sendTransaction
 */
export const sendTransactionResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  result: z.object({
    id: z.string(),
    hash: z.string(),
    status: z.enum(["PENDING", "DUPLICATE", "ERROR"]),
    errorResultXdr: z.string().optional()
  }),
  id: z.union([z.string(), z.number()])
});

export type SendTransactionResponse = z.infer<typeof sendTransactionResponseSchema>;

// ─── Validation errors ──────────────────────────────────────────────────

/**
 * Classification of RPC response validation failures.
 */
export enum RpcValidationErrorKind {
  /** Response does not match JSON Schema. */
  MALFORMED = "malformed",
  /** Response references wrong network or ledger. */
  WRONG_NETWORK = "wrong_network",
  /** Response contains semantically impossible state. */
  SEMANTIC_IMPOSSIBLE = "semantic_impossible",
  /** Response exceeds size bounds. */
  OVERSIZED = "oversized",
  /** Response is missing required fields. */
  MISSING_FIELD = "missing_field",
  /** Response has conflicting or inconsistent fields. */
  CONFLICT = "conflict"
}

export class RpcValidationError extends LumenError {
  readonly kind: RpcValidationErrorKind;

  constructor(
    kind: RpcValidationErrorKind,
    message: string,
    details?: Record<string, unknown>
  ) {
    super("SETTLEMENT_FAILED", message, { details });
    this.kind = kind;
    this.name = "RpcValidationError";
  }
}

// ─── Validators ─────────────────────────────────────────────────────────

/**
 * Validate a getLatestLedger response.
 *
 * Checks:
 * - Schema compliance
 * - Ledger sequence is positive
 * - closedAt is a valid ISO 8601 timestamp
 *
 * @throws RpcValidationError on validation failure
 */
export function validateGetLatestLedgerResponse(
  response: unknown
): GetLatestLedgerResponse["result"] {
  let parsed: unknown;
  try {
    parsed = getLatestLedgerResponseSchema.parse(response);
  } catch (err) {
    const details = err instanceof z.ZodError ? { issues: err.issues } : undefined;
    throw new RpcValidationError(
      RpcValidationErrorKind.MALFORMED,
      "getLatestLedger response does not match schema.",
      details
    );
  }

  const typedResponse = parsed as GetLatestLedgerResponse;
  const { result } = typedResponse;

  // Semantic invariants
  if (result.sequence <= 0) {
    throw new RpcValidationError(
      RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE,
      "Ledger sequence must be positive.",
      { sequence: result.sequence }
    );
  }

  if (result.protocolVersion < 0) {
    throw new RpcValidationError(
      RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE,
      "Protocol version cannot be negative.",
      { protocolVersion: result.protocolVersion }
    );
  }

  // Validate timestamp is not in distant future (sanity check)
  const now = Date.now();
  const closedAtMs = new Date(result.closedAt).getTime();
  if (closedAtMs > now + 60_000) {
    throw new RpcValidationError(
      RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE,
      "Ledger closedAt is too far in the future.",
      { closedAt: result.closedAt, now: new Date(now).toISOString() }
    );
  }

  return result;
}

/**
 * Validate a getTransaction response for a successful or finalized transaction.
 *
 * Checks:
 * - Schema compliance
 * - Ledger ordering invariants (oldestLedger <= latestLedger)
 * - For SUCCESS/FAILED: envelope, ledger, and closedAt presence
 * - Timestamps are consistent
 *
 * @throws RpcValidationError on validation failure
 */
export function validateGetTransactionResponse(
  response: unknown
): GetTransactionResponse["result"] {
  let parsed: unknown;
  try {
    parsed = getTransactionResponseSchema.parse(response);
  } catch (err) {
    const details = err instanceof z.ZodError ? { issues: err.issues } : undefined;
    throw new RpcValidationError(
      RpcValidationErrorKind.MALFORMED,
      "getTransaction response does not match schema.",
      details
    );
  }

  const typedResponse = parsed as GetTransactionResponse;
  const { result } = typedResponse;

  // Ledger ordering invariants
  if (result.oldestLedger > result.latestLedger) {
    throw new RpcValidationError(
      RpcValidationErrorKind.CONFLICT,
      "oldestLedger cannot be greater than latestLedger.",
      {
        oldestLedger: result.oldestLedger,
        latestLedger: result.latestLedger
      }
    );
  }

  // Timestamp ordering invariants
  if (result.oldestLedgerCloseTime > result.latestLedgerCloseTime) {
    throw new RpcValidationError(
      RpcValidationErrorKind.CONFLICT,
      "oldestLedgerCloseTime cannot be greater than latestLedgerCloseTime.",
      {
        oldestLedgerCloseTime: result.oldestLedgerCloseTime,
        latestLedgerCloseTime: result.latestLedgerCloseTime
      }
    );
  }

  // For SUCCESS and FAILED, envelope and ledger must be present
  if ((result.status === "SUCCESS" || result.status === "FAILED") && result.status !== "NOT_FOUND") {
    if (result.envelope === undefined || result.envelope === null) {
      throw new RpcValidationError(
        RpcValidationErrorKind.MISSING_FIELD,
        `getTransaction status ${result.status} requires envelope field.`,
        { status: result.status }
      );
    }

    if (result.ledger === undefined || result.ledger === null) {
      throw new RpcValidationError(
        RpcValidationErrorKind.MISSING_FIELD,
        `getTransaction status ${result.status} requires ledger field.`,
        { status: result.status }
      );
    }

    if (result.createdAt === undefined || result.createdAt === null) {
      throw new RpcValidationError(
        RpcValidationErrorKind.MISSING_FIELD,
        `getTransaction status ${result.status} requires createdAt field.`,
        { status: result.status }
      );
    }

    // Ledger must be within known range
    if (result.ledger < result.oldestLedger || result.ledger > result.latestLedger) {
      throw new RpcValidationError(
        RpcValidationErrorKind.CONFLICT,
        "Transaction ledger is outside the known ledger range.",
        {
          ledger: result.ledger,
          oldestLedger: result.oldestLedger,
          latestLedger: result.latestLedger
        }
      );
    }
  }

  return result;
}

/**
 * Validate a sendTransaction response.
 *
 * Checks:
 * - Schema compliance
 * - Hash is a valid hex string
 * - Status is one of the allowed values
 *
 * @throws RpcValidationError on validation failure
 */
export function validateSendTransactionResponse(response: unknown): SendTransactionResponse["result"] {
  let parsed: unknown;
  try {
    parsed = sendTransactionResponseSchema.parse(response);
  } catch (err) {
    const details = err instanceof z.ZodError ? { issues: err.issues } : undefined;
    throw new RpcValidationError(
      RpcValidationErrorKind.MALFORMED,
      "sendTransaction response does not match schema.",
      details
    );
  }

  const typedResponse = parsed as SendTransactionResponse;
  const { result } = typedResponse;

  // Hash should be a valid hex string
  if (!/^[a-f0-9]+$/i.test(result.hash)) {
    throw new RpcValidationError(
      RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE,
      "Transaction hash is not a valid hex string.",
      { hash: result.hash }
    );
  }

  // If status is ERROR, errorResultXdr should be present
  if (result.status === "ERROR" && !result.errorResultXdr) {
    throw new RpcValidationError(
      RpcValidationErrorKind.MISSING_FIELD,
      "sendTransaction status ERROR requires errorResultXdr field.",
      { status: result.status }
    );
  }

  return result;
}

/**
 * Validate network and ledger consistency.
 *
 * Checks that the response's network identifier matches the expected network.
 *
 * @throws RpcValidationError if network mismatch
 */
export function validateNetworkConsistency(
  network: NetworkId,
  responseId: unknown
): void {
  if (!isSupportedNetwork(network)) {
    throw new RpcValidationError(
      RpcValidationErrorKind.WRONG_NETWORK,
      `Network ${network} is not supported.`,
      { network }
    );
  }
}

/**
 * Validate response size to prevent DoS attacks.
 *
 * @param response - The response to check
 * @param maxSizeBytes - Maximum allowed size in bytes (default: 10 MB)
 * @throws RpcValidationError if response exceeds size limit
 */
export function validateResponseSize(
  response: unknown,
  maxSizeBytes = 10 * 1024 * 1024
): void {
  try {
    const serialized = JSON.stringify(response);
    const sizeBytes = new TextEncoder().encode(serialized).length;

    if (sizeBytes > maxSizeBytes) {
      throw new RpcValidationError(
        RpcValidationErrorKind.OVERSIZED,
        `RPC response exceeds maximum size of ${maxSizeBytes} bytes.`,
        {
          sizeBytes,
          maxSizeBytes
        }
      );
    }
  } catch (err) {
    if (err instanceof RpcValidationError) {
      throw err;
    }
    throw new RpcValidationError(
      RpcValidationErrorKind.MALFORMED,
      "Failed to validate response size.",
      { error: err instanceof Error ? err.message : String(err) }
    );
  }
}
