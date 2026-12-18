import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { buildApiApp } from "../app.js";
import { AuditLogService, InMemoryAuditLogStore } from "./audit.js";
import { InMemoryResourceStore, ResourceService } from "./resources.js";
import { SellerService } from "./sellers.js";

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
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    extensions: {}
  };
}

async function setup() {
  const auditLogStore = new InMemoryAuditLogStore();
  const auditLogService = new AuditLogService(auditLogStore);
  const sellerService = new SellerService(undefined, auditLogService);
  const resourceService = new ResourceService(
    loadConfig({ STELLAR_TESTNET_USDC_ISSUER: localIssuerPublicKey }),
    sellerService,
    new InMemoryResourceStore(),
    undefined,
    auditLogService
  );
  const seller = await sellerService.createSeller({
    displayName: "Weather Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  const resource = await resourceService.createResource(resourceInput(seller.id));
  return { auditLogStore, sellerService, resourceService, seller, resource };
}

const invalid = { code: "VALIDATION_FAILED" };

describe("privileged mutation reason codes (service)", () => {
  it("rejects seller suspend/reinstate without a valid reason and records valid ones", async () => {
    const { auditLogStore, sellerService, seller } = await setup();

    await expect(sellerService.suspendSeller(seller.id, {} as never)).rejects.toMatchObject(
      invalid
    );
    await expect(
      sellerService.suspendSeller(seller.id, { reasonCode: "content_correction" })
    ).rejects.toMatchObject(invalid);
    await expect(sellerService.getSeller(seller.id)).resolves.toMatchObject({
      status: "active",
      suspensionReason: null
    });

    const suspended = await sellerService.suspendSeller(seller.id, {
      reasonCode: "fraud_suspected",
      reasonNote: "token=supersecretvalue seen in reports"
    });
    // Only the stable code is stored/exposed on the seller.
    expect(suspended.suspensionReason).toBe("fraud_suspected");

    await expect(sellerService.reinstateSeller(seller.id, {} as never)).rejects.toMatchObject(
      invalid
    );
    await expect(sellerService.getSeller(seller.id)).resolves.toMatchObject({
      status: "suspended"
    });

    const reinstated = await sellerService.reinstateSeller(seller.id, {
      reasonCode: "appeal_approved"
    });
    expect(reinstated.status).toBe("active");
    expect(reinstated.suspensionReason).toBeNull();

    const logs = await auditLogStore.list();
    const suspendLog = logs.find((log) => log.action === "seller.suspended");
    expect(suspendLog?.metadata).toMatchObject({ reasonCode: "fraud_suspected" });
    expect(String(suspendLog?.metadata.reasonNote)).not.toContain("supersecretvalue");
    expect(logs.find((log) => log.action === "seller.reinstated")?.metadata).toMatchObject({
      reasonCode: "appeal_approved",
      reasonNote: null
    });
  });

  it("rejects resource update/rollback/delete/restore without a valid reason, with no state change", async () => {
    const { resourceService, resource } = await setup();

    await expect(
      resourceService.updateResource(resource.id, { name: "v2", version: 1 })
    ).rejects.toMatchObject(invalid);
    await expect(
      resourceService.updateResource(resource.id, {
        name: "v2",
        version: 1,
        reasonCode: "policy_violation"
      })
    ).rejects.toMatchObject(invalid);
    await expect(
      resourceService.deleteResource(resource.id, undefined, { expectedVersion: 1 })
    ).rejects.toMatchObject(invalid);
    await expect(
      resourceService.rollbackResource(resource.id, 1, undefined, { expectedVersion: 1 })
    ).rejects.toMatchObject(invalid);
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      name: "Paid Weather API",
      version: 1
    });
    expect((await resourceService.getResource(resource.id)).deletedAt ?? null).toBeNull();

    const updated = await resourceService.updateResource(resource.id, {
      name: "v2",
      version: 1,
      reasonCode: "content_correction",
      reasonNote: "fixing the listing name"
    });
    expect(updated.version).toBe(2);
    // Reason fields never leak onto the resource itself.
    expect(updated).not.toHaveProperty("reasonCode");
    expect(updated).not.toHaveProperty("reasonNote");

    await expect(
      resourceService.rollbackResource(resource.id, 1, undefined, {
        expectedVersion: 2,
        reason: { reasonCode: "nope" }
      })
    ).rejects.toMatchObject(invalid);
    const rolledBack = await resourceService.rollbackResource(resource.id, 1, undefined, {
      expectedVersion: 2,
      reason: { reasonCode: "defective_update" }
    });
    expect(rolledBack.resource.version).toBe(3);

    const deleted = await resourceService.deleteResource(resource.id, undefined, {
      expectedVersion: 3,
      reason: { reasonCode: "seller_request" }
    });
    expect(deleted.deletedAt).not.toBeNull();

    await expect(
      resourceService.restoreResource(resource.id, undefined, { expectedVersion: 4 })
    ).rejects.toMatchObject(invalid);
    const restored = await resourceService.restoreResource(resource.id, undefined, {
      expectedVersion: 4,
      reason: { reasonCode: "accidental_deletion" }
    });
    expect(restored.deletedAt).toBeNull();
  });

  it("persists safe reason metadata on audit records for every resource operation", async () => {
    const { auditLogStore, resourceService, resource } = await setup();

    await resourceService.updateResource(resource.id, {
      name: "v2",
      version: 1,
      reasonCode: "moderation_action",
      reasonNote: "password=hunter2hunter2 in listing"
    });
    await resourceService.rollbackResource(resource.id, 1, undefined, {
      expectedVersion: 2,
      reason: { reasonCode: "incident_recovery" }
    });
    await resourceService.deleteResource(resource.id, undefined, {
      expectedVersion: 3,
      reason: { reasonCode: "duplicate_listing" }
    });
    await resourceService.restoreResource(resource.id, undefined, {
      expectedVersion: 4,
      reason: { reasonCode: "moderation_reversed" }
    });

    const logs = await auditLogStore.list();
    const byAction = new Map(logs.map((log) => [log.action, log]));
    expect(byAction.get("resource.update")?.metadata).toMatchObject({
      reasonCode: "moderation_action"
    });
    expect(String(byAction.get("resource.update")?.metadata.reasonNote)).not.toContain(
      "hunter2hunter2"
    );
    expect(byAction.get("resource.rollback")?.metadata).toMatchObject({
      reasonCode: "incident_recovery",
      reasonNote: null
    });
    expect(byAction.get("resource.soft_delete")?.metadata).toMatchObject({
      reasonCode: "duplicate_listing"
    });
    expect(byAction.get("resource.restore")?.metadata).toMatchObject({
      reasonCode: "moderation_reversed"
    });
  });

  it("enforces the note length bound at the service entry point", async () => {
    const { resourceService, resource } = await setup();
    await expect(
      resourceService.updateResource(resource.id, {
        name: "v2",
        version: 1,
        reasonCode: "content_correction",
        reasonNote: "x".repeat(501)
      })
    ).rejects.toMatchObject(invalid);
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({ version: 1 });
  });
});

