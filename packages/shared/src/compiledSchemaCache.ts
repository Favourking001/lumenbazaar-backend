import { createHash } from "node:crypto";

import { LumenError } from "./errors.js";
import { type JsonObject } from "./models.js";

/**
 * Bounded cache for compiled resource schemas.
 *
 * Resource input/output schemas are attacker-controlled JSON that catalog
 * validation and resource writes re-validate on every request. This cache
 * compiles a schema once into an immutable artifact (canonical form, digest,
 * and derived property metadata) and reuses it for byte-identical canonical
 * revisions, while keeping process memory below a configured bound:
 *
 * - A schema is canonicalized and structurally validated before it is
 *   cached. Invalid or oversized schemas are rejected and never stored.
 * - The cache key is a versioned SHA-256 digest of the canonical form, and
 *   a hit additionally requires canonical-form equality, so a digest
 *   collision or a schema revision can never reuse a stale artifact.
 * - Entry count, accounted bytes, and entry lifetime (TTL) are all capped.
 *   Eviction is deterministic: expired entries first (oldest expiry, then
 *   insertion order), then least-recently-used.
 * - Metrics use a fixed set of counters and rejection reasons only; no
 *   per-schema labels are ever emitted, and counters saturate instead of
 *   overflowing.
 *
 * Accounted bytes charge each entry twice its canonical byte length (the
 * canonical string plus the parsed frozen copy) plus fixed overhead, so the
 * configured byte bound is a conservative ceiling on retained memory.
 */

/** Cache format version, mixed into every digest so formats never collide. */
export const COMPILED_SCHEMA_CACHE_VERSION = 1;

export const DEFAULT_SCHEMA_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_SCHEMA_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;
/** Per-schema limits, matching the existing catalog complexity limits. */
export const DEFAULT_SCHEMA_MAX_BYTES = 64 * 1024;
export const DEFAULT_SCHEMA_MAX_DEPTH = 12;
export const DEFAULT_SCHEMA_MAX_NODES = 2_000;

/** Fixed per-entry overhead charged against the byte bound. */
const ENTRY_OVERHEAD_BYTES = 256;
const MAX_PATTERN_LENGTH = 512;

const schemaTypes = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);

export type SchemaCacheRejectionReason =
  | "invalid"
  | "too_large"
  | "too_large_for_cache"
  | "collision"
  | "in_flight_limit";

export type SchemaCacheEvent =
  | { type: "hit" | "miss" | "eviction" | "expiration" }
  | { type: "rejection"; reason: SchemaCacheRejectionReason };

export type SchemaCacheMetrics = {
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  rejections: Record<SchemaCacheRejectionReason, number>;
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
};

export type CompiledResourceSchema = {
  /** Versioned SHA-256 digest of the canonical schema form. */
  digest: string;
  /** Canonical JSON form (object keys sorted at every depth). */
  canonical: string;
  /** UTF-8 byte length of the canonical form. */
  byteLength: number;
  nodeCount: number;
  /** Deep-frozen parsed schema; safe to share between callers. */
  schema: Readonly<JsonObject>;
  /** Sorted top-level property names, when the schema declares properties. */
  propertyNames: readonly string[];
  /** Sorted top-level required property names. */
  required: readonly string[];
};

export type CompiledSchemaResult = {
  artifact: CompiledResourceSchema;
  cacheHit: boolean;
  /** False when the artifact was validated but not retained (see metrics). */
  cached: boolean;
};

export type CompiledSchemaCacheOptions = {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  maxSchemaBytes?: number;
  maxDepth?: number;
  maxNodes?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Digest override for tests (collision coverage). */
  digestFn?: (canonical: string) => string;
  /** Bounded event sink, e.g. Prometheus counters with fixed labels. */
  onEvent?: (event: SchemaCacheEvent, metrics: SchemaCacheMetrics) => void;
};

type CacheEntry = {
  artifact: CompiledResourceSchema;
  costBytes: number;
  insertedSeq: number;
  lastAccessSeq: number;
  expiresAt: number;
};

