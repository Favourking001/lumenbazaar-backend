import { describe, expect, it } from "vitest";

import {
  isSellerDomainVerificationCurrent,
  resolveSellerDomainVerificationState
} from "./sellerDomainVerification.js";

const issuedAt = "2026-01-01T00:00:00.000Z";
const expiresAt = "2026-04-01T00:00:00.000Z"; // 90 days later
const expiringWithinMs = 14 * 24 * 60 * 60 * 1000;

function stateAt(now: string, renewalPendingAt: string | null = null) {
  return resolveSellerDomainVerificationState(
    { verificationIssuedAt: issuedAt, verificationExpiresAt: expiresAt, renewalPendingAt },
    new Date(now),
    expiringWithinMs
  );
}

describe("seller domain verification lifecycle", () => {
  it("reports unverified before any evidence is accepted", () => {
    expect(
      resolveSellerDomainVerificationState(
        { verificationIssuedAt: null, verificationExpiresAt: null },
        new Date(issuedAt)
      )
    ).toBe("unverified");
  });

  it("is active well before expiry and expiring inside the warning window", () => {
    expect(stateAt("2026-01-02T00:00:00.000Z")).toBe("active");
    // Exactly at the start of the 14-day warning window.
    expect(stateAt("2026-03-18T00:00:00.000Z")).toBe("expiring");
    expect(stateAt("2026-03-31T23:59:59.999Z")).toBe("expiring");
  });

  it("is expired at and after the expiry boundary, never active", () => {
    expect(stateAt(expiresAt)).toBe("expired");
    expect(stateAt("2026-04-01T00:00:00.001Z")).toBe("expired");
    expect(stateAt("2027-01-01T00:00:00.000Z")).toBe("expired");
  });

  it("is current strictly before expiry only", () => {
    const timestamps = { verificationIssuedAt: issuedAt, verificationExpiresAt: expiresAt };
    expect(
      isSellerDomainVerificationCurrent(timestamps, new Date("2026-03-31T23:59:59.999Z"))
    ).toBe(true);
    expect(isSellerDomainVerificationCurrent(timestamps, new Date(expiresAt))).toBe(false);
    expect(
      isSellerDomainVerificationCurrent(timestamps, new Date("2026-04-02T00:00:00.000Z"))
    ).toBe(false);
  });

  it("reports renewal-pending while a renewal challenge is outstanding", () => {
    expect(stateAt("2026-03-20T00:00:00.000Z", "2026-03-20T00:00:00.000Z")).toBe("renewal-pending");
    // Still renewal-pending past expiry, but no longer current.
    expect(stateAt("2026-04-02T00:00:00.000Z", "2026-04-02T00:00:00.000Z")).toBe("renewal-pending");
    expect(
      isSellerDomainVerificationCurrent(
        { verificationIssuedAt: issuedAt, verificationExpiresAt: expiresAt },
        new Date("2026-04-02T00:00:00.000Z")
      )
    ).toBe(false);
  });

  it("fails closed on missing or invalid persisted timestamps", () => {
    const now = new Date("2026-02-01T00:00:00.000Z");
    // Legacy verified row without an expiry must not stay active forever.
    expect(
      resolveSellerDomainVerificationState(
        { verificationIssuedAt: issuedAt, verificationExpiresAt: null },
        now
      )
    ).toBe("expired");
    expect(
      isSellerDomainVerificationCurrent(
        { verificationIssuedAt: issuedAt, verificationExpiresAt: null },
        now
      )
    ).toBe(false);
    expect(
      resolveSellerDomainVerificationState(
        { verificationIssuedAt: "not-a-date", verificationExpiresAt: expiresAt },
        now
      )
    ).toBe("expired");
    expect(
      isSellerDomainVerificationCurrent(
        { verificationIssuedAt: issuedAt, verificationExpiresAt: "not-a-date" },
        now
      )
    ).toBe(false);
  });
});
