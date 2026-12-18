/**
 * Job lineage tracking utilities.
 *
 * Enables operators to follow payment or catalog workflows across parent, child,
 * retry, and recovery jobs with stable opaque identifiers.
 *
 * Design:
 * - lineageId: UUID v4 generated once at workflow entry, propagated to all children/retries
 * - parentJobId: BullMQ jobId of immediate parent (prevents unbounded chains)
 * - Both fields are optional for backward compatibility with pre-feature jobs
 */

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

// ============================================================================
// Types
// ============================================================================

/**
 * Lineage context for a workflow.
 * Stored in async local storage for context propagation during enqueue.
 */
export interface LineageContext {
  lineageId: string; // UUID v4
}

// ============================================================================
// Async Local Storage
// ============================================================================

/**
 * Async local storage for lineage context.
 * Used to propagate lineageId during request handling and job enqueueing.
 * This allows enqueue functions to automatically inherit lineageId from context
 * without explicit parameter passing.
 */
const lineageContextStorage = new AsyncLocalStorage<LineageContext>();

// ============================================================================
// Lineage Generation and Propagation
// ============================================================================

/**
 * Generate a new opaque lineage ID (UUID v4).
 * Called once at workflow entry point.
 *
 * @returns UUID string identifying the workflow
 */
export function generateLineageId(): string {
  return randomUUID();
}

/**
 * Run a callback with a lineage context.
 * Used at workflow entry points (e.g., API request handler) to establish lineageId.
 *
 * @param lineageId - Workflow lineage ID (UUID)
 * @param callback - Async function to run within context
 * @returns Result of callback
 */
export async function runWithLineageContext<T>(
  lineageId: string,
  callback: () => Promise<T>
): Promise<T> {
  return lineageContextStorage.run({ lineageId }, callback);
}

/**
 * Run a callback with a generated lineage context.
 * Convenience function for establishing a new workflow context.
 *
 * @param callback - Async function to run within context
 * @returns Result of callback
 */
export async function runWithNewLineageContext<T>(
  callback: () => Promise<T>
): Promise<T> {
  const lineageId = generateLineageId();
  return runWithLineageContext(lineageId, callback);
}

/**
 * Get the current lineage context.
 * Returns the lineageId if one is set in the current async context.
 * Used by enqueue functions to automatically propagate lineageId.
 *
 * @returns Lineage context if set, or undefined
 */
export function getLineageContext(): LineageContext | undefined {
  return lineageContextStorage.getStore();
}

/**
 * Get the lineageId from current context.
 * Convenience function for checking if a lineageId is active.
 *
 * @returns Lineage ID (UUID) if set, or undefined
 */
export function getLineageId(): string | undefined {
  return getLineageContext()?.lineageId;
}

// ============================================================================
// Validation
// ============================================================================

/**
 * Check if a string is a valid UUID v4.
 * UUIDs are opaque and safe to log/expose.
 *
 * @param value - String to validate
 * @returns true if value is a valid UUID v4 format
 */
export function isValidLineageId(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx (8-4-4-4-12)
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(value);
}

/**
 * Validate lineageId and parentJobId from job data.
 * Returns validation errors for operator investigation.
 *
 * @param lineageId - Potential lineage ID from job envelope
 * @param parentJobId - Potential parent job ID from job envelope
 * @returns Array of validation error messages (empty if valid)
 */
export function validateLineageIds(
  lineageId: unknown,
  parentJobId: unknown
): string[] {
  const errors: string[] = [];

  // lineageId validation: must be valid UUID if present
  if (lineageId !== undefined && lineageId !== null) {
    if (!isValidLineageId(lineageId)) {
      errors.push(`lineageId must be a valid UUID v4, got: ${String(lineageId)}`);
    }
  }

  // parentJobId validation: must be non-empty string if present, max 128 chars (BullMQ jobId limit)
  if (parentJobId !== undefined && parentJobId !== null) {
    if (typeof parentJobId !== "string") {
      errors.push(`parentJobId must be a string, got: ${typeof parentJobId}`);
    } else if (parentJobId.length === 0) {
      errors.push("parentJobId must be non-empty if provided");
    } else if (parentJobId.length > 128) {
      errors.push(`parentJobId exceeds max length 128: ${parentJobId.length}`);
    }
  }

  return errors;
}

// ============================================================================
// Lineage Helpers
// ============================================================================

/**
 * Create lineage context for a child job.
 * Used when enqueueing child or retry jobs to propagate parent's lineageId
 * and record parent's jobId.
 *
 * @param parentLineageId - Lineage ID from parent job
 * @param parentJobId - BullMQ job ID of parent
 * @returns Lineage context for child: { lineageId, parentJobId }
 */
export function createChildLineageContext(
  parentLineageId: string,
  parentJobId: string
): { lineageId: string; parentJobId: string } {
  return {
    lineageId: parentLineageId,
    parentJobId
  };
}

/**
 * Extract lineage IDs from raw job data (before validation).
 * Used for safe access to lineageId/parentJobId during deserialization.
 *
 * @param jobData - Raw job data from queue
 * @returns Object with lineageId and parentJobId (may be undefined)
 */
export function extractLineageIds(jobData: Record<string, unknown>): {
  lineageId?: string;
  parentJobId?: string;
} {
  return {
    lineageId:
      typeof jobData.lineageId === "string" ? jobData.lineageId : undefined,
    parentJobId:
      typeof jobData.parentJobId === "string" ? jobData.parentJobId : undefined
  };
}
