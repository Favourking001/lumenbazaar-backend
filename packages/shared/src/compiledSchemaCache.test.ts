import { describe, expect, it, vi } from "vitest";

import { CompiledSchemaCache } from "./compiledSchemaCache.js";

const citySchema = {
  type: "object",
  properties: { city: { type: "string" } },
  required: ["city"]
};

function schemaWithProperty(name: string) {
  return { type: "object", properties: { [name]: { type: "string" } } };
}

describe("CompiledSchemaCache", () => {
  it("compiles once and reuses the artifact for the identical canonical revision", () => {
    const cache = new CompiledSchemaCache();
    const first = cache.compile(citySchema, "Input schema");
    // Same schema, different key order: canonical form is identical.
    const second = cache.compile(
      { required: ["city"], properties: { city: { type: "string" } }, type: "object" },
      "Input schema"
    );

    expect(first.cacheHit).toBe(false);
    expect(first.cached).toBe(true);
    expect(second.cacheHit).toBe(true);
    expect(second.artifact).toBe(first.artifact);
    expect(second.artifact.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(second.artifact.propertyNames).toEqual(["city"]);
    expect(second.artifact.required).toEqual(["city"]);
    expect(cache.metrics()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
  });

  it("never reuses a stale artifact for a revised schema", () => {
    const cache = new CompiledSchemaCache();
    const before = cache.compile(citySchema, "Input schema");
    const after = cache.compile(
      { ...citySchema, properties: { city: { type: "string" }, units: { type: "string" } } },
      "Input schema"
    );

    expect(after.cacheHit).toBe(false);
    expect(after.artifact).not.toBe(before.artifact);
    expect(after.artifact.digest).not.toBe(before.artifact.digest);
    expect(after.artifact.propertyNames).toEqual(["city", "units"]);
    expect(cache.metrics().entries).toBe(2);
  });

  it("returns a deep-frozen artifact detached from caller mutation", () => {
    const cache = new CompiledSchemaCache();
    const input = JSON.parse(JSON.stringify(citySchema)) as typeof citySchema;
    const { artifact } = cache.compile(input, "Input schema");
    input.properties.city.type = "number";

    expect(Object.isFrozen(artifact.schema)).toBe(true);
    expect(Object.isFrozen((artifact.schema.properties as object) ?? {})).toBe(true);
    const again = cache.compile(citySchema, "Input schema");
    expect(again.artifact.schema).toEqual(citySchema);
  });

  it("evicts least-recently-used entries deterministically at the entry bound", () => {
    const cache = new CompiledSchemaCache({ maxEntries: 2 });
    cache.compile(schemaWithProperty("a"), "Input schema");
    cache.compile(schemaWithProperty("b"), "Input schema");
    // Touch "a" so "b" is least recently used.
    expect(cache.compile(schemaWithProperty("a"), "Input schema").cacheHit).toBe(true);
    cache.compile(schemaWithProperty("c"), "Input schema");

    expect(cache.metrics()).toMatchObject({ entries: 2, evictions: 1 });
    expect(cache.compile(schemaWithProperty("a"), "Input schema").cacheHit).toBe(true);
    expect(cache.compile(schemaWithProperty("c"), "Input schema").cacheHit).toBe(true);
    expect(cache.compile(schemaWithProperty("b"), "Input schema").cacheHit).toBe(false);
  });

  it("keeps accounted bytes below the byte bound under many distinct schemas", () => {
    const cache = new CompiledSchemaCache({ maxEntries: 1_000, maxBytes: 4_096 });
    for (let index = 0; index < 200; index += 1) {
      const result = cache.compile(schemaWithProperty(`field_${index}`), "Input schema");
      expect(result.cached).toBe(true);
      expect(cache.metrics().bytes).toBeLessThanOrEqual(4_096);
    }
    expect(cache.metrics().evictions).toBeGreaterThan(0);
    expect(cache.metrics().entries).toBeLessThan(200);
  });

  it("validates but does not cache a schema whose cost exceeds the byte bound", () => {
    const cache = new CompiledSchemaCache({ maxBytes: 512 });
    const large = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [`field_${index}`, { type: "string" }])
      )
    };
    const result = cache.compile(large, "Input schema");

    expect(result.cached).toBe(false);
    expect(result.artifact.propertyNames).toHaveLength(20);
    expect(cache.metrics()).toMatchObject({ entries: 0, bytes: 0 });
    expect(cache.metrics().rejections.too_large_for_cache).toBe(1);
  });

  it("expires entries after the lifetime bound and recompiles on next use", () => {
    let now = 1_000;
    const cache = new CompiledSchemaCache({ ttlMs: 500, now: () => now });
    const first = cache.compile(citySchema, "Input schema");
    now += 499;
    expect(cache.compile(citySchema, "Input schema").cacheHit).toBe(true);
    // A hit does not extend the lifetime.
    now += 1;
    const recompiled = cache.compile(citySchema, "Input schema");
    expect(recompiled.cacheHit).toBe(false);
    expect(recompiled.artifact).not.toBe(first.artifact);
    expect(cache.metrics()).toMatchObject({ expirations: 1, entries: 1 });
  });

  it("purges expired entries before evicting live ones", () => {
    let now = 0;
    const cache = new CompiledSchemaCache({ maxEntries: 2, ttlMs: 100, now: () => now });
    cache.compile(schemaWithProperty("old"), "Input schema");
    now = 50;
    cache.compile(schemaWithProperty("live"), "Input schema");
    now = 120;
    cache.compile(schemaWithProperty("new"), "Input schema");

    expect(cache.metrics()).toMatchObject({ expirations: 1, evictions: 0, entries: 2 });
    expect(cache.compile(schemaWithProperty("live"), "Input schema").cacheHit).toBe(true);
  });

  it("rejects invalid schemas and never caches them", () => {
    const cache = new CompiledSchemaCache();
    const invalidSchemas: unknown[] = [
      null,
      "object",
      [],
      { type: "banana" },
      { type: ["string", "string"] },
      { type: "object", required: "city" },
      { type: "object", required: ["city", "city"] },
      { type: "object", properties: { city: "string" } },
      { type: "object", properties: [] },
      { allOf: [] },
      { enum: [] },
      { type: "string", pattern: "(" },
      { $ref: "https://example.invalid/schema.json" },
      { type: "object", properties: { nested: { type: "nope" } } }
    ];
    for (const schema of invalidSchemas) {
      expect(() => cache.compile(schema, "Input schema")).toThrowError(
        expect.objectContaining({ code: "CATALOG_VALIDATION_FAILED" })
      );
    }
    expect(cache.metrics().entries).toBe(0);
    expect(cache.metrics().rejections.invalid).toBe(invalidSchemas.length);
    // A valid schema still compiles afterwards.
    expect(cache.compile(citySchema, "Input schema").cached).toBe(true);
  });

  it("rejects non-JSON values, cycles, and complexity beyond the limits", () => {
    const cache = new CompiledSchemaCache({ maxDepth: 3, maxNodes: 10, maxSchemaBytes: 128 });
    const cyclic: Record<string, unknown> = { type: "object" };
    cyclic.self = cyclic;

    expect(() => cache.compile({ type: "object", fn: () => 1 }, "Input schema")).toThrow();
    expect(() => cache.compile({ type: "object", value: Number.NaN }, "Input schema")).toThrow();
    expect(() => cache.compile(cyclic, "Input schema")).toThrow();
    expect(() => cache.compile({ a: { b: { c: { d: { e: 1 } } } } }, "Input schema")).toThrow(
      /complexity/
    );
    expect(() =>
      cache.compile({ type: "object", description: "x".repeat(200) }, "Input schema")
    ).toThrow(/exceeds 128 bytes/);
    expect(cache.metrics().entries).toBe(0);
    expect(cache.metrics().rejections.too_large).toBe(1);
  });

  it("never shares an artifact across a digest collision", () => {
    const cache = new CompiledSchemaCache({ digestFn: () => "f".repeat(64) });
    const first = cache.compile(schemaWithProperty("a"), "Input schema");
    const colliding = cache.compile(schemaWithProperty("b"), "Input schema");

    expect(first.cached).toBe(true);
    expect(colliding.cacheHit).toBe(false);
    expect(colliding.cached).toBe(false);
    expect(colliding.artifact.propertyNames).toEqual(["b"]);
    expect(cache.metrics().rejections.collision).toBe(1);
    // The incumbent entry is untouched and still hits.
    expect(cache.compile(schemaWithProperty("a"), "Input schema").cacheHit).toBe(true);
    expect(cache.metrics().entries).toBe(1);
  });

  it("single-flights concurrent compilation of the same schema", async () => {
    const cache = new CompiledSchemaCache();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const compiler = vi.fn(async () => {
      await gate;
    });

    const pending = Array.from({ length: 10 }, () =>
      cache.compileAsync(citySchema, "Input schema", compiler)
    );
    release?.();
    const results = await Promise.all(pending);

    expect(compiler).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.artifact).toBe(results[0]?.artifact);
      expect(result.cached).toBe(true);
    }
    expect(cache.metrics()).toMatchObject({ misses: 1, entries: 1 });
    const hit = await cache.compileAsync(citySchema, "Input schema", compiler);
    expect(hit.cacheHit).toBe(true);
    expect(compiler).toHaveBeenCalledTimes(1);
  });

  it("compiles distinct schemas concurrently and caches each once", async () => {
    const cache = new CompiledSchemaCache();
    const compiler = vi.fn(async () => undefined);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        cache.compileAsync(schemaWithProperty(`field_${index}`), "Input schema", compiler)
      )
    );
    expect(compiler).toHaveBeenCalledTimes(20);
    expect(results.every((result) => result.cached)).toBe(true);
    expect(cache.metrics().entries).toBe(20);
  });

  it("caches nothing when concurrent compilation fails", async () => {
    const cache = new CompiledSchemaCache();
    const compiler = vi.fn(async () => {
      throw new Error("compiler unavailable");
    });
    await expect(cache.compileAsync(citySchema, "Input schema", compiler)).rejects.toThrow(
      "compiler unavailable"
    );
    expect(cache.metrics().entries).toBe(0);
    // Retry after failure compiles cleanly.
    const retry = await cache.compileAsync(citySchema, "Input schema");
    expect(retry.cached).toBe(true);
  });

  it("bounds in-flight compilations instead of queueing unbounded work", async () => {
    const cache = new CompiledSchemaCache({ maxEntries: 1 });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = cache.compileAsync(schemaWithProperty("a"), "Input schema", async () => {
      await gate;
    });
    const overflow = await cache.compileAsync(schemaWithProperty("b"), "Input schema");
    expect(overflow.cached).toBe(false);
    expect(overflow.artifact.propertyNames).toEqual(["b"]);
    expect(cache.metrics().rejections.in_flight_limit).toBe(1);
    release?.();
    expect((await first).cached).toBe(true);
  });

  it("exposes only bounded metric labels through the event sink", () => {
    const events: string[] = [];
    const cache = new CompiledSchemaCache({
      maxEntries: 1,
      onEvent: (event) => {
        events.push(event.type === "rejection" ? `rejection:${event.reason}` : event.type);
      }
    });
    cache.compile(citySchema, "Input schema");
    cache.compile(citySchema, "Input schema");
    cache.compile(schemaWithProperty("other"), "Input schema");
    expect(() => cache.compile({ type: "banana" }, "Input schema")).toThrow();

    expect(events).toEqual(["miss", "hit", "eviction", "miss", "rejection:invalid"]);
    const metrics = cache.metrics();
    expect(Object.keys(metrics.rejections).sort()).toEqual([
      "collision",
      "in_flight_limit",
      "invalid",
      "too_large",
      "too_large_for_cache"
    ]);
  });

  it("rejects nonsensical cache bounds at construction", () => {
    expect(() => new CompiledSchemaCache({ maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => new CompiledSchemaCache({ maxBytes: -1 })).toThrow(/maxBytes/);
    expect(() => new CompiledSchemaCache({ ttlMs: 1.5 })).toThrow(/ttlMs/);
  });
});
