import { getRequestSignal, assertRequestNotCancelled } from "../http/requestContext.js";

/**
 * Options for propagating request cancellation to async operations.
 */
export interface CancellationOptions {
  /**
   * Optional abort signal to use. If provided, takes precedence over request context signal.
   */
  signal?: AbortSignal;

  /**
   * Whether to throw on cancellation (default: true).
   * When false, callers should check signal.aborted before proceeding.
   */
  throwOnCancel?: boolean;
}

/**
 * Get the effective abort signal for the current operation.
 * Prefers explicitly provided signal, falls back to request context signal.
 */
export function getEffectiveSignal(options?: CancellationOptions): AbortSignal | undefined {
  if (options?.signal !== undefined) {
    return options.signal;
  }
  return getRequestSignal();
}

/**
 * Assert the operation hasn't been cancelled.
 * Throws AbortError if cancellation is detected.
 */
export function checkCancellation(options?: CancellationOptions): void {
  if (options?.throwOnCancel === false) {
    return;
  }
  assertRequestNotCancelled();
}

/**
 * Compose multiple abort signals into a single signal.
 * Useful for combining request cancellation with operation-specific timeouts.
 *
 * Example:
 *   const signal = composeSignals(getRequestSignal(), AbortSignal.timeout(5000));
 *   await database.query({ signal });
 */
export function composeSignals(...signals: (AbortSignal | undefined)[]): AbortSignal {
  const validSignals = signals.filter((s): s is AbortSignal => s !== undefined);

  if (validSignals.length === 0) {
    // Return a never-aborted signal
    return new AbortController().signal;
  }

  if (validSignals.length === 1) {
    return validSignals[0];
  }

  // Multiple signals: compose them with AbortSignal.any()
  return AbortSignal.any(validSignals);
}

/**
 * Handle a cancelled operation.
 * Maps the AbortError to an appropriate business error or returns undefined for idempotent operations.
 *
 * Usage in service:
 *   try {
 *     return await operation({ signal });
 *   } catch (error) {
 *     return handleCancellation(error, {
 *       retryable: false, // or true for idempotent operations
 *       context: "settlement"
 *     });
 *   }
 */
export interface CancellationErrorHandlingOptions {
  /**
   * Whether the operation can be safely retried.
   * If false, treat as a permanent failure (reconciliation required).
   */
  retryable: boolean;

  /**
   * Context for diagnostics (e.g., "settlement", "database_query").
   */
  context?: string;
}

export function handleCancellation(
  error: unknown,
  options: CancellationErrorHandlingOptions
): never {
  if (
    error instanceof DOMException &&
    error.name === "AbortError"
  ) {
    if (options.retryable) {
      const err = new Error(`Request cancelled during ${options.context ?? "operation"}`);
      err.name = "RequestCancelledRetryable";
      throw err;
    } else {
      const err = new Error(
        `Request cancelled during ${options.context ?? "operation"} (non-retryable, requires reconciliation)`
      );
      err.name = "RequestCancelledNonRetryable";
      throw err;
    }
  }

  // Not a cancellation error, rethrow
  throw error;
}

/**
 * Wraps an async operation with cancellation handling.
 * Provides automatic signal propagation and error mapping.
 *
 * Example:
 *   return withCancellation(async (signal) => {
 *     return await settlementService.settle(payload, { signal });
 *   }, { retryable: false, context: "settlement" });
 */
export async function withCancellation<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  handlingOptions: CancellationErrorHandlingOptions
): Promise<T> {
  const signal = getEffectiveSignal();
  try {
    return await operation(signal ?? new AbortController().signal);
  } catch (error) {
    return handleCancellation(error, handlingOptions);
  }
}
