/**
 * Time-bounded seller domain ownership verification (issue #148).
 *
 * Domain ownership evidence is issued for a bounded validity window and
 * must be renewed before it can authorize sensitive catalog changes again.
 * The lifecycle states are derived from the persisted timestamps, never
 * stored, so stale evidence can never be reported as active:
 *
 * - `unverified` — no evidence has ever been accepted.
 * - `active` — evidence is current and outside the expiring window.
 * - `expiring` — evidence is still current but expires within the
 *   configured warning window; renewal should start now.
 * - `expired` — the expiry instant has been reached (the boundary itself
 *   is expired) or the persisted timestamps are missing/invalid, which
 *   fails closed instead of trusting legacy rows indefinitely.
 * - `renewal-pending` — a renewal challenge has been issued for a
 *   previously verified domain and has not been satisfied yet. The
 *   `verified` flag still reflects the underlying evidence, so a pending
 *   renewal past expiry is not current and sensitive mutations stay gated.
 */

export const SELLER_DOMAIN_VERIFICATION_STATES = [
  "unverified",
  "active",
  "expiring",
  "expired",
  "renewal-pending"
] as const;

export type SellerDomainVerificationState = (typeof SELLER_DOMAIN_VERIFICATION_STATES)[number];

/** Default validity window for accepted domain ownership evidence: 90 days. */
export const DEFAULT_SELLER_DOMAIN_VERIFICATION_VALIDITY_MS = 90 * 24 * 60 * 60 * 1000;

/** Default warning window before expiry during which state is `expiring`: 14 days. */
export const DEFAULT_SELLER_DOMAIN_VERIFICATION_EXPIRING_WITHIN_MS = 14 * 24 * 60 * 60 * 1000;

/** Persisted verification timestamps carried on a seller domain record. */
export type SellerDomainVerificationTimestamps = {
  /** When the current evidence was accepted (`verifiedAt`); null if never. */
  verificationIssuedAt: string | Date | null | undefined;
  /** When the current evidence stops being current; null if never issued. */
  verificationExpiresAt: string | Date | null | undefined;
  /** When the outstanding renewal challenge was issued, if any. */
  renewalPendingAt?: string | Date | null | undefined;
};

function toTime(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * Whether the persisted evidence is current at `now`. Fails closed: missing
 * or unparsable issue/expiry timestamps are never current, and the expiry
 * instant itself is no longer current.
 */
export function isSellerDomainVerificationCurrent(
  timestamps: SellerDomainVerificationTimestamps,
  now: Date
): boolean {
  const issuedAt = toTime(timestamps.verificationIssuedAt);
  const expiresAt = toTime(timestamps.verificationExpiresAt);
  if (issuedAt === null || expiresAt === null) {
    return false;
  }
  return now.getTime() < expiresAt;
}

/** Derive the lifecycle state for persisted verification timestamps at `now`. */
export function resolveSellerDomainVerificationState(
  timestamps: SellerDomainVerificationTimestamps,
  now: Date,
  expiringWithinMs: number = DEFAULT_SELLER_DOMAIN_VERIFICATION_EXPIRING_WITHIN_MS
): SellerDomainVerificationState {
  const issuedAt = toTime(timestamps.verificationIssuedAt);
  if (timestamps.verificationIssuedAt === null || timestamps.verificationIssuedAt === undefined) {
    return "unverified";
  }
  if (toTime(timestamps.renewalPendingAt) !== null) {
    return "renewal-pending";
  }
  const expiresAt = toTime(timestamps.verificationExpiresAt);
  if (issuedAt === null || expiresAt === null || now.getTime() >= expiresAt) {
    return "expired";
  }
  return expiresAt - now.getTime() <= expiringWithinMs ? "expiring" : "active";
}
