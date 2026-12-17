import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyRequest } from "fastify";

/**
 * Request-scoped context containing cancellation signal and request metadata.
 *
 * The cancellation signal is propagated to all downstream operations (database,
 * RPC, HTTP calls, search) so they can exit cleanly when the client disconnects
 * or a deadline expires.
 */
export interface RequestContext {
  /**
   * AbortSignal for cancelling downstream operations.
   * Triggered when the client disconnects or server deadline is reached.
   */
  signal: AbortSignal;

  /**
   * Request ID for correlation and logging.
   */
  requestId: string;

  /**
   * Request path for diagnostics.
   */
  path: string;

  /**
   * Request method for diagnostics.
   */
  method: string;
}

/**
 * AsyncLocalStorage for request context.
 * Provides implicit context propagation through async boundaries without
 * requiring explicit parameter passing.
 */
const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Create a new request context from a Fastify request.
 * This runs in the onRequest hook before route handling.
 */
export function createRequestContext(request: FastifyRequest): RequestContext {
  const controller = new AbortController();

  // When the client disconnects, abort downstream operations
  request.socket.on("close", () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  });

  return {
    signal: controller.signal,
    requestId: request.id,
    path: request.url,
    method: request.method
  };
}

/**
 * Run a function with the given request context.
 * The context is available to all code called (synchronously or asynchronously)
 * within the function via getRequestContext().
 */
export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T
): T {
  return requestContextStorage.run(context, fn);
}

/**
 * Get the current request context.
 * Returns undefined if called outside a request handler.
 */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/**
 * Get the cancellation signal for the current request.
 * Returns undefined if called outside a request handler.
 *
 * Usage:
 *   const signal = getRequestSignal();
 *   if (signal?.aborted) throw new Error("Request cancelled");
 *   await someLongOperation({ signal });
 */
export function getRequestSignal(): AbortSignal | undefined {
  return getRequestContext()?.signal;
}

/**
 * Throw an error if the request has been cancelled.
 * Use in long-running operations to check for cancellation periodically.
 */
export function assertRequestNotCancelled(): void {
  const signal = getRequestSignal();
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Request cancelled", "AbortError");
  }
}
