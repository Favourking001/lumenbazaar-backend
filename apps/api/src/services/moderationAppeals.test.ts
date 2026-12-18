import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { AuditLogService, InMemoryAuditLogStore } from "./audit.js";
import {
  InMemoryModerationAppealStore,
  ModerationAppealService,
  isValidAppealTransition,
  type ReviewerActor,
  type SellerActor
} from "./moderationAppeals.js";
import { InMemoryResourceStore, ResourceService } from "./resources.js";
import { SellerService } from "./sellers.js";

const reviewer: ReviewerActor = { kind: "reviewer", reviewerId: "reviewer_1" };
const otherReviewer: ReviewerActor = { kind: "reviewer", reviewerId: "reviewer_2" };

async function setup() {
  const auditStore = new InMemoryAuditLogStore();
  const audit = new AuditLogService(auditStore);
  const sellerService = new SellerService(undefined, audit);
  const resourceStore = new InMemoryResourceStore();
  const resourceService = new ResourceService(
    loadConfig(),
    sellerService,
    resourceStore,
    undefined,
    audit
  );
  const appeals = new ModerationAppealService(
    new InMemoryModerationAppealStore(resourceStore),
    audit
  );
  const seller = await sellerService.createSeller({
    displayName: "Weather Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  const otherSeller = await sellerService.createSeller({
    displayName: "Other Seller",
    walletAddress: "GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVVNRYANMDW2G3QOF2VCR4DQSQE",
    domain: "other.example"
  });
  const resource = await resourceService.createResource({
    sellerId: seller.id,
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
  });
  const sellerActor: SellerActor = { kind: "seller", sellerId: seller.id };
  const otherSellerActor: SellerActor = { kind: "seller", sellerId: otherSeller.id };
  return {
    auditStore,
    appeals,
    resource,
    resourceService,
    seller,
    sellerActor,
    otherSellerActor
  };
}

async function quarantinedAppeal() {
  const ctx = await setup();
  await ctx.appeals.quarantineResource(ctx.resource.id, reviewer, {
    reasonCode: "policy_violation"
  });
  const appeal = await ctx.appeals.submitAppeal(ctx.resource.id, ctx.sellerActor, {
    reasonCode: "policy_misapplied",
    statement: "This resource complies with the policy.",
    idempotencyKey: "appeal-key-0001"
  });
  return { ...ctx, appeal };
}

