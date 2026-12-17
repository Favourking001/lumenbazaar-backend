import { describe, expect, it } from "vitest";

import {
  MAX_REASON_NOTE_LENGTH,
  PRIVILEGED_OPERATIONS,
  PRIVILEGED_REASON_CODES,
  validatePrivilegedReason
} from "./privilegedReason.js";

describe("validatePrivilegedReason", () => {
  it("accepts every allowlisted code for every privileged operation", () => {
    for (const operation of PRIVILEGED_OPERATIONS) {
      for (const reasonCode of PRIVILEGED_REASON_CODES[operation]) {
        const reason = validatePrivilegedReason(operation, {
          reasonCode,
          reasonNote: reasonCode === "other" ? "explained" : undefined
        });
        expect(reason.reasonCode).toBe(reasonCode);
      }
    }
  });

  it("rejects a missing or invalid code for every operation, listing the allowlist", () => {
    for (const operation of PRIVILEGED_OPERATIONS) {
      for (const input of [undefined, null, {}, { reasonCode: "" }, { reasonCode: "nope" }]) {
        expect(() => validatePrivilegedReason(operation, input)).toThrowError(
          expect.objectContaining({
            code: "VALIDATION_FAILED",
            details: expect.objectContaining({
              operation,
              allowedReasonCodes: [...PRIVILEGED_REASON_CODES[operation]]
            })
          })
        );
      }
    }
  });

  it("rejects a code that belongs to a different operation", () => {
    expect(() =>
      validatePrivilegedReason("seller.suspend", { reasonCode: "content_correction" })
    ).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  });

  it("requires a note for the catch-all other code", () => {
    expect(() => validatePrivilegedReason("resource.update", { reasonCode: "other" })).toThrowError(
      expect.objectContaining({ code: "VALIDATION_FAILED" })
    );
    expect(
      validatePrivilegedReason("resource.update", {
        reasonCode: "other",
        reasonNote: "  one-off correction  "
      })
    ).toEqual({ reasonCode: "other", reasonNote: "one-off correction" });
  });

  it("enforces the note length bound and type", () => {
    expect(
      validatePrivilegedReason("seller.suspend", {
        reasonCode: "operator_review",
        reasonNote: "x".repeat(MAX_REASON_NOTE_LENGTH)
      }).reasonNote
    ).toHaveLength(MAX_REASON_NOTE_LENGTH);
    expect(() =>
      validatePrivilegedReason("seller.suspend", {
        reasonCode: "operator_review",
        reasonNote: "x".repeat(MAX_REASON_NOTE_LENGTH + 1)
      })
    ).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() =>
      validatePrivilegedReason("seller.suspend", {
        reasonCode: "operator_review",
        reasonNote: 42
      })
    ).toThrowError(expect.objectContaining({ code: "VALIDATION_FAILED" }));
  });

  it("redacts secrets from the note and normalizes an empty note to null", () => {
    const reason = validatePrivilegedReason("seller.suspend", {
      reasonCode: "fraud_suspected",
      reasonNote: "token=supersecretvalue reported by seller"
    });
    expect(reason.reasonNote).not.toContain("supersecretvalue");
    expect(reason.reasonNote).toContain("[redacted]");
    expect(
      validatePrivilegedReason("seller.suspend", {
        reasonCode: "operator_review",
        reasonNote: "   "
      }).reasonNote
    ).toBeNull();
  });
});
