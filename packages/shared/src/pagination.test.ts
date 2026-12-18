import { describe, expect, it } from "vitest";

import {
  CURSOR_ENVELOPE_VERSION,
  LumenCursorError,
  MAX_PREVIOUS_CURSOR_KEYS,
  createSignedCursorCodec,
  decodeCursor,
  encodeCursor,
  validateCursorKeyRing
} from "./pagination.js";

describe("signed opaque pagination cursors", () => {
  const baseKeys = {
    current: { id: "k2", secret: "synthetic-test-cursor-secret-current" },
    previous: [{ id: "k1", secret: "synthetic-test-cursor-secret-previous" }]
  };

  const binding = {
    endpoint: "/v1/discovery/resources",
    filters: { network: "stellar:testnet", type: "http" },
    sort: "createdAt:asc,id:asc"
  };

  it("seals and unseals a cursor while hiding internal identifiers", () => {
    const nowMs = 1_760_000_000_000;
    const codec = createSignedCursorCodec({
      keys: baseKeys,
      defaultTtlMs: 60_000,
      now: () => nowMs
    });

    const token = codec.seal(
      { id: "resource_internal_secret_987", createdAt: "2026-10-01T00:00:00.000Z", depth: 25 },
      binding
    );

    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    const rawUtf8 = Buffer.from(token, "base64url").toString("utf8");
    expect(rawUtf8).not.toContain("resource_internal_secret_987");
    expect(rawUtf8).not.toContain("2026-10-01T00:00:00.000Z");
    expect(rawUtf8).not.toContain(baseKeys.current.secret);

    const unsealed = codec.unseal<{ id: string; createdAt: string; depth: number }>(token, {
      endpoint: "/v1/discovery/resources",
      filters: { type: "http", network: "stellar:testnet", sellerId: undefined },
      sort: "createdAt:asc,id:asc"
    });

    expect(unsealed).toEqual({
      version: CURSOR_ENVELOPE_VERSION,
      keyId: "k2",
      expiresAt: nowMs + 60_000,
      payload: {
        id: "resource_internal_secret_987",
        createdAt: "2026-10-01T00:00:00.000Z",
        depth: 25
      }
    });
  });

  it("rejects modified ciphertext, IV, auth tag, and malformed tokens deterministically", () => {
    const codec = createSignedCursorCodec({ keys: baseKeys, now: () => 1_760_000_000_000 });
    const token = codec.seal({ id: "resource_1" }, binding);
    const bytes = Buffer.from(token, "base64url");

    // Flip a bit in the ciphertext
    const tamperedPayload = Buffer.from(bytes);
    tamperedPayload[tamperedPayload.length - 1] =
      tamperedPayload[tamperedPayload.length - 1]! ^ 0x01;
    expect(() => codec.unseal(tamperedPayload.toString("base64url"), binding)).toThrowError(
      LumenCursorError
    );
    try {
      codec.unseal(tamperedPayload.toString("base64url"), binding);
    } catch (error) {
      expect((error as LumenCursorError).reason).toBe("invalid_signature");
    }

    // Flip a bit in the header key id so AAD / key lookup fails
    const tamperedKeyId = Buffer.from(bytes);
    tamperedKeyId[2] = tamperedKeyId[2]! ^ 0x01;
    expect(() => codec.unseal(tamperedKeyId.toString("base64url"), binding)).toThrowError(
      LumenCursorError
    );

    // Malformed / truncated / non-base64url tokens
    for (const bad of ["", "not!valid!cursor", "abc", Buffer.alloc(10).toString("base64url")]) {
      try {
        codec.unseal(bad, binding);
        expect.unreachable("Expected LumenCursorError");
      } catch (error) {
        expect(error).toBeInstanceOf(LumenCursorError);
        expect((error as LumenCursorError).reason).toBe("malformed");
      }
    }
  });

  it("rejects unsupported cursor envelope versions deterministically", () => {
    const codec = createSignedCursorCodec({ keys: baseKeys, now: () => 1_760_000_000_000 });
    const token = codec.seal({ id: "resource_1" }, binding);

    for (const unsupportedVersion of [0, 2, 255]) {
      const bytes = Buffer.from(token, "base64url");
      bytes[0] = unsupportedVersion;
      try {
        codec.unseal(bytes.toString("base64url"), binding);
        expect.unreachable("Expected unsupported_version");
      } catch (error) {
        expect(error).toBeInstanceOf(LumenCursorError);
        expect((error as LumenCursorError).reason).toBe("unsupported_version");
      }
    }
  });

  it("rejects cross-endpoint, filter-mismatch, and sort-mismatch cursors", () => {
    const codec = createSignedCursorCodec({ keys: baseKeys, now: () => 1_760_000_000_000 });
    const token = codec.seal({ id: "resource_1" }, binding);

    const mismatchedContexts = [
      { ...binding, endpoint: "/v1/resources" },
      { ...binding, filters: { network: "stellar:pubnet", type: "http" } },
      { ...binding, filters: { network: "stellar:testnet", type: "http", asset: "USDC" } },
      { ...binding, sort: "createdAt:desc,id:desc" }
    ];

    for (const other of mismatchedContexts) {
      try {
        codec.unseal(token, other);
        expect.unreachable("Expected context_mismatch");
      } catch (error) {
        expect(error).toBeInstanceOf(LumenCursorError);
        expect((error as LumenCursorError).reason).toBe("context_mismatch");
      }
    }
  });

  it("enforces exact expiry boundary (now < expiresAt succeeds, now >= expiresAt fails)", () => {
    let nowMs = 1_760_000_000_000;
    const codec = createSignedCursorCodec({
      keys: baseKeys,
      defaultTtlMs: 30_000,
      now: () => nowMs
    });

    const token = codec.seal({ id: "resource_1" }, binding);

    // 1 ms before expiry: still valid
    nowMs = 1_760_000_029_999;
    expect(codec.unseal<{ id: string }>(token, binding).payload.id).toBe("resource_1");

    // Exact expiry boundary: rejected
    nowMs = 1_760_000_030_000;
    try {
      codec.unseal(token, binding);
      expect.unreachable("Expected expired cursor");
    } catch (error) {
      expect(error).toBeInstanceOf(LumenCursorError);
      expect((error as LumenCursorError).reason).toBe("expired");
    }
  });

  it("supports bounded key rotation across current and previous keys and rejects retired keys", () => {
    const nowMs = 1_760_000_000_000;
    const oldCodec = createSignedCursorCodec({
      keys: { current: { id: "k1", secret: "synthetic-secret-k1" } },
      now: () => nowMs
    });
    const tokenFromK1 = oldCodec.seal({ id: "resource_1" }, binding);

    // Rotated ring: k2 is current, k1 is previous -> k1 token still verifies
    const rotatedCodec = createSignedCursorCodec({
      keys: {
        current: { id: "k2", secret: "synthetic-secret-k2" },
        previous: [{ id: "k1", secret: "synthetic-secret-k1" }]
      },
      now: () => nowMs
    });
    const unsealed = rotatedCodec.unseal<{ id: string }>(tokenFromK1, binding);
    expect(unsealed.keyId).toBe("k1");
    expect(unsealed.payload.id).toBe("resource_1");

    // After k1 is retired -> k1 token is rejected deterministically
    const retiredCodec = createSignedCursorCodec({
      keys: {
        current: { id: "k3", secret: "synthetic-secret-k3" },
        previous: [{ id: "k2", secret: "synthetic-secret-k2" }]
      },
      now: () => nowMs
    });
    try {
      retiredCodec.unseal(tokenFromK1, binding);
      expect.unreachable("Expected unknown_key");
    } catch (error) {
      expect(error).toBeInstanceOf(LumenCursorError);
      expect((error as LumenCursorError).reason).toBe("unknown_key");
    }
  });

  it("enforces bounded previous-key count and unique key IDs", () => {
    const tooManyPrevious = Array.from({ length: MAX_PREVIOUS_CURSOR_KEYS + 1 }, (_, index) => ({
      id: `prev-${index}`,
      secret: `synthetic-secret-${index}`
    }));

    expect(() =>
      validateCursorKeyRing({
        current: { id: "current", secret: "synthetic-current" },
        previous: tooManyPrevious
      })
    ).toThrow(/maximum/i);

    expect(() =>
      validateCursorKeyRing({
        current: { id: "k1", secret: "synthetic-a" },
        previous: [{ id: "k1", secret: "synthetic-b" }]
      })
    ).toThrow(/duplicate/i);
  });

  it("preserves legacy encodeCursor/decodeCursor behavior for internal callers", () => {
    const legacy = encodeCursor({ id: "resource_42", depth: 10 });
    expect(decodeCursor(legacy)).toEqual({ id: "resource_42", depth: 10 });
    expect(() => decodeCursor("not-valid-json")).toThrow(LumenCursorError);
  });
});
