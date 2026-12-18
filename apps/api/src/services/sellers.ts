import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
  DEFAULT_SELLER_DOMAIN_VERIFICATION_EXPIRING_WITHIN_MS,
  DEFAULT_SELLER_DOMAIN_VERIFICATION_VALIDITY_MS,
  LumenError,
  assertSellerNotSuspendedForOperation,
  isSellerDomainVerificationCurrent,
  resolveSellerDomainVerificationState,
  type Seller,
  type SellerDomain,
  type PrivilegedReasonInput,
  type SellerDomainVerificationState,
  type SellerOperationKind,
  type SellerStatus,
  type SellerSuspensionInfo,
  validatePrivilegedReason
} from "@lumenbazaar/shared";
import { assertStellarPublicKey } from "@lumenbazaar/stellar-payments";

import { type AuditLogService } from "./audit.js";
import { InMemoryCatalogVersion } from "./discoveryCache.js";

const domainPattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i;

export const createSellerSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  walletAddress: z.string().trim().min(1),
  domain: z.string().trim().toLowerCase().regex(domainPattern, "Domain is invalid.")
});

export type CreateSellerInput = z.output<typeof createSellerSchema>;

export type DomainVerificationIssuance = {
  /** Instant the accepted evidence was issued. */
  verifiedAt: string;
  /** Instant the accepted evidence stops being current. */
  verificationExpiresAt: string;
  /** Replacement challenge token; the satisfied challenge is consumed. */
  nextChallengeToken: string;
};

export type SellerStore = {
  createSeller: (input: CreateSellerInput) => Promise<Seller>;
  getSeller: (sellerId: string) => Promise<Seller | undefined>;
  findSellerByWallet: (walletAddress: string) => Promise<Seller | undefined>;
  getDomainVerification: (sellerId: string, domain: string) => Promise<SellerDomain | undefined>;
  /**
   * Issue a fresh verification/renewal challenge, replacing (invalidating)
   * any prior challenge token. Seller identity, the domain record id, and
   * the current evidence timestamps are preserved; a previously verified
   * domain enters the renewal-pending state until the challenge is met.
   */
  rotateDomainChallenge: (
    sellerId: string,
    domain: string,
    method: SellerDomain["verificationMethod"],
    challengeToken: string,
    issuedAt: string
  ) => Promise<SellerDomain>;
  /**
   * Record accepted evidence with its issue/expiry timestamps, clear any
   * pending renewal, and consume the satisfied challenge by rotating to
   * `nextChallengeToken` so the same evidence cannot be replayed.
   */
  markDomainVerified: (
    sellerId: string,
    domain: string,
    issuance: DomainVerificationIssuance
  ) => Promise<Seller>;
  /**
   * Set the seller lifecycle status. Suspending records when and why;
   * reinstating clears both. Implemented by the store so the status change
   * is atomic with the seller row.
   */
  setSellerStatus: (
    sellerId: string,
    status: SellerStatus,
    reason: PrivilegedReasonInput
  ) => Promise<Seller>;
};

export class InMemorySellerStore implements SellerStore {
  constructor(
    private readonly catalogVersion: InMemoryCatalogVersion = new InMemoryCatalogVersion()
  ) {}

  private readonly sellers = new Map<string, Seller>();
  private readonly byWallet = new Map<string, string>();
  private readonly domains = new Map<string, SellerDomain>();

