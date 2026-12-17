import { describe, it, expect } from "vitest";
import {
  getEffectiveSignal,
  checkCancellation,
  composeSignals,
  handleCancellation,
  withCancellation
} from "./cancellation.js";

describe("cancellation utilities", () => {
  it("gets explicit signal when provided", () => {
    const signal = new AbortController().signal;
    const result = getEffectiveSignal({ signal });
    expect(result).toBe(signal);
  });

  it("returns undefined when no signal is available", () => {
    const result = getEffectiveSignal({});
    expect(result).toBeUndefined();
  });

  it("composes multiple signals with AbortSignal.any()", async () => {
    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const composed = composeSignals(controller1.signal, controller2.signal);

    expect(composed.aborted).toBe(false);

    controller1.abort();

    // After one signal is aborted, the composed signal should be aborted
    // Note: AbortSignal.any() behavior depends on implementation
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(composed.aborted).toBe(true);
  });

  it("returns single signal when only one provided", () => {
    const signal = new AbortController().signal;
    const result = composeSignals(signal);
    expect(result).toBe(signal);
  });

  it("returns never-aborted signal when empty", () => {
    const result = composeSignals();
    expect(result.aborted).toBe(false);
  });

  it("throws on cancellation with retryable = true", () => {
    const error = new DOMException("test", "AbortError");
    expect(() => {
      handleCancellation(error, { retryable: true, context: "test" });
    }).toThrow(/Request cancelled.*retryable/);
  });

  it("throws on cancellation with retryable = false", () => {
    const error = new DOMException("test", "AbortError");
    expect(() => {
      handleCancellation(error, { retryable: false, context: "test" });
    }).toThrow(/requires reconciliation/);
  });

  it("rethrows non-cancellation errors", () => {
    const error = new Error("other error");
    expect(() => {
      handleCancellation(error, { retryable: true });
    }).toThrow("other error");
  });

  it("wraps operation with cancellation handling", async () => {
    let wasExecuted = false;
    const result = await withCancellation(
      async () => {
        wasExecuted = true;
        return "success";
      },
      { retryable: true, context: "test" }
    );

    expect(wasExecuted).toBe(true);
    expect(result).toBe("success");
  });
});
