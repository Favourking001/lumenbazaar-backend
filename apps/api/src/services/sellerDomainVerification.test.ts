import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { AuditLogService } from "./audit.js";
import { ResourceService } from "./resources.js";
import { SellerService, type SellerServiceOptions } from "./sellers.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-01-01T00:00:00.000Z");

function makeService(options: SellerServiceOptions = {}) {
  let now = new Date(T0);
  const auditLogService = new AuditLogService();
  const service = new SellerService(undefined, auditLogService, {
    now: () => new Date(now),
    verificationValidityMs: 90 * DAY_MS,
    expiringWithinMs: 14 * DAY_MS,
    ...options
  });
  return {
    service,
    auditLogService,
    setNow(next: Date) {
      now = new Date(next);
    },
    advanceMs(ms: number) {
      now = new Date(now.getTime() + ms);
    }
  };
}

async function createVerifiedSeller(service: SellerService) {
  const seller = await service.createSeller({
    displayName: "Weather Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  const challenge = await service.verifyDomain(seller.id, { method: "dns" });
  const verified = await service.verifyDomain(seller.id, { evidence: challenge.challenge });
  return { seller, challenge, verified };
}

function resourceInput(sellerId: string) {
  return {
    sellerId,
    type: "http",
    name: "Paid Weather API",
    description: "Returns current weather for a city.",
    url: "https://seller.example/weather/Lagos",
    routeTemplate: "/weather/{city}",
    network: "stellar:testnet",
    payTo: localIssuerPublicKey,
    assetCode: "usdc",
    assetIssuer: localIssuerPublicKey,
    amount: "0.0500000",
    inputSchema: { type: "object", properties: { city: { type: "string" } } },
    outputSchema: { type: "object" },
    extensions: { bazaar: true }
  };
}

describe("seller domain verification expiry and renewal", () => {
  it("persists issue and expiry timestamps and reports active state", async () => {
    const { service } = makeService();
    const { seller, verified } = await createVerifiedSeller(service);

    expect(verified).toMatchObject({
      verified: true,
      state: "active",
      verificationIssuedAt: T0.toISOString(),
      verificationExpiresAt: new Date(T0.getTime() + 90 * DAY_MS).toISOString(),
      domainVerifiedAt: T0.toISOString(),
      renewalPendingAt: null
    });
    await expect(service.getSeller(seller.id)).resolves.toMatchObject({
      domainVerifiedAt: T0.toISOString(),
      domainVerificationExpiresAt: new Date(T0.getTime() + 90 * DAY_MS).toISOString()
    });
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      verified: true,
      state: "active",
      method: "dns"
    });
  });

  it("moves active -> expiring -> expired across the time boundary", async () => {
    const { service, setNow } = makeService();
    const { seller } = await createVerifiedSeller(service);
    const expiry = T0.getTime() + 90 * DAY_MS;

    setNow(new Date(expiry - 14 * DAY_MS - 1));
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      state: "active",
      verified: true
    });

    setNow(new Date(expiry - 14 * DAY_MS));
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      state: "expiring",
      verified: true
    });

    setNow(new Date(expiry - 1));
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      state: "expiring",
      verified: true
    });

    setNow(new Date(expiry));
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      state: "expired",
      verified: false
    });

    setNow(new Date(expiry + DAY_MS));
    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      state: "expired",
      verified: false
    });
  });

  it("rotates renewal challenges and rejects replay of prior challenges", async () => {
    const { service, advanceMs } = makeService();
    const { seller, challenge: initialChallenge, verified } = await createVerifiedSeller(service);

    // The satisfied initial challenge is consumed: replaying it after
    // expiry must not renew verification.
    advanceMs(91 * DAY_MS);
    const replay = await service.verifyDomain(seller.id, {
      evidence: initialChallenge.challenge
    });
    expect(replay).toMatchObject({ verified: false, state: "expired" });

    // Requesting renewal rotates the challenge and enters renewal-pending.
    const renewal = await service.verifyDomain(seller.id, { method: "dns" });
    expect(renewal).toMatchObject({ verified: false, state: "renewal-pending" });
    expect(renewal.challengeToken).not.toBe(verified.challengeToken);
    expect(renewal.renewalPendingAt).not.toBeNull();

    // Rotating again invalidates the previous renewal challenge.
    const rotated = await service.verifyDomain(seller.id, { method: "dns" });
    expect(rotated.challengeToken).not.toBe(renewal.challengeToken);
    const stale = await service.verifyDomain(seller.id, { evidence: renewal.challenge });
    expect(stale).toMatchObject({ verified: false, state: "renewal-pending" });

    // Only the current challenge renews.
    const renewed = await service.verifyDomain(seller.id, { evidence: rotated.challenge });
    expect(renewed).toMatchObject({ verified: true, state: "active", renewalPendingAt: null });
    expect(renewed.verificationExpiresAt).toBe(
      new Date(T0.getTime() + 91 * DAY_MS + 90 * DAY_MS).toISOString()
    );
  });

  it("renewal preserves seller identity and audit history", async () => {
    const { service, auditLogService, advanceMs } = makeService();
    const { seller } = await createVerifiedSeller(service);
    const before = await service.getSeller(seller.id);

    advanceMs(100 * DAY_MS);
    const renewal = await service.verifyDomain(seller.id, {});
    await service.verifyDomain(seller.id, { evidence: renewal.challenge });

    const after = await service.getSeller(seller.id);
    expect(after.id).toBe(before.id);
    expect(after.walletAddress).toBe(before.walletAddress);
    expect(after.domain).toBe(before.domain);
    expect(after.createdAt).toBe(before.createdAt);

    const actions = (await auditLogService.list()).map((record) => record.action);
    expect(actions).toEqual([
      "seller.domain.challenge_created",
      "seller.domain.verified",
      "seller.domain.renewal_challenge_created",
      "seller.domain.renewed"
    ]);
  });

  it("gates configured sensitive catalog mutations when verification is expired", async () => {
    const { service, advanceMs } = makeService();
    const { seller } = await createVerifiedSeller(service);
    const resourceService = new ResourceService(loadConfig(), service);

    const resource = await resourceService.createResource(resourceInput(seller.id));
    const updated = await resourceService.updateResource(resource.id, {
      name: "Paid Forecast API",
      version: 1,
      reasonCode: "metadata_update"
    });
    expect(updated.version).toBe(2);

    advanceMs(90 * DAY_MS); // exactly at expiry
    await expect(resourceService.createResource(resourceInput(seller.id))).rejects.toMatchObject({
      code: "SELLER_DOMAIN_UNVERIFIED",
      details: { mutation: "resource.create", state: "expired" }
    });
    await expect(
      resourceService.updateResource(resource.id, {
        name: "Stale",
        version: 2,
        reasonCode: "metadata_update"
      })
    ).rejects.toMatchObject({
      code: "SELLER_DOMAIN_UNVERIFIED",
      details: { mutation: "resource.update" }
    });
    await expect(
      resourceService.rollbackResource(resource.id, 1, undefined, {
        reason: { reasonCode: "seller_request" }
      })
    ).rejects.toMatchObject({
      code: "SELLER_DOMAIN_UNVERIFIED",
      details: { mutation: "resource.rollback" }
    });

    // Renewal lifts the gate.
    const renewal = await service.verifyDomain(seller.id, {});
    await service.verifyDomain(seller.id, { evidence: renewal.challenge });
    await expect(resourceService.createResource(resourceInput(seller.id))).resolves.toMatchObject({
      sellerId: seller.id
    });
  });

  it("does not gate mutations outside the configured sensitive set", async () => {
    const { service, advanceMs } = makeService({ sensitiveMutations: ["resource.create"] });
    const { seller } = await createVerifiedSeller(service);
    const resourceService = new ResourceService(loadConfig(), service);
    const resource = await resourceService.createResource(resourceInput(seller.id));

    advanceMs(91 * DAY_MS);
    await expect(resourceService.createResource(resourceInput(seller.id))).rejects.toMatchObject({
      code: "SELLER_DOMAIN_UNVERIFIED"
    });
    await expect(
      resourceService.updateResource(resource.id, {
        name: "Still allowed",
        version: 1,
        reasonCode: "metadata_update"
      })
    ).resolves.toMatchObject({ name: "Still allowed" });
    await expect(
      service.requireCurrentDomainVerification(seller.id, "resource.delete")
    ).resolves.toBeUndefined();
  });

  it("reports unverified state and never-verified sellers are not expiry-gated", async () => {
    const { service } = makeService();
    const seller = await service.createSeller({
      displayName: "New Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    await expect(service.getDomainVerification(seller.id)).resolves.toMatchObject({
      verified: false,
      state: "unverified",
      verificationIssuedAt: null,
      verificationExpiresAt: null
    });
    await expect(
      service.requireCurrentDomainVerification(seller.id, "resource.create")
    ).resolves.toBeUndefined();
  });
});