  async createSeller(input: CreateSellerInput) {
    if (this.byWallet.has(input.walletAddress)) {
      throw new LumenError("VALIDATION_FAILED", "Seller wallet address already exists.");
    }

    const now = new Date().toISOString();
    const seller: Seller = {
      id: `seller_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      displayName: input.displayName,
      walletAddress: input.walletAddress,
      domain: input.domain,
      domainVerifiedAt: null,
      domainVerificationExpiresAt: null,
      status: "active",
      suspendedAt: null,
      suspensionReason: null,
      createdAt: now,
      updatedAt: now
    };

    this.sellers.set(seller.id, seller);
    this.byWallet.set(seller.walletAddress, seller.id);

    return seller;
  }

  async getSeller(sellerId: string) {
    return this.sellers.get(sellerId);
  }

  async findSellerByWallet(walletAddress: string) {
    const sellerId = this.byWallet.get(walletAddress);
    return sellerId === undefined ? undefined : this.sellers.get(sellerId);
  }

  async getDomainVerification(sellerId: string, domain: string) {
    return this.domains.get(`${sellerId}:${domain}`);
  }

  async rotateDomainChallenge(
    sellerId: string,
    domain: string,
    method: SellerDomain["verificationMethod"],
    challengeToken: string,
    issuedAt: string
  ) {
    const key = `${sellerId}:${domain}`;
    const existing = this.domains.get(key);
    const challenge: SellerDomain = {
      id: existing?.id ?? `domain_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      sellerId,
      domain,
      verificationMethod: method,
      challengeToken,
      challengeIssuedAt: issuedAt,
      verifiedAt: existing?.verifiedAt ?? null,
      verificationExpiresAt: existing?.verificationExpiresAt ?? null,
      renewalPendingAt: existing?.verifiedAt ? issuedAt : null,
      createdAt: existing?.createdAt ?? issuedAt,
      updatedAt: issuedAt
    };

    this.domains.set(key, challenge);
    return challenge;
  }

  async markDomainVerified(sellerId: string, domain: string, issuance: DomainVerificationIssuance) {
    const seller = this.sellers.get(sellerId);

    if (seller === undefined || seller.domain !== domain) {
      throw new LumenError("SELLER_NOT_FOUND", "Seller was not found.");
    }

    const updated: Seller = {
      ...seller,
      domainVerifiedAt: issuance.verifiedAt,
      domainVerificationExpiresAt: issuance.verificationExpiresAt,
      updatedAt: issuance.verifiedAt
    };
    const challenge = this.domains.get(`${sellerId}:${domain}`);

    if (challenge !== undefined) {
      this.domains.set(`${sellerId}:${domain}`, {
        ...challenge,
        challengeToken: issuance.nextChallengeToken,
        challengeIssuedAt: issuance.verifiedAt,
        verifiedAt: issuance.verifiedAt,
        verificationExpiresAt: issuance.verificationExpiresAt,
        renewalPendingAt: null,
        updatedAt: issuance.verifiedAt
      });
    }

    this.sellers.set(sellerId, updated);
    return updated;
  }

  async setSellerStatus(
    sellerId: string,
    status: SellerStatus,
    reasonInput: PrivilegedReasonInput
  ) {
    const reason = validatePrivilegedReason(
      status === "suspended" ? "seller.suspend" : "seller.reinstate",
      reasonInput
    );
    const seller = this.sellers.get(sellerId);

    if (seller === undefined) {
      throw new LumenError("SELLER_NOT_FOUND", "Seller was not found.");
    }

    const now = new Date().toISOString();
    const updated: Seller = {
      ...seller,
      status,
      suspendedAt: status === "suspended" ? now : null,
      // Only the stable reason code is stored on the seller; the note lives
      // on the audit record.
      suspensionReason: status === "suspended" ? reason.reasonCode : null,
      updatedAt: now
    };

    this.sellers.set(sellerId, updated);
    // Suspension/reinstatement changes what discovery may return, so it is
    // a searchable catalog change and advances the catalog version.
    this.catalogVersion.advance();
    return updated;
  }
}

export const verifyDomainSchema = z.object({
  method: z.enum(["well-known", "dns"]).default("well-known"),
  evidence: z.string().optional()
});

export type VerifyDomainResult = {
  sellerId: string;
  domain: string;
  method: SellerDomain["verificationMethod"];
  /** Current challenge token; rotated on every challenge issue and on success. */
  challengeToken: string;
  challenge: string;
  /** Whether the persisted evidence is current (unexpired) right now. */
  verified: boolean;
  state: SellerDomainVerificationState;
  domainVerifiedAt: string | null;
  verificationIssuedAt: string | null;
  verificationExpiresAt: string | null;
  challengeIssuedAt: string;
  renewalPendingAt: string | null;
};

export type DomainVerificationStatus = {
  sellerId: string;
  domain: string;
  method: SellerDomain["verificationMethod"] | null;
  verified: boolean;
  state: SellerDomainVerificationState;
  verificationIssuedAt: string | null;
  verificationExpiresAt: string | null;
  renewalPendingAt: string | null;
};