type Canonicalized = {
  canonical: string;
  byteLength: number;
  nodeCount: number;
};

export class CompiledSchemaCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly maxSchemaBytes: number;
  private readonly maxDepth: number;
  private readonly maxNodes: number;
  private readonly now: () => number;
  private readonly digestFn: (canonical: string) => string;
  private readonly onEvent: CompiledSchemaCacheOptions["onEvent"];

  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<
    string,
    { canonical: string; promise: Promise<CompiledSchemaResult> }
  >();
  private totalBytes = 0;
  private seq = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;
  private readonly rejections: Record<SchemaCacheRejectionReason, number> = {
    invalid: 0,
    too_large: 0,
    too_large_for_cache: 0,
    collision: 0,
    in_flight_limit: 0
  };

  constructor(options: CompiledSchemaCacheOptions = {}) {
    this.maxEntries = boundedOption(
      "maxEntries",
      options.maxEntries,
      DEFAULT_SCHEMA_CACHE_MAX_ENTRIES,
      100_000
    );
    this.maxBytes = boundedOption(
      "maxBytes",
      options.maxBytes,
      DEFAULT_SCHEMA_CACHE_MAX_BYTES,
      1024 * 1024 * 1024
    );
    this.ttlMs = boundedOption(
      "ttlMs",
      options.ttlMs,
      DEFAULT_SCHEMA_CACHE_TTL_MS,
      24 * 60 * 60 * 1000
    );
    this.maxSchemaBytes = boundedOption(
      "maxSchemaBytes",
      options.maxSchemaBytes,
      DEFAULT_SCHEMA_MAX_BYTES,
      1024 * 1024
    );
    this.maxDepth = boundedOption("maxDepth", options.maxDepth, DEFAULT_SCHEMA_MAX_DEPTH, 64);
    this.maxNodes = boundedOption("maxNodes", options.maxNodes, DEFAULT_SCHEMA_MAX_NODES, 100_000);
    this.now = options.now ?? Date.now;
    this.digestFn =
      options.digestFn ??
      ((canonical) =>
        createHash("sha256")
          .update(`compiled-schema:v${COMPILED_SCHEMA_CACHE_VERSION}\n`, "utf8")
          .update(canonical, "utf8")
          .digest("hex"));
    this.onEvent = options.onEvent;
  }

  /**
   * Validate and compile a schema, reusing the cached artifact when the
   * canonical form is unchanged. Throws `CATALOG_VALIDATION_FAILED` for
   * invalid or oversized schemas; such schemas are never cached.
   */
  compile(schema: unknown, label = "Schema"): CompiledSchemaResult {
    const prepared = this.prepare(schema, label);
    const existing = this.lookup(prepared, label);
    if (existing !== undefined) return existing;
    const artifact = this.buildArtifact(prepared, label);
    const cached = this.store(artifact);
    this.misses = saturatingInc(this.misses);
    this.emit({ type: "miss" });
    return { artifact, cacheHit: false, cached };
  }

  /**
   * Async variant with single-flight compilation: concurrent callers for the
   * same canonical schema share one compilation. The optional `compiler`
   * hook runs on a miss only (for expensive downstream compilation); its
   * failure rejects every waiter and caches nothing. When the in-flight
   * bound is reached, extra schemas compile uncached instead of queueing
   * unbounded work.
   */
  async compileAsync(
    schema: unknown,
    label = "Schema",
    compiler?: (artifact: CompiledResourceSchema) => Promise<void>
  ): Promise<CompiledSchemaResult> {
    const prepared = this.prepare(schema, label);
    const existing = this.lookup(prepared, label);
    if (existing !== undefined) return existing;

    const pending = this.inFlight.get(prepared.key);
    if (pending !== undefined) {
      if (pending.canonical === prepared.canonical) return pending.promise;
      this.reject("collision");
      const artifact = this.buildArtifact(prepared, label);
      return { artifact, cacheHit: false, cached: false };
    }

    if (this.inFlight.size >= this.maxEntries) {
      this.reject("in_flight_limit");
      const artifact = this.buildArtifact(prepared, label);
      return { artifact, cacheHit: false, cached: false };
    }

    const promise = (async (): Promise<CompiledSchemaResult> => {
      const artifact = this.buildArtifact(prepared, label);
      await compiler?.(artifact);
      const cached = this.store(artifact);
      this.misses = saturatingInc(this.misses);
      this.emit({ type: "miss" });
      return { artifact, cacheHit: false, cached };
    })();
    this.inFlight.set(prepared.key, { canonical: prepared.canonical, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(prepared.key)?.promise === promise) {
        this.inFlight.delete(prepared.key);
      }
    }
  }

  metrics(): SchemaCacheMetrics {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expirations: this.expirations,
      rejections: { ...this.rejections },
      entries: this.entries.size,
      bytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes
    };
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  /** Canonicalize (bounded) and key a schema. Rejects non-JSON input. */
  private prepare(schema: unknown, label: string) {
    let canonicalized: Canonicalized;
    try {
      canonicalized = canonicalizeSchema(schema, label, {
        maxBytes: this.maxSchemaBytes,
        maxDepth: this.maxDepth,
        maxNodes: this.maxNodes
      });
    } catch (error) {
      this.reject(error instanceof SchemaTooLargeError ? "too_large" : "invalid");
      throw error;
    }
    const digest = this.digestFn(canonicalized.canonical);
    return { ...canonicalized, digest, key: `v${COMPILED_SCHEMA_CACHE_VERSION}:${digest}` };
  }

  private lookup(
    prepared: ReturnType<CompiledSchemaCache["prepare"]>,
    label: string
  ): CompiledSchemaResult | undefined {
    const entry = this.entries.get(prepared.key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.remove(prepared.key, entry);
      this.expirations = saturatingInc(this.expirations);
      this.emit({ type: "expiration" });
      return undefined;
    }
    if (entry.artifact.canonical !== prepared.canonical) {
      // Digest collision: never reuse another schema's artifact, and do not
      // displace the incumbent entry.
      this.reject("collision");
      const artifact = this.buildArtifact(prepared, label);
      return { artifact, cacheHit: false, cached: false };
    }
    entry.lastAccessSeq = ++this.seq;
    this.hits = saturatingInc(this.hits);
    this.emit({ type: "hit" });
    return { artifact: entry.artifact, cacheHit: true, cached: true };
  }

  /** Structural validation, then artifact construction. Throws on invalid. */
  private buildArtifact(
    prepared: ReturnType<CompiledSchemaCache["prepare"]>,
    label: string
  ): CompiledResourceSchema {
    const parsed = JSON.parse(prepared.canonical) as JsonObject;
    try {
      validateSchemaStructure(parsed, label);
    } catch (error) {
      this.reject("invalid");
      throw error;
    }
    const properties = isPlainObject(parsed.properties) ? Object.keys(parsed.properties) : [];
    const required = Array.isArray(parsed.required)
      ? parsed.required.filter((entry): entry is string => typeof entry === "string")
      : [];
    return {
      digest: prepared.digest,
      canonical: prepared.canonical,
      byteLength: prepared.byteLength,
      nodeCount: prepared.nodeCount,
      schema: deepFreeze(parsed),
      propertyNames: Object.freeze(properties.sort()),
      required: Object.freeze(required.sort())
    };
  }

  /** Insert under the entry/byte bounds, evicting deterministically. */
  private store(artifact: CompiledResourceSchema): boolean {
    const key = `v${COMPILED_SCHEMA_CACHE_VERSION}:${artifact.digest}`;
    const costBytes = artifact.byteLength * 2 + ENTRY_OVERHEAD_BYTES;
    if (costBytes > this.maxBytes) {
      this.reject("too_large_for_cache");
      return false;
    }
    const incumbent = this.entries.get(key);
    if (incumbent !== undefined) {
      if (incumbent.artifact.canonical !== artifact.canonical) {
        this.reject("collision");
        return false;
      }
      this.remove(key, incumbent);
    }
    this.purgeExpired();
    while (this.entries.size >= this.maxEntries || this.totalBytes + costBytes > this.maxBytes) {
      if (!this.evictLeastRecentlyUsed()) break;
    }
    if (this.entries.size >= this.maxEntries || this.totalBytes + costBytes > this.maxBytes) {
      this.reject("too_large_for_cache");
      return false;
    }
    const seq = ++this.seq;
    this.entries.set(key, {
      artifact,
      costBytes,
      insertedSeq: seq,
      lastAccessSeq: seq,
      expiresAt: this.now() + this.ttlMs
    });
    this.totalBytes += costBytes;
    return true;
  }

  private purgeExpired(): void {
    const now = this.now();
    const expired = [...this.entries.entries()]
      .filter(([, entry]) => entry.expiresAt <= now)
      .sort(
        ([keyA, a], [keyB, b]) =>
          a.expiresAt - b.expiresAt || a.insertedSeq - b.insertedSeq || keyA.localeCompare(keyB)
      );
    for (const [key, entry] of expired) {
      this.remove(key, entry);
      this.expirations = saturatingInc(this.expirations);
      this.emit({ type: "expiration" });
    }
  }

  private evictLeastRecentlyUsed(): boolean {
    let victimKey: string | undefined;
    let victim: CacheEntry | undefined;
    for (const [key, entry] of this.entries) {
      if (
        victim === undefined ||
        entry.lastAccessSeq < victim.lastAccessSeq ||
        (entry.lastAccessSeq === victim.lastAccessSeq &&
          (entry.insertedSeq < victim.insertedSeq ||
            (entry.insertedSeq === victim.insertedSeq && key < (victimKey as string))))
      ) {
        victimKey = key;
        victim = entry;
      }
    }
    if (victimKey === undefined || victim === undefined) return false;
    this.remove(victimKey, victim);
    this.evictions = saturatingInc(this.evictions);
    this.emit({ type: "eviction" });
    return true;
  }

  private remove(key: string, entry: CacheEntry): void {
    if (this.entries.delete(key)) this.totalBytes -= entry.costBytes;
  }

  private reject(reason: SchemaCacheRejectionReason): void {
    this.rejections[reason] = saturatingInc(this.rejections[reason]);
    this.emit({ type: "rejection", reason });
  }

  private emit(event: SchemaCacheEvent): void {
    this.onEvent?.(event, this.metrics());
  }
}

