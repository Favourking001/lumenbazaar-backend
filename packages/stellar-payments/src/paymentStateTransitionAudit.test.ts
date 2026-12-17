import { describe, expect, it } from "vitest";
import {
  InMemoryStateTransitionAuditStore,
  PaymentStateTransitionAudit,
  VALID_STATE_TRANSITIONS,
  type StateTransitionRecord
} from "./paymentStateTransitionAudit.js";
import { LumenError } from "@lumenbazaar/shared";

describe("PaymentStateTransitionAudit", () => {
  it("records valid state transitions with actor category and redacted metadata", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const transition = await audit.recordValidTransition(
      "session_123",
      "open",
      "settling",
      "facilitator",
      {
        amount: "1.50",
        assetCode: "USDC",
        network: "stellar:testnet",
        signature: "secret_signature_should_be_redacted",
        credentialToken: "secret_token"
      }
    );

    expect(transition).toMatchObject({
      sessionId: "session_123",
      priorStatus: "open",
      nextStatus: "settling",
      actorCategory: "facilitator"
    });
    expect(transition.metadata.amount).toBe("1.50");
    expect(transition.metadata.assetCode).toBe("USDC");
    expect(transition.metadata.signature).toBe("[REDACTED]");
    expect(transition.metadata.credentialToken).toBe("[REDACTED]");
  });

  it("rejects invalid state transitions", async () => {
    const audit = new PaymentStateTransitionAudit(new InMemoryStateTransitionAuditStore());

    await expect(
      audit.recordValidTransition("session_123", "open", "settled", "facilitator")
    ).rejects.toMatchObject({
      code: "INVALID_STATE_TRANSITION"
    });

    await expect(
      audit.recordValidTransition("session_123", "settled", "open", "facilitator")
    ).rejects.toMatchObject({
      code: "INVALID_STATE_TRANSITION"
    });
  });

  it("prevents duplicate transitions at the same timestamp", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const transition1 = await audit.recordValidTransition(
      "session_123",
      "open",
      "settling",
      "facilitator",
      { amount: "1.50" }
    );

    // Try to record the exact same transition again at nearly identical timestamp
    // (In real scenarios this would be milliseconds apart but stored with same string)
    await expect(
      audit.recordValidTransition("session_123", "open", "settling", "facilitator", {
        amount: "1.50"
      })
    ).rejects.toMatchObject({
      code: "REPLAY_DETECTED"
    });

    expect(await audit.countHistory("session_123")).toBe(1);
  });

  it("retrieves ordered history of transitions with pagination", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    // Record a sequence of valid transitions
    const t1 = await audit.recordValidTransition(
      "session_456",
      "open",
      "settling",
      "facilitator",
      { step: 1 }
    );

    // Wait a tiny bit to ensure different timestamp
    await new Promise((resolve) => setTimeout(resolve, 1));

    const t2 = await audit.recordValidTransition(
      "session_456",
      "settling",
      "settled",
      "facilitator",
      { step: 2 }
    );

    // Retrieve full history
    const fullHistory = await audit.getHistory("session_456");
    expect(fullHistory).toHaveLength(2);
    expect(fullHistory[0].priorStatus).toBe("open");
    expect(fullHistory[0].nextStatus).toBe("settling");
    expect(fullHistory[1].priorStatus).toBe("settling");
    expect(fullHistory[1].nextStatus).toBe("settled");

    // Test pagination
    const page1 = await audit.getHistory("session_456", { limit: 1, offset: 0 });
    expect(page1).toHaveLength(1);
    expect(page1[0].id).toBe(t1.id);

    const page2 = await audit.getHistory("session_456", { limit: 1, offset: 1 });
    expect(page2).toHaveLength(1);
    expect(page2[0].id).toBe(t2.id);

    const count = await audit.countHistory("session_456");
    expect(count).toBe(2);
  });

  it("supports recovery transition from settling back to open", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    // Open -> settling
    await audit.recordValidTransition("session_789", "open", "settling", "facilitator");

    // Wait for different timestamp
    await new Promise((resolve) => setTimeout(resolve, 1));

    // settling -> open (recovery)
    const recovery = await audit.recordValidTransition(
      "session_789",
      "settling",
      "open",
      "system",
      { reason: "settlement_failed", error: "timeout" }
    );

    expect(recovery.nextStatus).toBe("open");
    expect(recovery.actorCategory).toBe("system");

    const history = await audit.getHistory("session_789");
    expect(history).toHaveLength(2);
    expect(history[1].priorStatus).toBe("settling");
    expect(history[1].nextStatus).toBe("open");
  });

  it("redacts nested sensitive data in metadata", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const transition = await audit.recordValidTransition(
      "session_nested",
      "open",
      "settling",
      "facilitator",
      {
        amount: "1.00",
        payload: {
          signature: "secret_sig",
          data: {
            token: "secret_token",
            amount: "1.00"
          }
        },
        credentials: [
          { apiKey: "secret_key", isActive: true },
          { apiKey: "another_secret", isActive: false }
        ]
      }
    );

    expect(transition.metadata.payload).toMatchObject({
      signature: "[REDACTED]",
      data: {
        token: "[REDACTED]",
        amount: "1.00"
      }
    });
    expect(transition.metadata.credentials).toEqual([
      { apiKey: "[REDACTED]", isActive: true },
      { apiKey: "[REDACTED]", isActive: false }
    ]);
  });

  it("includes correlation ID when recording transitions", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const transition = await audit.recordValidTransition(
      "session_corr",
      "open",
      "settling",
      "facilitator"
    );

    expect(transition.correlationId).toBeDefined();
    expect(transition.correlationId).toMatch(/^[a-z0-9-]+$/i);
  });

  it("validates all defined state transitions are correct", () => {
    const transitions = Array.from(VALID_STATE_TRANSITIONS);

    // Should have at least the documented transitions
    expect(transitions).toContain("open:settling");
    expect(transitions).toContain("settling:settled");
    expect(transitions).toContain("settling:open");

    // All transitions should be in format "from:to"
    transitions.forEach((transition) => {
      const parts = transition.split(":");
      expect(parts).toHaveLength(2);
      expect(parts[0].length).toBeGreaterThan(0);
      expect(parts[1].length).toBeGreaterThan(0);
    });
  });

  it("handles empty history for non-existent session", async () => {
    const audit = new PaymentStateTransitionAudit(new InMemoryStateTransitionAuditStore());

    const history = await audit.getHistory("nonexistent_session");
    expect(history).toEqual([]);

    const count = await audit.countHistory("nonexistent_session");
    expect(count).toBe(0);
  });

  it("stores timestamps in ISO 8601 format for consistency", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const transition = await audit.recordValidTransition(
      "session_time",
      "open",
      "settling",
      "facilitator"
    );

    expect(transition.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("tracks all actor categories", async () => {
    const store = new InMemoryStateTransitionAuditStore();
    const audit = new PaymentStateTransitionAudit(store);

    const actorCategories: Array<"buyer" | "facilitator" | "seller" | "system"> = [
      "buyer",
      "facilitator",
      "seller",
      "system"
    ];

    for (let i = 0; i < actorCategories.length; i++) {
      const actor = actorCategories[i];
      const prior = i === 0 ? "open" : i === 1 ? "settling" : "open";
      const next = i === 0 ? "settling" : i === 1 ? "settled" : "settling";

      if (VALID_STATE_TRANSITIONS.has(`${prior}:${next}`)) {
        const transition = await audit.recordValidTransition(
          `session_${i}`,
          prior,
          next,
          actor
        );
        expect(transition.actorCategory).toBe(actor);
      }
    }
  });
});
