import { z } from "zod";

import {
  type Resource,
  assertSearchQueryWithinLimits,
  type SellerStatusResolver
} from "@lumenbazaar/shared";

import {
  defaultDiscoveryCacheTtlMs,
  discoveryCacheKey,
  type CatalogVersionStore,
  type DiscoveryCacheStore
} from "./discoveryCache.js";
import { type ResourceService } from "./resources.js";

export const browseDiscoverySchema = z.object({
  network: z.enum(["stellar:testnet", "stellar:pubnet"]).optional(),
  asset: z.string().optional(),
  type: z.enum(["http", "mcp"]).optional(),
  sellerId: z.string().optional(),
  minPrice: z.string().optional(),
  maxPrice: z.string().optional(),
  extension: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().optional()
});

export type DiscoveryBrowseResult = {
  resources: Resource[];
  nextCursor: string | null;
  previousCursor: string | null;
  partialResults: false;
};

export type DiscoveryCacheOptions = {
  cacheStore: DiscoveryCacheStore;
  /**
   * Source of the monotonic catalog version embedded in cache keys.
   * Defaults to the resource store, whose mutations advance the version;
   * pass an explicit store when seller-status changes advance a shared
   * version that the resource store does not read.
   */
  catalogVersionStore?: CatalogVersionStore;
  /** Entry lifetime; bounds orphaned pre-mutation versions. Default 60s. */
  ttlMs?: number;
  /**
   * Bound on recomputations when the catalog version keeps changing while a
   * response is being computed. After this many attempts the freshest
   * computed response is returned uncached, so rapid updates cannot make a
   * single browse loop without bound. Default 3.
   */
  maxAttempts?: number;
};

const cachedBrowseResultSchema = z.object({
  resources: z.array(z.object({ id: z.string() }).passthrough()),
  nextCursor: z.string().nullable(),
  previousCursor: z.string().nullable(),
  partialResults: z.literal(false)
});

export class DiscoveryService {
  constructor(
    private readonly resourceService: ResourceService,
    /**
     * Optional seller-status resolver. When provided, resources owned by
     * suspended sellers are excluded from browse results so a suspended
     * seller cannot be reached for a new paid call through discovery.
     * Single-resource reads are unaffected.
     */
    private readonly resolveSellerStatus?: SellerStatusResolver,
    /**
     * Optional versioned response cache (issue #152). Without it, browse
     * always computes from the store, exactly as before.
     */
    private readonly cacheOptions?: DiscoveryCacheOptions
  ) {}

  async browse(input: unknown): Promise<DiscoveryBrowseResult> {
    const filters = browseDiscoverySchema.parse(input);
    // Enforce query cost and result caps before any database or cache work,
    // so a rejected query is never served from (or written to) the cache.
    assertSearchQueryWithinLimits(filters);

    if (this.cacheOptions === undefined) {
      return this.computeBrowse(filters);
    }

    const { cacheStore } = this.cacheOptions;
    const versionStore = this.cacheOptions.catalogVersionStore ?? this.resourceService.getStore();
    const ttlMs = this.cacheOptions.ttlMs ?? defaultDiscoveryCacheTtlMs;
    const maxAttempts = Math.max(1, Math.trunc(this.cacheOptions.maxAttempts ?? 3));

    let result: DiscoveryBrowseResult | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const catalogVersion = await readCatalogVersion(versionStore);
      if (catalogVersion === undefined) {
        // Version unreadable or invalid: fail closed by serving a freshly
        // computed response instead of risking a stale cached one.
        return this.computeBrowse(filters);
      }
      // The version is part of the key, so entries computed before a
      // committed searchable change are unreachable here — invalidation
      // needs no key scan or deletion.
      const key = discoveryCacheKey(catalogVersion, filters);
      const cached = parseCachedBrowseResult(await cacheStore.get(key).catch(() => null));
      if (cached !== undefined) {
        return cached;
      }

      result = await this.computeBrowse(filters);

      const versionAfterCompute = await readCatalogVersion(versionStore);
      if (versionAfterCompute === catalogVersion) {
        // The catalog did not change while computing, so this response is
        // exactly the response for this version and is safe to cache.
        await cacheStore.set(key, JSON.stringify(result), ttlMs).catch(() => undefined);
        return result;
      }
      // A searchable change committed mid-computation: discard this result
      // rather than caching or returning a mix of two catalog versions,
      // and retry against the new version (bounded by maxAttempts).
    }

    // The catalog kept changing across every attempt; return the freshest
    // computed response uncached rather than looping without bound.
    return result ?? this.computeBrowse(filters);
  }

  private async computeBrowse(
    filters: z.output<typeof browseDiscoverySchema>
  ): Promise<DiscoveryBrowseResult> {
    const page = await this.resourceService.listResources({
      ...filters,
      status: "active"
    });

    // Compute previous cursor: if we have a cursor and it's not the first page,
    // we need to go back two pages worth of results to get the previous cursor.
    // For now, we return null for previousCursor since computing it would require
    // an extra query. This is acceptable per issue #206 scope.
    const previousCursor = this.computePreviousCursor(filters);

    return {
      resources: await this.filterSuspendedSellersResources(page.resources),
      nextCursor: page.nextCursor,
      previousCursor,
      partialResults: false
    };
  }

  private computePreviousCursor(filters: z.output<typeof browseDiscoverySchema>): string | null {
    // For cursor-based pagination, the previous cursor is computed by fetching
    // an additional previous page. For now, we return null as the first
    // implementation. A full implementation would:
    // 1. If cursor is null, return null (we're on the first page)
    // 2. If cursor is set, fetch the page starting from the original query
    //    without the cursor to find which item precedes the current cursor
    // This would require an additional query, so it's deferred to a future
    // optimization if needed.
    return null;
  }

  private async filterSuspendedSellersResources(resources: Resource[]): Promise<Resource[]> {
    if (this.resolveSellerStatus === undefined) {
      return resources;
    }
    const sellerIds = [...new Set(resources.map((resource) => resource.sellerId))];
    const suspended = new Set(
      (
        await Promise.all(
          sellerIds.map(async (sellerId) => {
            const info = await this.resolveSellerStatus!(sellerId);
            return info?.status === "suspended" ? sellerId : null;
          })
        )
      ).filter((sellerId): sellerId is string => sellerId !== null)
    );
    return resources.filter((resource) => !suspended.has(resource.sellerId));
  }
}

/** Catalog version, or undefined when it cannot be trusted for cache keying. */
async function readCatalogVersion(versionStore: CatalogVersionStore): Promise<number | undefined> {
  try {
    const version = await versionStore.getCatalogVersion();
    return Number.isSafeInteger(version) && version >= 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Parsed cached response, or undefined for a miss/corrupt entry (fail closed). */
function parseCachedBrowseResult(raw: string | null): DiscoveryBrowseResult | undefined {
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed = cachedBrowseResultSchema.parse(JSON.parse(raw));
    return parsed as DiscoveryBrowseResult;
  } catch {
    return undefined;
  }
}
