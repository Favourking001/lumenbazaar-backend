/**
 * Public build and revision metadata for health responses.
 *
 * Deployments need safe build and API-schema identifiers so clients and
 * operators can detect mixed or incompatible versions across replicas.
 * Every value produced here is public and stable for a given build:
 *
 * - `commit` — source commit the build was produced from, or "unknown".
 * - `build` — deterministic build identifier derived from the API version
 *   and commit, or "unknown" when the commit is unknown.
 * - `openApiRevision` — SHA-256 of the canonical OpenAPI document this
 *   process serves, so schema drift between replicas is detectable.
 * - `runtimeCapabilityRevision` — SHA-256 of the sorted runtime capability
 *   set (scheme/network pairs) registered in this process, or "unknown"
 *   when the capability registry has not been built yet.
 *
 * Safety rules (fail closed):
 * - No host paths, secrets, or environment values are ever exposed. The
 *   commit is accepted only when it is a plain hex object id; anything
 *   else (including a misconfigured environment value) becomes "unknown".
 * - Revision values are one-way hashes, never the underlying content.
 * - Nothing here performs I/O or throws: metadata generation is optional
 *   decoration on the liveness probe and must never break it. Any failure
 *   degrades the affected field to "unknown".
 */

import { createHash } from "node:crypto";

export const unknownMetadata = "unknown";

export type BuildMetadata = {
  commit: string;
  build: string;
  openApiRevision: string;
  runtimeCapabilityRevision: string;
};

export type RuntimeCapability = {
  scheme: string;
  network: string;
};

const commitPattern = /^[0-9a-f]{7,64}$/i;
const revisionPattern = /^sha256:[0-9a-f]{64}$/;
const capabilityPartPattern = /^[a-z0-9:_-]+$/i;

/**
 * Accept only a plain hex commit id. Any other value — a path, a URL, a
 * token, an empty string, a non-string — is reported as "unknown" rather
 * than echoed back to unauthenticated health callers.
 */
export function sanitizeCommit(raw: unknown): string {
  if (typeof raw !== "string") {
    return unknownMetadata;
  }
  const trimmed = raw.trim();
  return commitPattern.test(trimmed) ? trimmed.toLowerCase() : unknownMetadata;
}

/**
 * Deterministic build identifier for an API version + commit pair, e.g.
 * "0.1.0+000ec312cbd7". Unknown commit means the build cannot be pinned,
 * so the build identifier is "unknown" too.
 */
export function computeBuildId(version: string, commit: string): string {
  const sanitized = sanitizeCommit(commit);
  if (sanitized === unknownMetadata || version.trim() === "") {
    return unknownMetadata;
  }
  return `${version.trim()}+${sanitized.slice(0, 12)}`;
}

/**
 * Canonical JSON: object keys sorted recursively, array order preserved.
 * The same document always canonicalizes to the same string regardless of
 * key insertion order, which is what makes the revision deterministic.
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalize(entryValue)}`)
    .join(",")}}`;
}

function sha256Revision(canonicalContent: string): string {
  return `sha256:${createHash("sha256").update(canonicalContent).digest("hex")}`;
}

/**
 * Revision of an OpenAPI document: SHA-256 over its canonical JSON form.
 * Returns "unknown" instead of throwing if the document cannot be
 * canonicalized (for example, a circular structure).
 */
export function computeOpenApiRevision(spec: unknown): string {
  try {
    if (spec === null || typeof spec !== "object") {
      return unknownMetadata;
    }
    return sha256Revision(canonicalize(spec));
  } catch {
    return unknownMetadata;
  }
}

/**
 * Revision of the runtime capability set. Order and duplicates in the
 * registry do not affect the revision; only the set of registered
 * (scheme, network) pairs does. `undefined` means the registry is not
 * available yet and yields "unknown"; an empty set is a real, hashable
 * state (no schemes registered) and hashes deterministically.
 */
export function computeRuntimeCapabilityRevision(
  capabilities: ReadonlyArray<RuntimeCapability> | undefined
): string {
  try {
    if (capabilities === undefined) {
      return unknownMetadata;
    }
    const pairs = new Set<string>();
    for (const capability of capabilities) {
      if (
        typeof capability?.scheme === "string" &&
        typeof capability?.network === "string" &&
        capabilityPartPattern.test(capability.scheme) &&
        capabilityPartPattern.test(capability.network)
      ) {
        pairs.add(`${capability.scheme}@${capability.network}`);
      }
    }
    return sha256Revision(canonicalize([...pairs].sort()));
  } catch {
    return unknownMetadata;
  }
}

export type BuildMetadataInput = {
  version: string;
  /** Raw commit value from the release environment; sanitized here. */
  commit: unknown;
  /** Precomputed OpenAPI revision; validated before it is exposed. */
  openApiRevision: string;
  /** Registered runtime capabilities, or undefined when unavailable. */
  capabilities: ReadonlyArray<RuntimeCapability> | undefined;
};

/**
 * Assemble the public metadata block. Never throws: each field degrades
 * independently to "unknown" so liveness stays available even when some
 * or all revision metadata is unknown.
 */
export function getBuildMetadata(input: BuildMetadataInput): BuildMetadata {
  let commit = unknownMetadata;
  let build = unknownMetadata;
  let openApiRevision = unknownMetadata;
  let runtimeCapabilityRevision = unknownMetadata;
  try {
    commit = sanitizeCommit(input.commit);
  } catch {
    commit = unknownMetadata;
  }
  try {
    build = computeBuildId(input.version, commit);
  } catch {
    build = unknownMetadata;
  }
  try {
    openApiRevision = revisionPattern.test(input.openApiRevision)
      ? input.openApiRevision
      : unknownMetadata;
  } catch {
    openApiRevision = unknownMetadata;
  }
  try {
    runtimeCapabilityRevision = computeRuntimeCapabilityRevision(input.capabilities);
  } catch {
    runtimeCapabilityRevision = unknownMetadata;
  }
  return { commit, build, openApiRevision, runtimeCapabilityRevision };
}
