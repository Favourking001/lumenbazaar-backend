# Compiled resource-schema cache

Resource input/output schemas are seller-controlled JSON that catalog
validation and resource create/update re-validate on every request. The API
compiles each schema once into an immutable artifact and reuses it while the
schema is unchanged, without letting attacker-controlled schemas exhaust
process memory. Implementation: `packages/shared/src/compiledSchemaCache.ts`,
wired into `CatalogValidationService` and `ResourceService` through one
shared cache instance in `apps/api/src/app.ts`.

## How it works

- **Validate before caching.** A schema is canonicalized (object keys sorted
  at every depth) under hard bounds — 64 KiB, depth 12, 2,000 nodes, plain
  JSON values only, no cycles — then structurally checked: known keywords
  (`type`, `required`, `properties`, `allOf`/`anyOf`/`oneOf`, `enum`,
  `pattern`, subschema maps, and similar) must be well-formed, and external
  `$ref`/`$dynamicRef` values fail closed. Nothing is fetched or resolved.
  Invalid or oversized schemas are rejected with
  `CATALOG_VALIDATION_FAILED` and are never stored.
- **Canonical version digest.** The cache key is a versioned SHA-256 digest
  of the canonical form. A hit additionally requires canonical-form
  equality, so a schema revision always compiles a fresh artifact and even
  a digest collision cannot reuse another schema's artifact (the colliding
  schema is validated, returned uncached, and counted as a rejection).
- **Memory limits.** Entry count, accounted bytes, and entry lifetime are
  all capped. Accounted bytes charge each entry twice its canonical length
  (canonical string plus parsed frozen copy) plus fixed overhead, so the
  byte bound is a conservative ceiling on retained memory. A single schema
  whose accounted cost exceeds the byte bound is validated but not cached.
- **Deterministic eviction.** Expired entries are purged first (oldest
  expiry, then insertion order); otherwise the least-recently-used entry is
  evicted. Hits refresh recency but never extend an entry's lifetime.
- **Concurrent compilation.** The async entry point single-flights
  compilation per canonical schema; waiters share one artifact, a compiler
  failure caches nothing, and in-flight compilations are bounded by the
  entry limit (overflow compiles uncached instead of queueing).

## Configuration

| Variable                   | Default    | Hard ceiling |
| -------------------------- | ---------- | ------------ |
| `SCHEMA_CACHE_MAX_ENTRIES` | 256        | 10,000       |
| `SCHEMA_CACHE_MAX_BYTES`   | 4 MiB      | 64 MiB       |
| `SCHEMA_CACHE_TTL_MS`      | 300,000 ms | 24 hours     |

See the generated configuration reference for the authoritative defaults.

## Metrics

Prometheus series use fixed labels only — never schema content:

- `lumenbazaar_schema_cache_total{event,reason}` — `event` is one of
  `hit`, `miss`, `eviction`, `expiration`, `rejection`; `reason` is `none`
  except for rejections, where it is one of `invalid`, `too_large`,
  `too_large_for_cache`, `collision`, `in_flight_limit`.
- `lumenbazaar_schema_cache_entries` — entries currently retained.
- `lumenbazaar_schema_cache_bytes` — accounted bytes currently retained;
  stays at or below `SCHEMA_CACHE_MAX_BYTES`.
