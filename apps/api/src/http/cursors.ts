import { randomBytes } from "node:crypto";

import {
  type CursorBindingContext,
  type CursorKeyRing,
  type CursorSigningKey,
  DEFAULT_CURSOR_TTL_MS,
  MAX_PREVIOUS_CURSOR_KEYS,
  type SignedCursorCodec,
  createSignedCursorCodec
} from "@lumenbazaar/shared";

export type ApiCursorCodecOptions = {
  keys?: CursorKeyRing;
  defaultTtlMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
};

/**
 * Parse previous signing keys from an environment string formatted as
 * comma-separated `keyId:secret` entries (or bare secrets assigned
 * deterministic `prev-N` IDs). Bounded to {@link MAX_PREVIOUS_CURSOR_KEYS}.
 */
export function parsePreviousCursorKeys(raw: string | undefined): CursorSigningKey[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }

  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length > MAX_PREVIOUS_CURSOR_KEYS) {
    throw new Error(
      `CURSOR_PREVIOUS_SIGNING_SECRETS supports at most ${MAX_PREVIOUS_CURSOR_KEYS} rotated keys.`
    );
  }

  return entries.map((entry, index) => {
    const separator = entry.indexOf(":");
    if (separator > 0) {
      return {
        id: entry.slice(0, separator).trim(),
        secret: entry.slice(separator + 1).trim()
      };
    }
    return {
      id: `prev-${index + 1}`,
      secret: entry
    };
  });
}

/**
 * Build a signed opaque cursor codec for API routes. Uses explicit keys when
 * supplied, otherwise reads `CURSOR_SIGNING_SECRET`, `CURSOR_SIGNING_KEY_ID`,
 * `CURSOR_PREVIOUS_SIGNING_SECRETS`, and `CURSOR_TTL_MS` from the environment,
 * falling back to a process-local ephemeral random key in local/test runs.
 */
export function createApiCursorCodec(options: ApiCursorCodecOptions = {}): SignedCursorCodec {
  const env = options.env ?? process.env;
  const keys: CursorKeyRing = options.keys ?? {
    current: {
      id: env.CURSOR_SIGNING_KEY_ID?.trim() || "k1",
      secret: env.CURSOR_SIGNING_SECRET?.trim() || randomBytes(32).toString("hex")
    },
    previous: parsePreviousCursorKeys(env.CURSOR_PREVIOUS_SIGNING_SECRETS)
  };

  const envTtl =
    env.CURSOR_TTL_MS !== undefined && env.CURSOR_TTL_MS.trim().length > 0
      ? Number(env.CURSOR_TTL_MS)
      : undefined;

  return createSignedCursorCodec({
    keys,
    defaultTtlMs: options.defaultTtlMs ?? envTtl ?? DEFAULT_CURSOR_TTL_MS,
    ...(options.now === undefined ? {} : { now: options.now })
  });
}

export function unsealRouteCursor(
  codec: SignedCursorCodec,
  rawCursor: unknown,
  binding: CursorBindingContext
): string | undefined {
  if (rawCursor === undefined || rawCursor === null || rawCursor === "") {
    return undefined;
  }
  if (typeof rawCursor !== "string") {
    return codec.unseal<string>("", binding).payload;
  }
  return codec.unseal<string>(rawCursor, binding).payload;
}

export function sealRouteCursor(
  codec: SignedCursorCodec,
  innerCursor: string | null,
  binding: CursorBindingContext
): string | null {
  if (innerCursor === null) {
    return null;
  }
  return codec.seal(innerCursor, binding);
}