describe("moderation appeal state machine", () => {
  it("defines valid and invalid transitions, with terminal states closed", () => {
    expect(isValidAppealTransition("submitted", "under_review")).toBe(true);
    expect(isValidAppealTransition("submitted", "accepted")).toBe(true);
    expect(isValidAppealTransition("under_review", "rejected")).toBe(true);
    expect(isValidAppealTransition("under_review", "withdrawn")).toBe(true);
    expect(isValidAppealTransition("under_review", "submitted")).toBe(false);
    for (const terminal of ["accepted", "rejected", "withdrawn"] as const) {
      for (const next of [
        "submitted",
        "under_review",
        "accepted",
        "rejected",
        "withdrawn"
      ] as const) {
        expect(isValidAppealTransition(terminal, next)).toBe(false);
      }
    }
  });

  it("quarantines, appeals without republishing, and restores only on acceptance", async () => {
    const { appeals, appeal, resource, resourceService, sellerActor } = await quarantinedAppeal();

    expect(appeal.status).toBe("submitted");
    // Submission must not republish: still quarantined and unavailable.
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      status: "quarantined",
      quarantineReasonCode: "policy_violation",
      statusBeforeQuarantine: "active"
    });
    await expect(resourceService.listResources({ status: "active" })).resolves.toMatchObject({
      resources: []
    });

    const reviewing = await appeals.startReview(appeal.id, reviewer, {});
    expect(reviewing.status).toBe("under_review");
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      status: "quarantined"
    });

    const accepted = await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "accepted",
      reasonCode: "appeal_upheld"
    });
    expect(accepted).toMatchObject({ status: "accepted", reviewerId: "reviewer_1" });
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      status: "active",
      quarantinedAt: null,
      quarantineReasonCode: null,
      statusBeforeQuarantine: null
    });

    const { transitions } = await appeals.getAppeal(appeal.id, sellerActor);
    expect(transitions.map((t) => [t.fromStatus, t.toStatus, t.actorType])).toEqual([
      [null, "submitted", "seller"],
      ["submitted", "under_review", "reviewer"],
      ["under_review", "accepted", "reviewer"]
    ]);
  });

  it("keeps the resource quarantined on rejection and withdrawal", async () => {
    const rejected = await quarantinedAppeal();
    await rejected.appeals.decideAppeal(rejected.appeal.id, reviewer, {
      decision: "rejected",
      reasonCode: "policy_violation_confirmed"
    });
    await expect(rejected.resourceService.getResource(rejected.resource.id)).resolves.toMatchObject(
      { status: "quarantined" }
    );

    const withdrawn = await quarantinedAppeal();
    const result = await withdrawn.appeals.withdrawAppeal(
      withdrawn.appeal.id,
      withdrawn.sellerActor,
      {}
    );
    expect(result.status).toBe("withdrawn");
    await expect(
      withdrawn.resourceService.getResource(withdrawn.resource.id)
    ).resolves.toMatchObject({ status: "quarantined" });
  });

  it("rejects invalid transitions out of terminal states", async () => {
    const { appeals, appeal, sellerActor } = await quarantinedAppeal();
    await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "rejected",
      reasonCode: "insufficient_evidence"
    });
    await expect(
      appeals.decideAppeal(appeal.id, otherReviewer, {
        decision: "accepted",
        reasonCode: "appeal_upheld"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(appeals.startReview(appeal.id, reviewer, {})).rejects.toMatchObject({
      code: "CONFLICT"
    });
    await expect(appeals.withdrawAppeal(appeal.id, sellerActor, {})).rejects.toMatchObject({
      code: "CONFLICT"
    });
  });

  it("requires a quarantined resource and seller ownership to appeal", async () => {
    const { appeals, resource, sellerActor, otherSellerActor } = await setup();
    await expect(
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "other",
        statement: "Please review.",
        idempotencyKey: "appeal-key-0002"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await appeals.quarantineResource(resource.id, reviewer, { reasonCode: "unsafe_target" });
    await expect(
      appeals.submitAppeal(resource.id, otherSellerActor, {
        reasonCode: "other",
        statement: "Not my resource.",
        idempotencyKey: "appeal-key-0003"
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      appeals.submitAppeal("resource_missing", sellerActor, {
        reasonCode: "other",
        statement: "Missing.",
        idempotencyKey: "appeal-key-0004"
      })
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  });

  it("separates seller and reviewer permissions", async () => {
    const { appeals, appeal, resource, seller, sellerActor, otherSellerActor } =
      await quarantinedAppeal();

    // Sellers cannot quarantine, review, or decide.
    await expect(
      appeals.quarantineResource(resource.id, sellerActor, { reasonCode: "other" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(appeals.startReview(appeal.id, sellerActor, {})).rejects.toMatchObject({
      code: "FORBIDDEN"
    });
    await expect(
      appeals.decideAppeal(appeal.id, sellerActor, {
        decision: "accepted",
        reasonCode: "appeal_upheld"
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Reviewers cannot submit or withdraw appeals.
    await expect(
      appeals.submitAppeal(resource.id, reviewer, {
        reasonCode: "other",
        statement: "Reviewer appeal.",
        idempotencyKey: "appeal-key-0005"
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(appeals.withdrawAppeal(appeal.id, reviewer, {})).rejects.toMatchObject({
      code: "FORBIDDEN"
    });

    // A reviewer who is the owning seller cannot decide their own appeal.
    await expect(
      appeals.decideAppeal(
        appeal.id,
        { kind: "reviewer", reviewerId: seller.id },
        { decision: "accepted", reasonCode: "appeal_upheld" }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Another seller cannot read or withdraw the appeal.
    await expect(appeals.getAppeal(appeal.id, otherSellerActor)).rejects.toMatchObject({
      code: "FORBIDDEN"
    });
    await expect(appeals.withdrawAppeal(appeal.id, otherSellerActor, {})).rejects.toMatchObject({
      code: "FORBIDDEN"
    });
    await expect(
      appeals.listAppealsForResource(resource.id, otherSellerActor)
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("blocks seller updates and rollback while quarantined", async () => {
    const { resource, resourceService, sellerActor } = await quarantinedAppeal();
    const current = await resourceService.getResource(resource.id);
    await expect(
      resourceService.updateResource(
        resource.id,
        { status: "active" },
        { sellerId: sellerActor.sellerId, auditable: true },
        { expectedVersion: current.version }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      resourceService.updateResource(
        resource.id,
        { name: "Renamed" },
        { sellerId: sellerActor.sellerId, auditable: true },
        { expectedVersion: current.version }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      resourceService.rollbackResource(
        resource.id,
        1,
        { sellerId: sellerActor.sellerId, auditable: true },
        { expectedVersion: current.version }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(resourceService.getResource(resource.id)).resolves.toMatchObject({
      status: "quarantined"
    });
  });

  it("replays duplicate submissions idempotently and rejects key reuse with a different payload", async () => {
    const { appeals, appeal, resource, sellerActor } = await quarantinedAppeal();
    const replay = await appeals.submitAppeal(resource.id, sellerActor, {
      reasonCode: "policy_misapplied",
      statement: "This resource complies with the policy.",
      idempotencyKey: "appeal-key-0001"
    });
    expect(replay.id).toBe(appeal.id);
    await expect(appeals.listAppealsForResource(resource.id, sellerActor)).resolves.toHaveLength(1);

    await expect(
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "remediated",
        statement: "Different payload, same key.",
        idempotencyKey: "appeal-key-0001"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // A second open appeal under a fresh key is also rejected.
    await expect(
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "remediated",
        statement: "Second open appeal.",
        idempotencyKey: "appeal-key-0006"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("replays a duplicate decision with the same idempotency key without new history", async () => {
    const { appeals, appeal, sellerActor } = await quarantinedAppeal();
    const decided = await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "rejected",
      reasonCode: "policy_violation_confirmed",
      idempotencyKey: "decision-key-01"
    });
    const replay = await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "rejected",
      reasonCode: "policy_violation_confirmed",
      idempotencyKey: "decision-key-01"
    });
    expect(replay).toEqual(decided);
    const { transitions } = await appeals.getAppeal(appeal.id, sellerActor);
    expect(transitions).toHaveLength(2);

    // The same key cannot be replayed as a different decision.
    await expect(
      appeals.decideAppeal(appeal.id, reviewer, {
        decision: "accepted",
        reasonCode: "appeal_upheld",
        idempotencyKey: "decision-key-01"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("lets exactly one of two concurrent decisions win", async () => {
    const { appeals, appeal, resource, resourceService, sellerActor } = await quarantinedAppeal();
    const results = await Promise.allSettled([
      appeals.decideAppeal(appeal.id, reviewer, {
        decision: "accepted",
        reasonCode: "appeal_upheld",
        idempotencyKey: "decision-key-a1"
      }),
      appeals.decideAppeal(appeal.id, otherReviewer, {
        decision: "rejected",
        reasonCode: "policy_violation_confirmed",
        idempotencyKey: "decision-key-b1"
      })
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "CONFLICT" });

    const { appeal: final, transitions } = await appeals.getAppeal(appeal.id, sellerActor);
    expect(["accepted", "rejected"]).toContain(final.status);
    // Exactly one decision transition was recorded.
    expect(
      transitions.filter((t) => t.toStatus === "accepted" || t.toStatus === "rejected")
    ).toHaveLength(1);
    const stored = await resourceService.getResource(resource.id);
    expect(stored.status).toBe(final.status === "accepted" ? "active" : "quarantined");
  });

  it("lets exactly one of two concurrent submissions win", async () => {
    const { appeals, resource, sellerActor } = await setup();
    await appeals.quarantineResource(resource.id, reviewer, { reasonCode: "duplicate_content" });
    const results = await Promise.allSettled([
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "factual_error",
        statement: "First.",
        idempotencyKey: "appeal-key-a001"
      }),
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "factual_error",
        statement: "Second.",
        idempotencyKey: "appeal-key-b001"
      })
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    await expect(appeals.listAppealsForResource(resource.id, sellerActor)).resolves.toHaveLength(1);
  });

  it("keeps transition history immutable and audited", async () => {
    const { appeals, appeal, auditStore, sellerActor } = await quarantinedAppeal();
    await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "accepted",
      reasonCode: "remediation_verified"
    });

    const first = await appeals.getAppeal(appeal.id, sellerActor);
    expect(Object.isFrozen(first.transitions[0])).toBe(true);
    // Mutating a returned copy must not rewrite stored history.
    const mutable = first.transitions[0] as { toStatus: string };
    try {
      mutable.toStatus = "rejected";
    } catch {
      // Frozen objects throw in strict mode; either way history is intact.
    }
    const second = await appeals.getAppeal(appeal.id, sellerActor);
    expect(second.transitions.map((t) => t.toStatus)).toEqual(["submitted", "accepted"]);

    const auditActions = (await auditStore.list()).map((record) => record.action);
    expect(auditActions).toContain("resource.quarantined");
    expect(auditActions).toContain("resource.appeal.submitted");
    expect(auditActions).toContain("resource.appeal.accepted");
    const decisionAudit = (await auditStore.list()).find(
      (record) => record.action === "resource.appeal.accepted"
    );
    expect(decisionAudit).toMatchObject({
      actorType: "reviewer",
      actorId: "reviewer_1",
      metadata: { reasonCode: "remediation_verified" }
    });
  });

  it("fails closed on unknown reason codes and double quarantine", async () => {
    const { appeals, resource, sellerActor } = await setup();
    await expect(
      appeals.quarantineResource(resource.id, reviewer, { reasonCode: "not_a_reason" })
    ).rejects.toThrow();
    await appeals.quarantineResource(resource.id, reviewer, { reasonCode: "other" });
    await expect(
      appeals.quarantineResource(resource.id, reviewer, { reasonCode: "other" })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      appeals.submitAppeal(resource.id, sellerActor, {
        reasonCode: "not_a_reason",
        statement: "Bad code.",
        idempotencyKey: "appeal-key-0007"
      })
    ).rejects.toThrow();
  });

  it("allows a new appeal after a rejected one while still quarantined", async () => {
    const { appeals, appeal, resource, sellerActor } = await quarantinedAppeal();
    await appeals.decideAppeal(appeal.id, reviewer, {
      decision: "rejected",
      reasonCode: "insufficient_evidence"
    });
    const second = await appeals.submitAppeal(resource.id, sellerActor, {
      reasonCode: "remediated",
      statement: "Now with evidence.",
      idempotencyKey: "appeal-key-0008"
    });
    expect(second.status).toBe("submitted");
    expect(second.id).not.toBe(appeal.id);
  });
});
