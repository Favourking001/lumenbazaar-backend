import { createHash } from "node:crypto";

import { type Redis } from "ioredis";

import { normalizeLimit } from "@lumenbazaar/shared";

/**
 * Versioned discovery cache invalidation (issue #152).
 *
 * Every committed searchable catalog change advances a monotonic catalog
 * version inside the same transaction as the change itself, so a failed
 * transaction never advances it and concurrent mutations serialize on the
 * version row. Discovery cache keys embed the version that was current when
 * the response was computed:
 *
 *   lumenbazaar:discovery:v<catalogVersion>:<sha256 of canonical filters>
 *
 * A mutation therefore makes every older entry unreachable without scanning
 * or deleting keys; orphaned entries are bounded by their TTL (and, for the
 * in-memory store, by a fixed entry cap with LRU eviction), so rapid updates
 * cannot grow the cache without bound.
 */

/** Reads the current monotonic catalog version. */
export type CatalogVersionStore = {
  getCatalogVersion: () => Promise<number>;
};

/**
 * In-memory catalog version shared by the in-memory catalog stores. The
 * increment is synchronous, so concurrent mutations in one process each get
 * a distinct, strictly increasing version with no interleaving.
 */
export class InMemoryCatalogVersion implements CatalogVersionStore {
  private version = 0;

  async getCatalogVersion() {
    return this.version;
  }

  /** Advance after a searchable change has been applied. Returns the new version. */
  advance() {
    this.version += 1;
    return this.version;
  }
}

/** Minimal string cache used for serialized discovery responses. */
export type DiscoveryCacheStore = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, ttlMs: number) => Promise<void>;
};

export const defaultDiscoveryCacheTtlMs = 60_000;
export const defaultDiscoveryCacheMaxEntries = 256;

type CacheEntry = {
  value: string;
  expiresAt: number;
};

/**
 * Bounded in-memory discovery cache: entries expire after their TTL and the
 * least recently used entries are evicted once `maxEntries` is reached, so
 * a burst of catalog versions cannot grow memory without bound.
 */
export class InMemoryDiscoveryCacheStore implements DiscoveryCacheStore {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(
      1,
      Math.trunc(options.maxEntries ?? defaultDiscoveryCacheMaxEntries)
    );
    this.now = options.now ?? Date.now;
  }

  async get(key: string) {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    // Refresh recency so eviction drops the least recently used entries.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  async set(key: string, value: string, ttlMs: number) {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.entries.delete(oldest);
    }
  }

  /** Current entry count, including not-yet-expired orphans. For tests/metrics. */
  get size() {
    return this.entries.size;
  }
}

/**
 * Redis-backed discovery cache. Redis is an optimization only: any error is
 * treated as a cache miss (and writes are dropped), so discovery keeps
 * serving fresh results while Redis is unavailable and resumes caching on
 * the next request after it recovers — no state latches the failure.
 * Entries carry a TTL, which bounds orphaned pre-mutation versions.
 */
export class RedisDiscoveryCacheStore implements DiscoveryCacheStore {
  constructor(private readonly client: Pick<Redis, "get" | "set">) {}

  async get(key: string) {
    try {
      return await this.client.get(key);
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlMs: number) {
    try {
      await this.client.set(key, value, "PX", Math.max(1, Math.trunc(ttlMs)));
    } catch {
      // Degrade to uncached discovery; the next request retries Redis.
    }
  }
}

export type DiscoveryCacheFilters = {
  network?: string | undefined;
  asset?: string | undefined;
  type?: string | undefined;
  sellerId?: string | undefined;
  minPrice?: string | undefined;
  maxPrice?: string | undefined;
  extension?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
};

/**
 * Cache key for one discovery query at one catalog version. Filters are
 * canonicalized (fixed field order, asset upper-cased as matching does,
 * limit normalized to the page size actually served) so equivalent queries
 * share an entry, while any version change yields a different key.
 */
export function discoveryCacheKey(catalogVersion: number, filters: DiscoveryCacheFilters) {
  const canonical = JSON.stringify({
    network: filters.network ?? null,
    asset: filters.asset?.toUpperCase() ?? null,
    type: filters.type ?? null,
    sellerId: filters.sellerId ?? null,
    minPrice: filters.minPrice ?? null,
    maxPrice: filters.maxPrice ?? null,
    extension: filters.extension ?? null,
    cursor: filters.cursor ?? null,
    limit: normalizeLimit(filters.limit)
  });
  const digest = createHash("sha256").update(canonical).digest("hex");
  return `lumenbazaar:discovery:v${catalogVersion}:${digest}`;
}
