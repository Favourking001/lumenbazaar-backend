import { describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import { DiscoveryService } from "./discovery.js";
import {
  InMemoryCatalogVersion,
  InMemoryDiscoveryCacheStore,
  RedisDiscoveryCacheStore,
  discoveryCacheKey
} from "./discoveryCache.js";
import {
  InMemoryResourceStore,
  ResourceService,
  type CreateResourceInput,
  type ListResourceFilters
} from "./resources.js";
import { InMemorySellerStore, SellerService } from "./sellers.js";

function resourceInput(sellerId: string, name: string): CreateResourceInput {
  return {
    sellerId,
    type: "http",
    name,
    description: "Returns current weather for a city.",
    url: "https://seller.example/weather/Lagos",
    routeTemplate: "/weather/{city}",
    network: "stellar:testnet",
    payTo: localIssuerPublicKey,
    assetCode: "USDC",
    assetIssuer: localIssuerPublicKey,
    amount: "0.05",
    inputSchema: { type: "object", properties: { city: { type: "string" } } },
    outputSchema: { type: "object" },
    extensions: { bazaar: true },
    status: "active"
  };
}

/** In-memory store that counts browse reads so cache hits are observable. */
class CountingResourceStore extends InMemoryResourceStore {
  listCalls = 0;

  override async listResources(filters: ListResourceFilters) {
    this.listCalls += 1;
    return super.listResources(filters);
  }
}

async function setup() {
  const catalogVersion = new InMemoryCatalogVersion();
  const sellerService = new SellerService(new InMemorySellerStore(catalogVersion));
  const store = new CountingResourceStore(catalogVersion);
  const resourceService = new ResourceService(loadConfig({}), sellerService, store);
  const cacheStore = new InMemoryDiscoveryCacheStore();
  const discovery = new DiscoveryService(
    resourceService,
    (sellerId) => sellerService.getSellerStatus(sellerId),
    { cacheStore }
  );
  const seller = await sellerService.createSeller({
    displayName: "Weather Seller",
    walletAddress: localIssuerPublicKey,
    domain: "seller.example"
  });
  return { catalogVersion, sellerService, store, resourceService, cacheStore, discovery, seller };
}

describe("discoveryCacheKey", () => {
  it("embeds the catalog version and canonicalizes equivalent filters", () => {
    const key = discoveryCacheKey(7, { asset: "usdc", limit: 25 });
    expect(key).toContain(":v7:");
    // Asset case and an omitted limit (which serves the default page size)
    // describe the same query and must share an entry.
    expect(discoveryCacheKey(7, { asset: "USDC" })).toBe(key);
    // A new catalog version is a different key: old entries are unreachable
    // without scanning or deleting anything.
    expect(discoveryCacheKey(8, { asset: "USDC" })).not.toBe(key);
    expect(discoveryCacheKey(7, { asset: "EURC" })).not.toBe(key);
  });
});

describe("InMemoryDiscoveryCacheStore", () => {
  it("expires entries after their TTL", async () => {
    let now = 1_000;
    const cache = new InMemoryDiscoveryCacheStore({ now: () => now });
    await cache.set("k", "v", 500);
    await expect(cache.get("k")).resolves.toBe("v");
    now += 501;
    await expect(cache.get("k")).resolves.toBeNull();
  });

  it("stays bounded under rapid version churn, evicting least recently used", async () => {
    const cache = new InMemoryDiscoveryCacheStore({ maxEntries: 3 });
    for (let version = 0; version < 50; version += 1) {
      await cache.set(discoveryCacheKey(version, {}), "{}", 60_000);
    }
    expect(cache.size).toBe(3);
    await expect(cache.get(discoveryCacheKey(49, {}))).resolves.toBe("{}");
    await expect(cache.get(discoveryCacheKey(0, {}))).resolves.toBeNull();
  });
});

describe("RedisDiscoveryCacheStore", () => {
  it("degrades to a miss while Redis is down and recovers without latching", async () => {
    const backing = new Map<string, string>();
    let available = false;
    const client = {
      get: async (key: string) => {
        if (!available) throw new Error("redis unavailable");
        return backing.get(key) ?? null;
      },
      set: async (key: string, value: string, mode: string, ttlMs: number) => {
        if (!available) throw new Error("redis unavailable");
        expect(mode).toBe("PX");
        expect(ttlMs).toBeGreaterThan(0);
        backing.set(key, value);
        return "OK" as const;
      }
    };
    const cache = new RedisDiscoveryCacheStore(client);

    await expect(cache.get("k")).resolves.toBeNull();
    await expect(cache.set("k", "v", 1_000)).resolves.toBeUndefined();

    available = true;
    await cache.set("k", "v", 1_000);
    await expect(cache.get("k")).resolves.toBe("v");
  });
});

describe("versioned discovery cache", () => {
  it("serves repeats from cache and never an older version after a committed change", async () => {
    const { store, discovery, seller } = await setup();
    await store.createResource(resourceInput(seller.id, "Weather One"));

    const first = await discovery.browse({});
    expect(first.resources.map((resource) => resource.name)).toEqual(["Weather One"]);
    const second = await discovery.browse({});
    expect(second).toEqual(first);
    expect(store.listCalls).toBe(1);

    // Committed searchable change: the cached v1 response must not be served.
    const created = await store.createResource(resourceInput(seller.id, "Weather Two"));
    const third = await discovery.browse({});
    expect(third.resources.map((resource) => resource.name).sort()).toEqual([
      "Weather One",
      "Weather Two"
    ]);
    expect(store.listCalls).toBe(2);

    // Updates invalidate the same way.
    await store.updateResource(
      created.id,
      { name: "Weather Two Renamed" },
      { expectedVersion: 1, reason: { reasonCode: "content_correction" } }
    );
    const fourth = await discovery.browse({});
    expect(fourth.resources.map((resource) => resource.name)).toContain("Weather Two Renamed");
    expect(store.listCalls).toBe(3);
  });

  it("does not advance the catalog version when a mutation fails", async () => {
    const { store, discovery, seller } = await setup();
    const created = await store.createResource(resourceInput(seller.id, "Weather One"));
    await discovery.browse({});
    const versionBefore = await store.getCatalogVersion();

    await expect(
      store.updateResource(
        created.id,
        { name: "Stale Write" },
        { expectedVersion: 99, reason: { reasonCode: "content_correction" } }
      )
    ).rejects.toMatchObject({ code: "RESOURCE_VERSION_CONFLICT" });
    await expect(
      store.softDeleteResource("missing", seller.id, {
        expectedVersion: 1,
        reason: { reasonCode: "seller_request" }
      })
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    expect(await store.getCatalogVersion()).toBe(versionBefore);
    // Cache entry for the unchanged version is still valid and served.
    await discovery.browse({});
    expect(store.listCalls).toBe(1);
  });

  it("produces a monotonic version under concurrent mutations", async () => {
    const { store, seller } = await setup();
    const start = await store.getCatalogVersion();
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.createResource(resourceInput(seller.id, `Weather ${index}`))
      )
    );
    expect(await store.getCatalogVersion()).toBe(start + 10);

    const resources = await store.listResources({});
    await Promise.all(
      resources.resources.map((resource) =>
        store.updateResource(
          resource.id,
          { description: "Updated." },
          { expectedVersion: 1, reason: { reasonCode: "content_correction" } }
        )
      )
    );
    expect(await store.getCatalogVersion()).toBe(start + 20);
  });

  it("invalidates cached discovery when a seller is suspended and reinstated", async () => {
    const { store, discovery, seller, sellerService } = await setup();
    await store.createResource(resourceInput(seller.id, "Weather One"));
    await expect(discovery.browse({})).resolves.toMatchObject({
      resources: [{ name: "Weather One" }]
    });

    await sellerService.suspendSeller(seller.id, { reasonCode: "operator_review" });
    await expect(discovery.browse({})).resolves.toMatchObject({ resources: [] });

    await sellerService.reinstateSeller(seller.id, { reasonCode: "issue_resolved" });
    await expect(discovery.browse({})).resolves.toMatchObject({
      resources: [{ name: "Weather One" }]
    });
  });

  it("retries instead of returning or caching a mix when a change commits mid-browse", async () => {
    const catalogVersion = new InMemoryCatalogVersion();
    const sellerService = new SellerService(new InMemorySellerStore(catalogVersion));
    const seller = await sellerService.createSeller({
      displayName: "Weather Seller",
      walletAddress: localIssuerPublicKey,
      domain: "seller.example"
    });

    class RacingStore extends CountingResourceStore {
      private raced = false;

      override async listResources(filters: ListResourceFilters) {
        const page = await super.listResources(filters);
        if (!this.raced) {
          this.raced = true;
          // A searchable change commits after the page was read but before
          // the browse returns.
          await this.createResource(resourceInput(seller.id, "Weather Two"));
        }
        return page;
      }
    }

    const store = new RacingStore(catalogVersion);
    await store.createResource(resourceInput(seller.id, "Weather One"));
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const discovery = new DiscoveryService(resourceService, undefined, {
      cacheStore: new InMemoryDiscoveryCacheStore()
    });

    const result = await discovery.browse({});
    expect(result.resources.map((resource) => resource.name).sort()).toEqual([
      "Weather One",
      "Weather Two"
    ]);
    expect(store.listCalls).toBe(2);
    // The retried response was cached under the new version.
    await discovery.browse({});
    expect(store.listCalls).toBe(2);
  });

  it("bounds recomputation during rapid updates and returns uncached", async () => {
    const catalogVersion = new InMemoryCatalogVersion();
    const sellerService = new SellerService(new InMemorySellerStore(catalogVersion));

    class ChurningStore extends CountingResourceStore {
      override async listResources(filters: ListResourceFilters) {
        const page = await super.listResources(filters);
        // Every computation races another committed change.
        catalogVersion.advance();
        return page;
      }
    }

    const store = new ChurningStore(catalogVersion);
    const resourceService = new ResourceService(loadConfig({}), sellerService, store);
    const cacheStore = new InMemoryDiscoveryCacheStore();
    const discovery = new DiscoveryService(resourceService, undefined, {
      cacheStore,
      maxAttempts: 3
    });

    await expect(discovery.browse({})).resolves.toMatchObject({ resources: [] });
    expect(store.listCalls).toBe(3);
    expect(cacheStore.size).toBe(0);
  });

  it("fails closed on corrupt cache entries and unreadable catalog versions", async () => {
    const { store, resourceService, seller } = await setup();
    await store.createResource(resourceInput(seller.id, "Weather One"));

    const corruptCache = new InMemoryDiscoveryCacheStore();
    await corruptCache.set(
      discoveryCacheKey(await store.getCatalogVersion(), {}),
      "not-json{{{",
      60_000
    );
    const withCorruptEntry = new DiscoveryService(resourceService, undefined, {
      cacheStore: corruptCache
    });
    await expect(withCorruptEntry.browse({})).resolves.toMatchObject({
      resources: [{ name: "Weather One" }]
    });

    const withBrokenVersion = new DiscoveryService(resourceService, undefined, {
      cacheStore: new InMemoryDiscoveryCacheStore(),
      catalogVersionStore: {
        getCatalogVersion: async () => {
          throw new Error("version store unavailable");
        }
      }
    });
    const callsBefore = store.listCalls;
    await expect(withBrokenVersion.browse({})).resolves.toMatchObject({
      resources: [{ name: "Weather One" }]
    });
    // Served fresh, not from any cache.
    expect(store.listCalls).toBe(callsBefore + 1);
  });

  it("keeps serving fresh results while the cache backend is down, then recovers", async () => {
    const { store, resourceService, seller } = await setup();
    await store.createResource(resourceInput(seller.id, "Weather One"));

    const backing = new Map<string, string>();
    let available = false;
    const redisLike = {
      get: async (key: string) => {
        if (!available) throw new Error("redis unavailable");
        return backing.get(key) ?? null;
      },
      set: async (key: string, value: string) => {
        if (!available) throw new Error("redis unavailable");
        backing.set(key, value);
        return "OK" as const;
      }
    };
    const discovery = new DiscoveryService(resourceService, undefined, {
      cacheStore: new RedisDiscoveryCacheStore(redisLike)
    });

    await discovery.browse({});
    await discovery.browse({});
    expect(store.listCalls).toBe(2);

    available = true;
    await discovery.browse({});
    await discovery.browse({});
    // First recovered browse populates the cache, the next is a hit.
    expect(store.listCalls).toBe(3);
  });
});