/** Catalog mutations gated on current domain verification by default. */
export const DEFAULT_DOMAIN_VERIFICATION_SENSITIVE_MUTATIONS = [
  "resource.create",
  "resource.update",
  "resource.rollback"
] as const;

export type SellerServiceOptions = {
  /** Clock override for tests; defaults to the wall clock. */
  now?: () => Date;
  /** How long accepted domain evidence stays current. */
  verificationValidityMs?: number;
  /** Window before expiry during which verification reports `expiring`. */
  expiringWithinMs?: number;
  /**
   * Mutations that require current (unexpired) domain verification once a
   * seller has verified. Defaults to
   * {@link DEFAULT_DOMAIN_VERIFICATION_SENSITIVE_MUTATIONS}.
   */
  sensitiveMutations?: readonly string[];
};

function requirePositiveMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new LumenError("VALIDATION_FAILED", `${name} must be a positive duration.`);
  }
  return value;
}

export class SellerService {
  private readonly now: () => Date;
  private readonly verificationValidityMs: number;
  private readonly expiringWithinMs: number;
  private readonly sensitiveMutations: ReadonlySet<string>;

  constructor(
    private readonly store: SellerStore = new InMemorySellerStore(),
    private readonly auditLogService?: AuditLogService,
    options: SellerServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.verificationValidityMs = requirePositiveMs(
      "verificationValidityMs",
      options.verificationValidityMs ?? DEFAULT_SELLER_DOMAIN_VERIFICATION_VALIDITY_MS
    );
    this.expiringWithinMs = requirePositiveMs(
      "expiringWithinMs",
      options.expiringWithinMs ?? DEFAULT_SELLER_DOMAIN_VERIFICATION_EXPIRING_WITHIN_MS
    );
    this.sensitiveMutations = new Set(
      options.sensitiveMutations ?? DEFAULT_DOMAIN_VERIFICATION_SENSITIVE_MUTATIONS
    );
  }

  async createSeller(input: unknown) {
    const seller = createSellerSchema.parse(input);
    assertStellarPublicKey(seller.walletAddress, "walletAddress");
    return this.store.createSeller(seller);
  }

  async getSeller(sellerId: string) {
    const seller = await this.store.getSeller(sellerId);

    if (seller === undefined) {
      throw new LumenError("SELLER_NOT_FOUND", "Seller was not found.");
    }

    return seller;
  }

  /** Suspension state for a seller, for the centralized enforcement helpers. */
  async getSellerStatus(sellerId: string): Promise<SellerSuspensionInfo | null> {
    const seller = await this.store.getSeller(sellerId);
    if (seller === undefined) {
      return null;
    }
    return {
      status: seller.status,
      suspendedAt: seller.suspendedAt,
      suspensionReason: seller.suspensionReason
    };
  }

  /**
   * Central enforcement point for service-level writes and paid operations:
   * throws `SELLER_SUSPENDED` when the seller is suspended and the kind is
   * blocked. Reads and recovery pass through.
   */
  async requireActiveSeller(sellerId: string, kind: SellerOperationKind): Promise<void> {
    const seller = await this.getSeller(sellerId);
    assertSellerNotSuspendedForOperation(seller, kind, sellerId);
  }

  /**
   * Suspend a seller (operator action). Takes effect immediately for every
   * entry point: API keys, existing sessions, and queued work are all gated
   * on the stored status, so no per-route change is needed to enforce it.
   */
  async suspendSeller(sellerId: string, reasonInput: PrivilegedReasonInput) {
    // Fail closed: no valid reason code, no suspension.
    const reason = validatePrivilegedReason("seller.suspend", reasonInput);
    const seller = await this.store.setSellerStatus(sellerId, "suspended", reason);

    await this.auditLogService?.record({
      action: "seller.suspended",
      actorType: "system",
      targetId: seller.id,
      targetType: "seller",
      metadata: {
        reasonCode: reason.reasonCode,
        reasonNote: reason.reasonNote,
        suspendedAt: seller.suspendedAt
      }
    });

    return seller;
  }