describe("privileged mutation reason codes (routes)", () => {
  it("rejects privileged mutations without a valid reason and accepts valid ones", async () => {
    const { sellerService, resourceService, resource } = await setup();
    const app = buildApiApp({ logger: false, sellerService, resourceService });
    const url = `/v1/resources/${resource.id}`;

    const noReason = await app.inject({
      method: "PATCH",
      url,
      payload: { name: "v2", version: 1 }
    });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json().error.code).toBe("VALIDATION_FAILED");

    const badReason = await app.inject({
      method: "PATCH",
      url,
      payload: { name: "v2", version: 1, reasonCode: "whatever" }
    });
    expect(badReason.statusCode).toBe(400);

    const updated = await app.inject({
      method: "PATCH",
      url,
      payload: { name: "v2", version: 1, reasonCode: "content_correction" }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ name: "v2", version: 2 });
    expect(updated.json()).not.toHaveProperty("reasonCode");

    const rollbackNoReason = await app.inject({
      method: "POST",
      url: `${url}/rollback`,
      headers: { "if-match": "2" },
      payload: { version: 1 }
    });
    expect(rollbackNoReason.statusCode).toBe(400);

    const rolledBack = await app.inject({
      method: "POST",
      url: `${url}/rollback`,
      headers: { "if-match": "2" },
      payload: { version: 1, reasonCode: "defective_update" }
    });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json().resource.version).toBe(3);

    const deleteNoReason = await app.inject({
      method: "DELETE",
      url,
      headers: { "if-match": "3" }
    });
    expect(deleteNoReason.statusCode).toBe(400);

    const deleted = await app.inject({
      method: "DELETE",
      url,
      headers: { "if-match": "3", "x-reason-code": "seller_request" }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().deletedAt).not.toBeNull();

    const restoreNoReason = await app.inject({
      method: "POST",
      url: `${url}/restore`,
      headers: { "if-match": "4" },
      payload: {}
    });
    expect(restoreNoReason.statusCode).toBe(400);

    const restored = await app.inject({
      method: "POST",
      url: `${url}/restore`,
      headers: { "if-match": "4" },
      payload: { reasonCode: "accidental_deletion", reasonNote: "deleted by mistake" }
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().deletedAt).toBeNull();

    await app.close();
  });
});
