import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import {
  type SignedCursorCodec,
  createSignedCursorCodec,
  loadConfig,
  localIssuerPublicKey
} from "@lumenbazaar/shared";

import { registerErrorHandling } from "../http/errors.js";
import { CatalogService } from "../services/cataloging.js";
import { CatalogValidationService } from "../services/catalogValidation.js";
import { DiscoveryService } from "../services/discovery.js";
import {
  InMemoryModerationAppealStore,
  ModerationAppealService
} from "../services/moderationAppeals.js";
import { InMemoryResourceStore, ResourceService } from "../services/resources.js";
import { SearchService } from "../services/search.js";
import { SellerService } from "../services/sellers.js";
import { registerDiscoveryRoutes } from "./discovery.js";
import { registerResourceRoutes } from "./resources.js";

async function seedCatalog(count: number) {
  const config = loadConfig({});
  const sellerService = new SellerService();
  const store = new InMemoryResourceStore();
  const resourceService = new ResourceService(config, sellerService, store);

  const seller = await sellerService.createSeller({
    displayName: "Cursor Test Seller",
    walletAddress: localIssuerPublicKey,
    domain: "cursor-seller.example"
  });

  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const created = await store.createResource({
      sellerId: seller.id,
      type: i % 2 === 0 ? "http" : "mcp",
      name: `Weather Feed ${i}`,
      description: `Synthetic weather feed ${i}`,
      url: `https://cursor-seller.example/weather-${i}`,
      routeTemplate: `/weather-${i}`,
      network: "stellar:testnet",
      payTo: localIssuerPublicKey,
      assetCode: "USDC",
      assetIssuer: localIssuerPublicKey,
      amount: "0.05",
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      extensions: {},
      status: "active"
    });
    ids.push(created.id);
  }

  return { config, sellerService, store, resourceService, ids };
}

function buildCursorTestApp(params: {
  config: ReturnType<typeof loadConfig>;
  sellerService: SellerService;
  store: InMemoryResourceStore;
  resourceService: ResourceService;
  cursorCodec: SignedCursorCodec;
}) {
  const app = Fastify({ logger: false });
  registerErrorHandling(app);
  const discoveryService = new DiscoveryService(params.resourceService);
  const searchService = new SearchService(params.resourceService);
  const catalogValidationService = new CatalogValidationService(
    params.config,
    params.sellerService
  );
  const catalogService = new CatalogService(catalogValidationService, params.resourceService);
  const moderationAppealService = new ModerationAppealService(
    new InMemoryModerationAppealStore(params.store)
  );

  registerDiscoveryRoutes(app, {
    catalogValidationService,
    catalogService,
    discoveryService,
    searchService,
    cursorCodec: params.cursorCodec
  });
  registerResourceRoutes(app, {
    resourceService: params.resourceService,
    moderationAppealService,
    cursorCodec: params.cursorCodec
  });
  return app;
}