  /** Reinstate a suspended seller. Clears the suspension timestamp and reason. */
  async reinstateSeller(sellerId: string, reasonInput: PrivilegedReasonInput) {
    const reason = validatePrivilegedReason("seller.reinstate", reasonInput);
    const seller = await this.store.setSellerStatus(sellerId, "active", reason);

    await this.auditLogService?.record({
      action: "seller.reinstated",
      actorType: "system",
      targetId: seller.id,
      targetType: "seller",
      metadata: { reasonCode: reason.reasonCode, reasonNote: reason.reasonNote }
    });

    return seller;
  }

  /** Whether a seller record's persisted domain evidence is current now. */
  isDomainVerificationCurrent(seller: Seller): boolean {
    return isSellerDomainVerificationCurrent(
      {
        verificationIssuedAt: seller.domainVerifiedAt,
        verificationExpiresAt: seller.domainVerificationExpiresAt
      },
      this.now()
    );
  }

  /** Read-only domain verification lifecycle state; never rotates challenges. */
  async getDomainVerification(sellerId: string): Promise<DomainVerificationStatus> {
    const seller = await this.getSeller(sellerId);
    const record = await this.store.getDomainVerification(seller.id, seller.domain);
    const timestamps = {
      verificationIssuedAt: record?.verifiedAt ?? seller.domainVerifiedAt,
      verificationExpiresAt: record?.verificationExpiresAt ?? seller.domainVerificationExpiresAt,
      renewalPendingAt: record?.renewalPendingAt ?? null
    };
    const now = this.now();

    return {
      sellerId: seller.id,
      domain: seller.domain,
      method: record?.verificationMethod ?? null,
      verified: isSellerDomainVerificationCurrent(timestamps, now),
      state: resolveSellerDomainVerificationState(timestamps, now, this.expiringWithinMs),
      verificationIssuedAt: timestamps.verificationIssuedAt,
      verificationExpiresAt: timestamps.verificationExpiresAt,
      renewalPendingAt: timestamps.renewalPendingAt
    };
  }

  /**
   * Gate a configured sensitive catalog mutation on current domain
   * verification. Sellers that never verified are left to the existing
   * catalog-publication rule; stale (expired) evidence never authorizes a
   * sensitive mutation and must be renewed first.
   */
  async requireCurrentDomainVerification(sellerId: string, mutation: string): Promise<void> {
    if (!this.sensitiveMutations.has(mutation)) {
      return;
    }
    const seller = await this.getSeller(sellerId);
    if (seller.domainVerifiedAt === null) {
      return;
    }
    const status = await this.getDomainVerification(sellerId);
    if (!status.verified) {
      throw new LumenError(
        "SELLER_DOMAIN_UNVERIFIED",
        "Seller domain verification has expired and must be renewed before this change.",
        {
          details: {
            sellerId,
            mutation,
            state: status.state,
            verificationExpiresAt: status.verificationExpiresAt
          }
        }
      );
    }
  }

