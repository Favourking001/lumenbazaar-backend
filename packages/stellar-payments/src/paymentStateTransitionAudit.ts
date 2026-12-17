import {
  createCorrelationId,
  getCorrelationId,
  LumenError,
  type JsonObject
} from "@lumenbazaar/shared";

export type StateTransitionRecord = {
  id: string;
  sessionId: string;
  correlationId: string;
  priorStatus: string;
  nextStatus: string;
  timestamp: string;
  actorCategory: "buyer" | "facilitator" | "seller" | "system";
  metadata: Record<string, unknown>;
};

export type StateTransitionAuditStore = {
  recordTransition: (input: Omit<StateTransitionRecord, "id">) => Promise<StateTransitionRecord>;
  getTransitions: (
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ) => Promise<StateTransitionRecord[]>;
  countTransitions: (sessionId: string) => Promise<number>;
  hasTransition: (
    sessionId: string,
    priorStatus: string,
    nextStatus: string,
    timestamp: string
  ) => Promise<boolean>;
};

export class InMemoryStateTransitionAuditStore implements StateTransitionAuditStore {
  private readonly transitions = new Map<string, StateTransitionRecord[]>();
  private nextId = 0;

  async recordTransition(input: Omit<StateTransitionRecord, "id">) {
    const record: StateTransitionRecord = {
      id: `transition_${++this.nextId}`,
      ...input
    };

    const key = input.sessionId;
    if (!this.transitions.has(key)) {
      this.transitions.set(key, []);
    }
    this.transitions.get(key)!.push(record);
    return record;
  }

  async getTransitions(
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ) {
    const transitions = this.transitions.get(sessionId) ?? [];
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 100;
    return transitions.slice(offset, offset + limit);
  }

  async countTransitions(sessionId: string) {
    return this.transitions.get(sessionId)?.length ?? 0;
  }

  async hasTransition(
    sessionId: string,
    priorStatus: string,
    nextStatus: string,
    timestamp: string
  ) {
    const transitions = this.transitions.get(sessionId) ?? [];
    return transitions.some(
      (t) =>
        t.priorStatus === priorStatus && t.nextStatus === nextStatus && t.timestamp === timestamp
    );
  }
}

/**
 * State machine definition for payment sessions.
 * Valid transitions are: open -> settling, settling -> open (recovery), settling -> settled.
 */
export const VALID_STATE_TRANSITIONS = new Set([
  "open:settling",
  "settling:open",
  "settling:settled"
]);

export class PaymentStateTransitionAudit {
  constructor(private readonly store: StateTransitionAuditStore) {}

  /**
   * Records a state transition if it is valid according to the state machine.
   * Prevents duplicate transitions with the same prior/next status and timestamp.
   * Returns the recorded transition or throws if the transition is invalid.
   */
  async recordValidTransition(
    sessionId: string,
    priorStatus: string,
    nextStatus: string,
    actorCategory: "buyer" | "facilitator" | "seller" | "system",
    metadata: Record<string, unknown> = {}
  ): Promise<StateTransitionRecord> {
    const transitionKey = `${priorStatus}:${nextStatus}`;

    if (!VALID_STATE_TRANSITIONS.has(transitionKey)) {
      throw new LumenError(
        "INVALID_STATE_TRANSITION",
        `State transition from ${priorStatus} to ${nextStatus} is not allowed.`,
        {
          details: { from: priorStatus, to: nextStatus, valid: Array.from(VALID_STATE_TRANSITIONS) }
        }
      );
    }

    const timestamp = new Date().toISOString();

    // Check for duplicate transition (idempotency)
    const isDuplicate = await this.store.hasTransition(
      sessionId,
      priorStatus,
      nextStatus,
      timestamp
    );

    if (isDuplicate) {
      throw new LumenError(
        "REPLAY_DETECTED",
        `State transition from ${priorStatus} to ${nextStatus} at ${timestamp} was already recorded.`
      );
    }

    const correlationId = getCorrelationId() ?? createCorrelationId();

    return this.store.recordTransition({
      sessionId,
      correlationId,
      priorStatus,
      nextStatus,
      timestamp,
      actorCategory,
      metadata: redactSensitiveData(metadata)
    });
  }

  /**
   * Retrieves the full ordered history of state transitions for a payment session.
   */
  async getHistory(
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<StateTransitionRecord[]> {
    return this.store.getTransitions(sessionId, options);
  }

  /**
   * Counts the total number of state transitions for a payment session.
   */
  async countHistory(sessionId: string): Promise<number> {
    return this.store.countTransitions(sessionId);
  }
}

/**
 * Redacts sensitive data from metadata to avoid storing credentials or signed payloads.
 * Redacts fields that commonly contain secrets or sensitive information.
 */
function redactSensitiveData(metadata: Record<string, unknown>): Record<string, unknown> {
  const sensitiveKeys = new Set([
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
    "nonce"
  ]);

  const redacted: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(metadata)) {
    const lowerKey = key.toLowerCase();
    if (sensitiveKeys.has(lowerKey) || sensitiveKeys.has(key)) {
      // Keep the key but mark value as redacted
      redacted[key] = "[REDACTED]";
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      // Recursively redact nested objects
      redacted[key] = redactSensitiveData(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      // Redact items in arrays of objects
      redacted[key] = value.map((item) =>
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? redactSensitiveData(item as Record<string, unknown>)
          : item
      );
    } else {
      redacted[key] = value;
    }
  }

  return redacted;
}
