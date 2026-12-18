import { type NetworkId } from "@lumenbazaar/shared";

import {
  validateGetLatestLedgerResponse,
  validateGetTransactionResponse,
  validateSendTransactionResponse,
  validateNetworkConsistency,
  validateResponseSize,
  RpcValidationError
} from "./rpcValidation.js";

/**
 * Validates RPC responses at the trust boundary before they influence
 * payment settlement decisions.
 *
 * This module wraps the low-level validators and applies them at key
 * integration points where RPC data enters the payment system.
 */

export interface ValidatedRpcResponse<T> {
  data: T;
  network: NetworkId;
  validatedAt: Date;
}

/**
 * Validate and process a getLatestLedger RPC response.
 *
 * Ensures the response:
 * - Matches the JSON Schema
 * - Has positive ledger sequence
 * - Has a valid, recent closedAt timestamp
 * - Is from the expected network
 * - Is not oversized
 *
 * @throws RpcValidationError if validation fails
 */
export function processGetLatestLedgerResponse(
  response: unknown,
  network: NetworkId
): ValidatedRpcResponse<ReturnType<typeof validateGetLatestLedgerResponse>> {
  // Validate network first
  validateNetworkConsistency(network, response);

  // Check size to prevent DoS
  validateResponseSize(response);

  // Validate schema and semantics
  const result = validateGetLatestLedgerResponse(response);

  return {
    data: result,
    network,
    validatedAt: new Date()
  };
}

/**
 * Validate and process a getTransaction RPC response.
 *
 * Ensures the response:
 * - Matches the JSON Schema
 * - Has consistent ledger ordering
 * - For SUCCESS/FAILED: includes envelope, ledger, and createdAt
 * - Ledger is within known range
 * - Is from the expected network
 * - Is not oversized
 *
 * @throws RpcValidationError if validation fails
 */
export function processGetTransactionResponse(
  response: unknown,
  network: NetworkId
): ValidatedRpcResponse<ReturnType<typeof validateGetTransactionResponse>> {
  // Validate network first
  validateNetworkConsistency(network, response);

  // Check size to prevent DoS
  validateResponseSize(response);

  // Validate schema and semantics
  const result = validateGetTransactionResponse(response);

  return {
    data: result,
    network,
    validatedAt: new Date()
  };
}

/**
 * Validate and process a sendTransaction RPC response.
 *
 * Ensures the response:
 * - Matches the JSON Schema
 * - Hash is a valid hex string
 * - For ERROR status: includes errorResultXdr
 * - Is from the expected network
 * - Is not oversized
 *
 * @throws RpcValidationError if validation fails
 */
export function processSendTransactionResponse(
  response: unknown,
  network: NetworkId
): ValidatedRpcResponse<ReturnType<typeof validateSendTransactionResponse>> {
  // Validate network first
  validateNetworkConsistency(network, response);

  // Check size to prevent DoS
  validateResponseSize(response);

  // Validate schema and semantics
  const result = validateSendTransactionResponse(response);

  return {
    data: result,
    network,
    validatedAt: new Date()
  };
}

/**
 * Handle RPC validation errors gracefully for settlement decisions.
 *
 * Maps validation errors to appropriate settlement outcomes:
 * - Malformed responses → fail closed (settlement rejected)
 * - Wrong network → fail closed (settlement rejected)
 * - Semantic impossible → fail closed (settlement rejected)
 * - Oversized responses → fail closed (settlement rejected)
 *
 * This ensures unvalidated RPC data never reaches settlement state transitions.
 */
export function handleRpcValidationError(error: unknown): {
  failClosed: true;
  reason: string;
  code: string;
} {
  if (error instanceof RpcValidationError) {
    return {
      failClosed: true,
      reason: error.message,
      code: error.code
    };
  }

  if (error instanceof Error) {
    return {
      failClosed: true,
      reason: "RPC response validation failed",
      code: "SETTLEMENT_FAILED"
    };
  }

  return {
    failClosed: true,
    reason: "Unknown RPC validation error",
    code: "SETTLEMENT_FAILED"
  };
}
