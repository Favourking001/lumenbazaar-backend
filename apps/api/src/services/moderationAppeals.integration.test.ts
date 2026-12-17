import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { buildApiApp } from "../app.js";
import { AuditLogService, InMemoryAuditLogStore } from "./audit.js";
import { InMemoryModerationAppealStore, ModerationAppealService } from "./moderationAppeals.js";
import { InMemoryResourceStore, ResourceService } from "./resources.js";
import { InMemorySellerApiKeyStore, SellerApiKeyService } from "./sellerApiKeys.js";
import { SellerService } from "./sellers.js";

const REVIEWER_TOKEN = "test-reviewer-token-not-a-secret";
const reviewerHeaders = {
  "x-reviewer-token": REVIEWER_TOKEN,
  "x-reviewer-id": "reviewer_1"
};

/**
 * End-to-end appeal lifecycle over HTTP: reviewer quarantines, the owning
 * seller appeals with a scoped API key (without republishing), a reviewer
 * decides, and seller/reviewer credentials cannot substitute for each
 * other. Synthetic data only.
 */
async function setup(reviewerToken: string | null = REVIEWER_TOKEN) {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.MODERATION_REVIEWER_TOKEN;
  if (reviewerToken !== null) {
    env.MODERATION_REVIEWER_TOKEN = reviewerToken;
  }
  const config = loadConfig(env);
  const audit = new AuditLogService(new InMemoryAuditLogStore());
  const sellerService = new SellerService(undefined, audit);
  const resourceStore = new InMemoryResourceStore();
  const resourceService = new ResourceService(
    config,
    sellerService,
    resourceStore,
    undefined,
    audit
  );
  const sellerApiKeyService = new SellerApiKeyService(
    new InMemorySellerApiKeyStore(),
    audit,
    undefined,
    (sellerId) => sellerService.getSellerStatus(sellerId)
  );
  const moderationAppealService = new ModerationAppealService(
    new InMemoryModerationAppealStore(resourceStore),
    audit
  );
  const app = buildApiApp({
    config,
    logger: false,
    sellerService,
    resourceService,
    sellerApiKeyService,
    moderationAppealService,
    auditLogService: audit
  });

  const seller = await sellerService.createSeller({
    displayName: "Weather Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  const { key } = await sellerApiKeyService.createKey(seller.id, {
    name: "appeals",
    scopes: ["resources:read", "resources:write"]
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
  return { app, key, resource, seller };
}

describe("moderation appeal HTTP lifecycle", () => {
  it("quarantines, appeals without republishing, and restores on accepted decision", async () => {
    const { app, key, resource } = await setup();
    try {
      const quarantined = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/quarantine`,
        headers: reviewerHeaders,
        payload: { reasonCode: "policy_violation" }
      });
      expect(quarantined.statusCode).toBe(200);
      expect(quarantined.json()).toMatchObject({ status: "quarantined" });

      const submitted = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals`,
        headers: { "x-api-key": key, "idempotency-key": "http-appeal-001" },
        payload: { reasonCode: "remediated", statement: "Fixed the listing." }
      });
      expect(submitted.statusCode).toBe(200);
      const appeal = submitted.json();
      expect(appeal).toMatchObject({ status: "submitted", resourceId: resource.id });

      // Replay returns the same appeal; the resource is still quarantined.
      const replay = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals`,
        headers: { "x-api-key": key, "idempotency-key": "http-appeal-001" },
        payload: { reasonCode: "remediated", statement: "Fixed the listing." }
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json().id).toBe(appeal.id);
      const stillQuarantined = await app.inject({
        method: "GET",
        url: `/v1/resources/${resource.id}`
      });
      expect(stillQuarantined.json()).toMatchObject({ status: "quarantined" });

      const decided = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals/${appeal.id}/decision`,
        headers: reviewerHeaders,
        payload: { decision: "accepted", reasonCode: "remediation_verified" }
      });
      expect(decided.statusCode).toBe(200);
      expect(decided.json()).toMatchObject({ status: "accepted" });

      const restored = await app.inject({ method: "GET", url: `/v1/resources/${resource.id}` });
      expect(restored.json()).toMatchObject({ status: "active", quarantinedAt: null });

      const history = await app.inject({
        method: "GET",
        url: `/v1/resources/${resource.id}/appeals/${appeal.id}`,
        headers: { "x-api-key": key }
      });
      expect(history.statusCode).toBe(200);
      expect(history.json().transitions.map((t: { toStatus: string }) => t.toStatus)).toEqual([
        "submitted",
        "accepted"
      ]);
    } finally {
      await app.close();
    }
  });

  it("separates seller and reviewer credentials and fails closed without a reviewer token", async () => {
    const { app, key, resource } = await setup();
    try {
      // A seller key cannot quarantine or decide.
      const sellerQuarantine = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/quarantine`,
        headers: { "x-api-key": key },
        payload: { reasonCode: "other" }
      });
      expect(sellerQuarantine.statusCode).toBe(403);

      // Unauthenticated appeal submission fails closed.
      const anonymous = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals`,
        payload: {
          reasonCode: "other",
          statement: "Anonymous.",
          idempotencyKey: "http-appeal-002"
        }
      });
      expect(anonymous.statusCode).toBe(401);

      // A reviewer credential cannot submit a seller appeal.
      await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/quarantine`,
        headers: reviewerHeaders,
        payload: { reasonCode: "other" }
      });
      const reviewerAppeal = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals`,
        headers: reviewerHeaders,
        payload: {
          reasonCode: "other",
          statement: "Reviewer appeal.",
          idempotencyKey: "http-appeal-003"
        }
      });
      expect(reviewerAppeal.statusCode).toBe(401);

      // Wrong reviewer token is rejected.
      const wrongToken = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/quarantine`,
        headers: { "x-reviewer-token": "wrong", "x-reviewer-id": "reviewer_9" },
        payload: { reasonCode: "other" }
      });
      expect(wrongToken.statusCode).toBe(403);
    } finally {
      await app.close();
    }

    // With no reviewer token configured, reviewer actions fail closed.
    const unconfigured = await setup(null);
    try {
      const response = await unconfigured.app.inject({
        method: "POST",
        url: `/v1/resources/${unconfigured.resource.id}/quarantine`,
        headers: reviewerHeaders,
        payload: { reasonCode: "other" }
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await unconfigured.app.close();
    }
  });

  it("resolves concurrent HTTP decisions to exactly one winner", async () => {
    const { app, key, resource } = await setup();
    try {
      await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/quarantine`,
        headers: reviewerHeaders,
        payload: { reasonCode: "suspected_fraud" }
      });
      const submitted = await app.inject({
        method: "POST",
        url: `/v1/resources/${resource.id}/appeals`,
        headers: { "x-api-key": key },
        payload: {
          reasonCode: "factual_error",
          statement: "Not fraud.",
          idempotencyKey: "http-appeal-004"
        }
      });
      const appeal = submitted.json();

      const decisions = await Promise.all([
        app.inject({
          method: "POST",
          url: `/v1/resources/${resource.id}/appeals/${appeal.id}/decision`,
          headers: reviewerHeaders,
          payload: {
            decision: "accepted",
            reasonCode: "appeal_upheld",
            idempotencyKey: "http-decision-a"
          }
        }),
        app.inject({
          method: "POST",
          url: `/v1/resources/${resource.id}/appeals/${appeal.id}/decision`,
          headers: { "x-reviewer-token": REVIEWER_TOKEN, "x-reviewer-id": "reviewer_2" },
          payload: {
            decision: "rejected",
            reasonCode: "policy_violation_confirmed",
            idempotencyKey: "http-decision-b"
          }
        })
      ]);
      expect(decisions.map((d) => d.statusCode).sort()).toEqual([200, 409]);
    } finally {
      await app.close();
    }
  });
});