  async verifyDomain(sellerId: string, input: unknown): Promise<VerifyDomainResult> {
    const seller = await this.getSeller(sellerId);
    const request = verifyDomainSchema.parse(input);
    const now = this.now();
    const existing = await this.store.getDomainVerification(seller.id, seller.domain);

    if (request.evidence !== undefined) {
      const expectedEvidence =
        existing === undefined
          ? undefined
          : `lumenbazaar-domain-verification=${existing.challengeToken}`;

      if (existing !== undefined && request.evidence.includes(expectedEvidence as string)) {
        const verifiedAt = now.toISOString();
        const verificationExpiresAt = new Date(
          now.getTime() + this.verificationValidityMs
        ).toISOString();
        const nextChallengeToken = newChallengeToken();
        const verifiedSeller = await this.store.markDomainVerified(seller.id, seller.domain, {
          verifiedAt,
          verificationExpiresAt,
          nextChallengeToken
        });
        const renewed = existing.verifiedAt !== null;

        await this.auditLogService?.record({
          action: renewed ? "seller.domain.renewed" : "seller.domain.verified",
          actorId: seller.id,
          actorType: "seller",
          targetId: existing.id,
          targetType: "seller_domain",
          metadata: {
            domain: seller.domain,
            method: existing.verificationMethod,
            verified: true,
            verificationIssuedAt: verifiedAt,
            verificationExpiresAt
          }
        });

        return this.verifyResult(seller, {
          method: existing.verificationMethod,
          challengeToken: nextChallengeToken,
          challengeIssuedAt: verifiedAt,
          verifiedAt: verifiedSeller.domainVerifiedAt,
          verificationExpiresAt: verifiedSeller.domainVerificationExpiresAt,
          renewalPendingAt: null
        });
      }

      // Fail closed: stale, rotated-out, or replayed evidence never renews
      // verification and does not disturb the outstanding challenge.
      await this.auditLogService?.record({
        action: "seller.domain.verification_failed",
        actorId: seller.id,
        actorType: "seller",
        targetId: existing?.id ?? seller.id,
        targetType: "seller_domain",
        metadata: {
          domain: seller.domain,
          method: existing?.verificationMethod ?? request.method,
          verified: false
        }
      });

      if (existing !== undefined) {
        return this.verifyResult(seller, {
          method: existing.verificationMethod,
          challengeToken: existing.challengeToken,
          challengeIssuedAt: existing.challengeIssuedAt,
          verifiedAt: existing.verifiedAt,
          verificationExpiresAt: existing.verificationExpiresAt,
          renewalPendingAt: existing.renewalPendingAt
        });
      }
    }

    // No (acceptable) evidence: issue a fresh challenge. Rotating on every
    // issue invalidates every prior challenge token.
    const issuedAt = now.toISOString();
    const challenge = await this.store.rotateDomainChallenge(
      seller.id,
      seller.domain,
      request.method,
      newChallengeToken(),
      issuedAt
    );
    const renewal = challenge.verifiedAt !== null;

    await this.auditLogService?.record({
      action: renewal
        ? "seller.domain.renewal_challenge_created"
        : "seller.domain.challenge_created",
      actorId: seller.id,
      actorType: "seller",
      targetId: challenge.id,
      targetType: "seller_domain",
      metadata: {
        domain: seller.domain,
        method: challenge.verificationMethod,
        verified: isSellerDomainVerificationCurrent(
          {
            verificationIssuedAt: challenge.verifiedAt,
            verificationExpiresAt: challenge.verificationExpiresAt
          },
          now
        ),
        verificationExpiresAt: challenge.verificationExpiresAt
      }
    });

    return this.verifyResult(seller, {
      method: challenge.verificationMethod,
      challengeToken: challenge.challengeToken,
      challengeIssuedAt: challenge.challengeIssuedAt,
      verifiedAt: challenge.verifiedAt,
      verificationExpiresAt: challenge.verificationExpiresAt,
      renewalPendingAt: challenge.renewalPendingAt
    });
  }

  private verifyResult(
    seller: Seller,
    fields: {
      method: SellerDomain["verificationMethod"];
      challengeToken: string;
      challengeIssuedAt: string;
      verifiedAt: string | null;
      verificationExpiresAt: string | null;
      renewalPendingAt: string | null;
    }
  ): VerifyDomainResult {
    const timestamps = {
      verificationIssuedAt: fields.verifiedAt,
      verificationExpiresAt: fields.verificationExpiresAt,
      renewalPendingAt: fields.renewalPendingAt
    };
    const now = this.now();

    return {
      sellerId: seller.id,
      domain: seller.domain,
      method: fields.method,
      challengeToken: fields.challengeToken,
      challenge: `lumenbazaar-domain-verification=${fields.challengeToken}`,
      verified: isSellerDomainVerificationCurrent(timestamps, now),
      state: resolveSellerDomainVerificationState(timestamps, now, this.expiringWithinMs),
      domainVerifiedAt: fields.verifiedAt,
      verificationIssuedAt: fields.verifiedAt,
      verificationExpiresAt: fields.verificationExpiresAt,
      challengeIssuedAt: fields.challengeIssuedAt,
      renewalPendingAt: fields.renewalPendingAt
    };
  }

  getStore() {
    return this.store;
  }
}

function newChallengeToken(): string {
  return `lumenbazaar-${randomUUID().replaceAll("-", "")}`;
}
