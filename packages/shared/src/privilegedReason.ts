import { LumenError } from "./errors.js";
import { redactSensitiveText } from "./redaction.js";

/**
 * Reason codes for privileged (administrative) state changes.
 *
 * Every privileged mutation must carry a stable reason code from the
 * allowlist for its operation, plus an optional bounded note, so audit
 * records explain why the action occurred. Codes are stable: once shipped
 * they are never renamed or reused for a different meaning; new codes are
 * added to the allowlist instead. A mutation without a valid code is
 * rejected before any state change (fail closed). The note is length-limited
 * and redacted before it is persisted or exposed.
 */
export const PRIVILEGED_OPERATIONS = [
  "seller.suspend",
  "seller.reinstate",
  "resource.update",
  "resource.rollback",
  "resource.soft_delete",
  "resource.restore",
  "resource.bulk_status_update"
] as const;

export type PrivilegedOperation = (typeof PRIVILEGED_OPERATIONS)[number];

export const PRIVILEGED_REASON_CODES = {
  "seller.suspend": [
    "policy_violation",
    "fraud_suspected",
    "abuse_report",
    "compliance_hold",
    "operator_review",
    "other"
  ],
  "seller.reinstate": [
    "appeal_approved",
    "issue_resolved",
    "compliance_cleared",
    "suspension_expired",
    "other"
  ],
  "resource.update": [
    "content_correction",
    "pricing_update",
    "metadata_update",
    "moderation_action",
    "seller_request",
    "other"
  ],
  "resource.rollback": [
    "defective_update",
    "moderation_action",
    "seller_request",
    "incident_recovery",
    "other"
  ],
  "resource.soft_delete": [
    "seller_request",
    "moderation_action",
    "duplicate_listing",
    "compliance_hold",
    "other"
  ],
  "resource.restore": [
    "seller_request",
    "moderation_reversed",
    "accidental_deletion",
    "compliance_cleared",
    "other"
  ],
  "resource.bulk_status_update": ["seller_request", "moderation_action", "metadata_update", "other"]
} as const satisfies Record<PrivilegedOperation, readonly string[]>;

export type PrivilegedReasonCode<Operation extends PrivilegedOperation = PrivilegedOperation> =
  (typeof PRIVILEGED_REASON_CODES)[Operation][number];

/** Maximum length of the optional free-text reason note, in characters. */
export const MAX_REASON_NOTE_LENGTH = 500;

/** Caller-supplied reason for a privileged mutation, before validation. */
export type PrivilegedReasonInput = {
  reasonCode?: unknown;
  reasonNote?: unknown;
};

/** Validated reason: an allowlisted code and a bounded, redacted note. */
export type PrivilegedReason = {
  reasonCode: string;
  reasonNote: string | null;
};

export function isPrivilegedOperation(value: string): value is PrivilegedOperation {
  return (PRIVILEGED_OPERATIONS as readonly string[]).includes(value);
}

export function allowedReasonCodes(operation: PrivilegedOperation): readonly string[] {
  return PRIVILEGED_REASON_CODES[operation];
}

/**
 * Validate the reason for a privileged mutation. Throws `VALIDATION_FAILED`
 * when the code is missing or not allowlisted for the operation, when the
 * note exceeds {@link MAX_REASON_NOTE_LENGTH}, or when the catch-all `other`
 * code is used without a note explaining it. The returned note is trimmed
 * and redacted, so it is safe to persist and to expose in audit records.
 */
export function validatePrivilegedReason(
  operation: PrivilegedOperation,
  input: PrivilegedReasonInput | undefined | null
): PrivilegedReason {
  const allowed = allowedReasonCodes(operation);
  const reasonCode = input?.reasonCode;
  if (typeof reasonCode !== "string" || !allowed.includes(reasonCode)) {
    throw new LumenError(
      "VALIDATION_FAILED",
      `A valid reasonCode is required for ${operation}. Allowed reason codes: ${allowed.join(", ")}.`,
      { details: { operation, allowedReasonCodes: [...allowed] } }
    );
  }

  const rawNote = input?.reasonNote;
  if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") {
    throw new LumenError("VALIDATION_FAILED", "reasonNote must be a string when provided.", {
      details: { operation }
    });
  }
  const trimmed = typeof rawNote === "string" ? rawNote.trim() : "";
  if (trimmed.length > MAX_REASON_NOTE_LENGTH) {
    throw new LumenError(
      "VALIDATION_FAILED",
      `reasonNote must be at most ${MAX_REASON_NOTE_LENGTH} characters.`,
      { details: { operation, maxReasonNoteLength: MAX_REASON_NOTE_LENGTH } }
    );
  }
  if (reasonCode === "other" && trimmed.length === 0) {
    throw new LumenError(
      "VALIDATION_FAILED",
      "A reasonNote explaining the action is required when reasonCode is other.",
      { details: { operation } }
    );
  }

  return {
    reasonCode,
    reasonNote: trimmed.length === 0 ? null : redactSensitiveText(trimmed)
  };
}