class SchemaTooLargeError extends LumenError {}

function boundedOption(
  name: string,
  value: number | undefined,
  fallback: number,
  max: number
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0 || resolved > max) {
    throw new Error(`CompiledSchemaCache ${name} must be an integer between 1 and ${max}.`);
  }
  return resolved;
}

function saturatingInc(value: number): number {
  return value >= Number.MAX_SAFE_INTEGER ? value : value + 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function invalid(label: string, detail: string): LumenError {
  return new LumenError("CATALOG_VALIDATION_FAILED", `${label} ${detail}`);
}

/**
 * Canonical JSON with hard bounds enforced while walking, so an oversized
 * or deeply nested schema is rejected before a full copy is materialized.
 * Only plain JSON values are accepted: no functions, undefined, bigint,
 * non-finite numbers, class instances, or reference cycles.
 */
function canonicalizeSchema(
  schema: unknown,
  label: string,
  limits: { maxBytes: number; maxDepth: number; maxNodes: number }
): Canonicalized {
  if (!isPlainObject(schema)) {
    throw invalid(label, "must be a JSON object schema.");
  }
  let nodes = 0;
  let bytes = 0;
  const seen = new Set<object>();
  const chunks: string[] = [];
  const push = (chunk: string) => {
    bytes += Buffer.byteLength(chunk, "utf8");
    if (bytes > limits.maxBytes) {
      throw new SchemaTooLargeError(
        "CATALOG_VALIDATION_FAILED",
        `${label} exceeds ${limits.maxBytes} bytes.`
      );
    }
    chunks.push(chunk);
  };
  const visit = (value: unknown, depth: number): void => {
    nodes += 1;
    if (depth > limits.maxDepth || nodes > limits.maxNodes) {
      throw invalid(label, "exceeds catalog complexity limits.");
    }
    if (value === null || typeof value === "boolean") {
      push(String(value));
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw invalid(label, "must contain only finite numbers.");
      push(JSON.stringify(value));
      return;
    }
    if (typeof value === "string") {
      push(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) throw invalid(label, "must not contain reference cycles.");
      seen.add(value);
      push("[");
      value.forEach((entry, index) => {
        if (index > 0) push(",");
        visit(entry, depth + 1);
      });
      push("]");
      seen.delete(value);
      return;
    }
    if (isPlainObject(value)) {
      if (seen.has(value)) throw invalid(label, "must not contain reference cycles.");
      seen.add(value);
      push("{");
      Object.keys(value)
        .sort()
        .forEach((key, index) => {
          if (index > 0) push(",");
          push(JSON.stringify(key));
          push(":");
          visit(value[key], depth + 1);
        });
      push("}");
      seen.delete(value);
      return;
    }
    throw invalid(label, "must contain only JSON values.");
  };
  visit(schema, 0);
  return { canonical: chunks.join(""), byteLength: bytes, nodeCount: nodes };
}

const subschemaMapKeys = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas"
];
const subschemaKeys = [
  "additionalProperties",
  "items",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "additionalItems"
];
const subschemaListKeys = ["allOf", "anyOf", "oneOf", "prefixItems"];

