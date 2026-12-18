import { describe, expect, it } from "vitest";

import {
  computeBuildId,
  computeOpenApiRevision,
  computeRuntimeCapabilityRevision,
  getBuildMetadata,
  sanitizeCommit,
  unknownMetadata
} from "./buildMetadata.js";

const commit = "000ec312cbd726db7e5c5ecadaaa9c835cf1db21";

describe("sanitizeCommit", () => {
  it("accepts hex object ids and normalizes case", () => {
    expect(sanitizeCommit(commit)).toBe(commit);
    expect(sanitizeCommit(commit.toUpperCase())).toBe(commit);
    expect(sanitizeCommit(`  ${commit}  `)).toBe(commit);
    expect(sanitizeCommit("abc1234")).toBe("abc1234");
  });

  it("fails closed on anything that is not a plain hex id", () => {
    for (const raw of [
      undefined,
      null,
      "",
      "unknown",
      "/home/deploy/app",
      "https://example.com/repo.git",
      "token=super-secret-value",
      "zzzzzzz",
      "abc123",
      42,
      { commit }
    ]) {
      expect(sanitizeCommit(raw)).toBe(unknownMetadata);
    }
  });
});

describe("computeBuildId", () => {
  it("is deterministic for the same version and commit", () => {
    expect(computeBuildId("0.1.0", commit)).toBe("0.1.0+000ec312cbd7");
    expect(computeBuildId("0.1.0", commit)).toBe(computeBuildId("0.1.0", commit));
    expect(computeBuildId("0.1.0", "1111111111111111111111111111111111111111")).not.toBe(
      computeBuildId("0.1.0", commit)
    );
  });

  it("is unknown when the commit is unknown", () => {
    expect(computeBuildId("0.1.0", unknownMetadata)).toBe(unknownMetadata);
    expect(computeBuildId("0.1.0", "/etc/passwd")).toBe(unknownMetadata);
    expect(computeBuildId("", commit)).toBe(unknownMetadata);
  });
});

describe("computeOpenApiRevision", () => {
  it("is deterministic and insensitive to key order", () => {
    const spec = { openapi: "3.1.0", info: { title: "API", version: "0.1.0" }, paths: {} };
    const reordered = { paths: {}, info: { version: "0.1.0", title: "API" }, openapi: "3.1.0" };
    expect(computeOpenApiRevision(spec)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeOpenApiRevision(spec)).toBe(computeOpenApiRevision(reordered));
  });

  it("changes when the document changes", () => {
    const before = computeOpenApiRevision({ openapi: "3.1.0", paths: {} });
    const after = computeOpenApiRevision({ openapi: "3.1.0", paths: { "/health": {} } });
    expect(after).not.toBe(before);
  });

  it("returns unknown instead of throwing on unhashable input", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(computeOpenApiRevision(circular)).toBe(unknownMetadata);
    expect(computeOpenApiRevision(undefined)).toBe(unknownMetadata);
    expect(computeOpenApiRevision("not a spec")).toBe(unknownMetadata);
  });
});

describe("computeRuntimeCapabilityRevision", () => {
  it("is deterministic and insensitive to order and duplicates", () => {
    const capabilities = [
      { scheme: "exact", network: "stellar:testnet" },
      { scheme: "upto", network: "stellar:testnet" }
    ];
    const shuffled = [...capabilities].reverse().concat(capabilities[0]!);
    expect(computeRuntimeCapabilityRevision(capabilities)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeRuntimeCapabilityRevision(capabilities)).toBe(
      computeRuntimeCapabilityRevision(shuffled)
    );
  });

  it("distinguishes different capability sets, including the empty set", () => {
    const exactOnly = computeRuntimeCapabilityRevision([
      { scheme: "exact", network: "stellar:testnet" }
    ]);
    const none = computeRuntimeCapabilityRevision([]);
    expect(none).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(exactOnly).not.toBe(none);
  });

  it("is unknown while the registry is unavailable", () => {
    expect(computeRuntimeCapabilityRevision(undefined)).toBe(unknownMetadata);
  });

  it("ignores malformed capability entries instead of leaking them", () => {
    const revision = computeRuntimeCapabilityRevision([
      { scheme: "exact", network: "stellar:testnet" },
      { scheme: "/home/secret", network: "token=abc" }
    ]);
    expect(revision).toBe(
      computeRuntimeCapabilityRevision([{ scheme: "exact", network: "stellar:testnet" }])
    );
  });
});

describe("getBuildMetadata", () => {
  it("assembles every public field deterministically", () => {
    const input = {
      version: "0.1.0",
      commit,
      openApiRevision: computeOpenApiRevision({ openapi: "3.1.0" }),
      capabilities: [{ scheme: "exact", network: "stellar:testnet" }]
    };
    const metadata = getBuildMetadata(input);
    expect(metadata).toEqual({
      commit,
      build: "0.1.0+000ec312cbd7",
      openApiRevision: input.openApiRevision,
      runtimeCapabilityRevision: computeRuntimeCapabilityRevision(input.capabilities)
    });
    expect(getBuildMetadata(input)).toEqual(metadata);
  });

  it("degrades each unknown field independently without throwing", () => {
    expect(
      getBuildMetadata({
        version: "0.1.0",
        commit: undefined,
        openApiRevision: "not-a-revision",
        capabilities: undefined
      })
    ).toEqual({
      commit: unknownMetadata,
      build: unknownMetadata,
      openApiRevision: unknownMetadata,
      runtimeCapabilityRevision: unknownMetadata
    });
  });

  it("never echoes a sensitive commit value", () => {
    const metadata = getBuildMetadata({
      version: "0.1.0",
      commit: "/srv/app/.env SECRET=hunter2",
      openApiRevision: unknownMetadata,
      capabilities: []
    });
    expect(JSON.stringify(metadata)).not.toContain("hunter2");
    expect(JSON.stringify(metadata)).not.toContain("/srv");
    expect(metadata.commit).toBe(unknownMetadata);
    expect(metadata.build).toBe(unknownMetadata);
  });
});