describe("HTTP signed opaque pagination cursors", () => {
  it("round-trips opaque cursors on /v1/discovery/resources without exposing internal IDs", async () => {
    const { config, sellerService, store, resourceService, ids } = await seedCatalog(3);
    const cursorCodec = createSignedCursorCodec({
      keys: { current: { id: "k1", secret: "synthetic-http-secret-k1" } },
      defaultTtlMs: 60_000,
      now: () => 1_760_000_000_000
    });
    const app = buildCursorTestApp({ config, sellerService, store, resourceService, cursorCodec });

    const page1 = await app.inject({
      method: "GET",
      url: "/v1/discovery/resources?limit=1&network=stellar:testnet"
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json() as {
      resources: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(body1.resources).toHaveLength(1);
    expect(body1.nextCursor).toBeTruthy();

    // Opaque cursor must not leak internal resource IDs or signing secret
    const rawCursorText = Buffer.from(body1.nextCursor!, "base64url").toString("utf8");
    for (const id of ids) {
      expect(rawCursorText).not.toContain(id);
    }
    expect(rawCursorText).not.toContain("synthetic-http-secret-k1");

    // Link header carries the sealed opaque cursor
    expect(page1.headers.link).toContain(`cursor=${body1.nextCursor}`);

    // Following page with same filters succeeds
    const page2 = await app.inject({
      method: "GET",
      url: `/v1/discovery/resources?limit=1&network=stellar:testnet&cursor=${body1.nextCursor}`
    });
    expect(page2.statusCode).toBe(200);
    const body2 = page2.json() as {
      resources: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(body2.resources).toHaveLength(1);
    expect(body2.resources[0]?.id).not.toBe(body1.resources[0]?.id);

    await app.close();
  });

  it("rejects tampered, cross-endpoint, filter-mismatched, and unsupported-version cursors with 400", async () => {
    const { config, sellerService, store, resourceService } = await seedCatalog(3);
    const cursorCodec = createSignedCursorCodec({
      keys: { current: { id: "k1", secret: "synthetic-http-secret-k1" } },
      defaultTtlMs: 60_000,
      now: () => 1_760_000_000_000
    });
    const app = buildCursorTestApp({ config, sellerService, store, resourceService, cursorCodec });

    const page1 = await app.inject({
      method: "GET",
      url: "/v1/discovery/resources?limit=1&network=stellar:testnet"
    });
    const cursor = (page1.json() as { nextCursor: string }).nextCursor;

    // 1. Tampered cursor
    const tamperedBytes = Buffer.from(cursor, "base64url");
    tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1]! ^ 0xff;
    const tamperedRes = await app.inject({
      method: "GET",
      url: `/v1/discovery/resources?limit=1&network=stellar:testnet&cursor=${tamperedBytes.toString("base64url")}`
    });
    expect(tamperedRes.statusCode).toBe(400);
    expect(tamperedRes.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_signature" }
      }
    });

    // 2. Unsupported envelope version
    const badVersionBytes = Buffer.from(cursor, "base64url");
    badVersionBytes[0] = 9;
    const badVersionRes = await app.inject({
      method: "GET",
      url: `/v1/discovery/resources?limit=1&network=stellar:testnet&cursor=${badVersionBytes.toString("base64url")}`
    });
    expect(badVersionRes.statusCode).toBe(400);
    expect(badVersionRes.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "unsupported_version" }
      }
    });

    // 3. Cross-endpoint reuse (/v1/discovery/resources -> /v1/resources and /v1/discovery/search)
    const crossResources = await app.inject({
      method: "GET",
      url: `/v1/resources?limit=1&network=stellar:testnet&cursor=${cursor}`
    });
    expect(crossResources.statusCode).toBe(400);
    expect(crossResources.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "context_mismatch" }
      }
    });

    const crossSearch = await app.inject({
      method: "GET",
      url: `/v1/discovery/search?limit=1&network=stellar:testnet&cursor=${cursor}`
    });
    expect(crossSearch.statusCode).toBe(400);
    expect(crossSearch.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "context_mismatch" }
      }
    });

    // 4. Filter mismatch on same endpoint
    const filterMismatch = await app.inject({
      method: "GET",
      url: `/v1/discovery/resources?limit=1&network=stellar:testnet&type=http&cursor=${cursor}`
    });
    expect(filterMismatch.statusCode).toBe(400);
    expect(filterMismatch.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "context_mismatch" }
      }
    });

    await app.close();
  });

  it("enforces cursor expiry and supports key rotation across app instances", async () => {
    const { config, sellerService, store, resourceService } = await seedCatalog(3);
    let nowMs = 1_760_000_000_000;

    const appV1 = buildCursorTestApp({
      config,
      sellerService,
      store,
      resourceService,
      cursorCodec: createSignedCursorCodec({
        keys: { current: { id: "k1", secret: "synthetic-rot-secret-1" } },
        defaultTtlMs: 30_000,
        now: () => nowMs
      })
    });

    const page1 = await appV1.inject({
      method: "GET",
      url: "/v1/resources?limit=1"
    });
    expect(page1.statusCode).toBe(200);
    const cursorFromK1 = (page1.json() as { nextCursor: string }).nextCursor;
    expect(cursorFromK1).toBeTruthy();

    // Rotated instance: k2 current, k1 previous -> accepts k1 cursor 1ms before expiry
    const appV2 = buildCursorTestApp({
      config,
      sellerService,
      store,
      resourceService,
      cursorCodec: createSignedCursorCodec({
        keys: {
          current: { id: "k2", secret: "synthetic-rot-secret-2" },
          previous: [{ id: "k1", secret: "synthetic-rot-secret-1" }]
        },
        defaultTtlMs: 30_000,
        now: () => nowMs
      })
    });

    nowMs = 1_760_000_029_999;
    const page2 = await appV2.inject({
      method: "GET",
      url: `/v1/resources?limit=1&cursor=${cursorFromK1}`
    });
    expect(page2.statusCode).toBe(200);

    // At exact expiry boundary: rejected deterministically
    nowMs = 1_760_000_030_000;
    const expired = await appV2.inject({
      method: "GET",
      url: `/v1/resources?limit=1&cursor=${cursorFromK1}`
    });
    expect(expired.statusCode).toBe(400);
    expect(expired.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "expired" }
      }
    });

    // After k1 is retired: rejected deterministically with unknown_key
    nowMs = 1_760_000_010_000;
    const appV3 = buildCursorTestApp({
      config,
      sellerService,
      store,
      resourceService,
      cursorCodec: createSignedCursorCodec({
        keys: {
          current: { id: "k3", secret: "synthetic-rot-secret-3" },
          previous: [{ id: "k2", secret: "synthetic-rot-secret-2" }]
        },
        defaultTtlMs: 30_000,
        now: () => nowMs
      })
    });
    const retired = await appV3.inject({
      method: "GET",
      url: `/v1/resources?limit=1&cursor=${cursorFromK1}`
    });
    expect(retired.statusCode).toBe(400);
    expect(retired.json()).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_FAILED",
        details: { reason: "unknown_key" }
      }
    });

    await appV1.close();
    await appV2.close();
    await appV3.close();
  });
});
