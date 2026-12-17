import { describe, it, expect, beforeEach } from "vitest";
import {
  createRequestContext,
  runWithRequestContext,
  getRequestContext,
  getRequestSignal,
  assertRequestNotCancelled
} from "./requestContext.js";
import { type FastifyRequest } from "fastify";

describe("requestContext", () => {
  it("creates a context with an abort signal", () => {
    const mockRequest = {
      id: "test-request-id",
      url: "/test",
      method: "POST",
      socket: {
        on: () => {}
      }
    } as unknown as FastifyRequest;

    const context = createRequestContext(mockRequest);

    expect(context.requestId).toBe("test-request-id");
    expect(context.path).toBe("/test");
    expect(context.method).toBe("POST");
    expect(context.signal).toBeInstanceOf(AbortSignal);
    expect(context.signal.aborted).toBe(false);
  });

  it("propagates context through async boundaries", async () => {
    const mockRequest = {
      id: "async-test",
      url: "/async",
      method: "GET",
      socket: { on: () => {} }
    } as unknown as FastifyRequest;

    const context = createRequestContext(mockRequest);
    let capturedContext: ReturnType<typeof getRequestContext> | undefined;

    await runWithRequestContext(context, async () => {
      capturedContext = getRequestContext();
    });

    expect(capturedContext).toBe(context);
  });

  it("retrieves signal from context", () => {
    const mockRequest = {
      id: "signal-test",
      url: "/signal",
      method: "GET",
      socket: { on: () => {} }
    } as unknown as FastifyRequest;

    const context = createRequestContext(mockRequest);
    let capturedSignal: AbortSignal | undefined;

    runWithRequestContext(context, () => {
      capturedSignal = getRequestSignal();
    });

    expect(capturedSignal).toBe(context.signal);
  });

  it("throws when request is cancelled", () => {
    const mockRequest = {
      id: "cancel-test",
      url: "/cancel",
      method: "POST",
      socket: { on: () => {} }
    } as unknown as FastifyRequest;

    const context = createRequestContext(mockRequest);

    // Manually abort the signal
    (context.signal as any)._aborted = true;
    Object.defineProperty(context.signal, "aborted", { value: true });

    expect(() => {
      runWithRequestContext(context, () => {
        assertRequestNotCancelled();
      });
    }).toThrow();
  });

  it("returns undefined when called outside request context", () => {
    const signal = getRequestSignal();
    const context = getRequestContext();

    expect(signal).toBeUndefined();
    expect(context).toBeUndefined();
  });

  it("isolates contexts between concurrent requests", async () => {
    const mockRequest1 = {
      id: "concurrent-1",
      url: "/path1",
      method: "GET",
      socket: { on: () => {} }
    } as unknown as FastifyRequest;

    const mockRequest2 = {
      id: "concurrent-2",
      url: "/path2",
      method: "POST",
      socket: { on: () => {} }
    } as unknown as FastifyRequest;

    const context1 = createRequestContext(mockRequest1);
    const context2 = createRequestContext(mockRequest2);

    const results: string[] = [];

    await Promise.all([
      runWithRequestContext(context1, async () => {
        results.push(getRequestContext()?.requestId ?? "none");
      }),
      runWithRequestContext(context2, async () => {
        results.push(getRequestContext()?.requestId ?? "none");
      })
    ]);

    expect(results).toContain("concurrent-1");
    expect(results).toContain("concurrent-2");
  });
});