/**
 * Structural JSON Schema sanity checks for the keywords this catalog
 * understands. Unknown keywords are preserved verbatim (they are part of
 * the canonical form and digest), but known keywords with malformed values
 * and external `$ref`s fail closed: nothing is fetched or resolved.
 */
function validateSchemaStructure(schema: Record<string, unknown>, label: string): void {
  const visit = (node: Record<string, unknown>): void => {
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (
        types.length === 0 ||
        types.some((type) => typeof type !== "string" || !schemaTypes.has(type)) ||
        new Set(types).size !== types.length
      ) {
        throw invalid(label, "has an invalid type declaration.");
      }
    }
    if (node.required !== undefined) {
      if (
        !Array.isArray(node.required) ||
        node.required.some((entry) => typeof entry !== "string") ||
        new Set(node.required).size !== node.required.length
      ) {
        throw invalid(label, "has an invalid required declaration.");
      }
    }
    if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
      throw invalid(label, "has an invalid enum declaration.");
    }
    if (node.pattern !== undefined) {
      if (typeof node.pattern !== "string" || node.pattern.length > MAX_PATTERN_LENGTH) {
        throw invalid(label, "has an invalid pattern declaration.");
      }
      try {
        new RegExp(node.pattern, "u");
      } catch {
        throw invalid(label, "has an invalid pattern declaration.");
      }
    }
    for (const refKey of ["$ref", "$dynamicRef"] as const) {
      const ref = node[refKey];
      if (ref !== undefined && (typeof ref !== "string" || !ref.startsWith("#"))) {
        throw invalid(label, "must not reference external schemas.");
      }
    }
    for (const key of subschemaMapKeys) {
      const map = node[key];
      if (map === undefined) continue;
      if (!isPlainObject(map)) throw invalid(label, `has an invalid ${key} declaration.`);
      for (const subschema of Object.values(map)) visitSubschema(subschema, label, visit);
    }
    for (const key of subschemaKeys) {
      if (node[key] !== undefined) visitSubschema(node[key], label, visit);
    }
    for (const key of subschemaListKeys) {
      const list = node[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.length === 0) {
        throw invalid(label, `has an invalid ${key} declaration.`);
      }
      for (const subschema of list) visitSubschema(subschema, label, visit);
    }
  };
  visit(schema);
}

function visitSubschema(
  subschema: unknown,
  label: string,
  visit: (node: Record<string, unknown>) => void
): void {
  if (typeof subschema === "boolean") return;
  if (!isPlainObject(subschema)) throw invalid(label, "contains a malformed subschema.");
  visit(subschema);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}
