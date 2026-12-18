import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from "node:crypto";

export const defaultPageLimit = 25;
export const maxPageLimit = 100;

/**
 * Maximum number of results a client may page through with cursors on a
 * single listing. Cursors carry the depth (number of results already
 * returned); requesting a page at or beyond this depth is rejected with
 * RESULT_WINDOW_EXCEEDED instead of running another expensive scan.
 */
export const maxResultWindow = 1000;

export const CURSOR_ENVELOPE_VERSION = 1 as const;
export const DEFAULT_CURSOR_TTL_MS = 15 * 60 * 1000;
export const MAX_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PREVIOUS_CURSOR_KEYS = 3;
export const MAX_CURSOR_TOKEN_LENGTH = 2048;

const CURSOR_IV_BYTES = 12;
const CURSOR_AUTH_TAG_BYTES = 16;
const MAX_CURSOR_KEY_ID_BYTES = 32;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export type CursorErrorReason =
  | "malformed"
  | "unsupported_version"
  | "invalid_signature"
  | "unknown_key"
  | "expired"
  | "context_mismatch";

export type PaginationQuery = {
  cursor?: string;
  limit?: number;
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
};

export type DecodedCursor = {
  id: string;
  createdAt?: string;
  /**
   * Number of results already returned before this cursor. Absent on
   * cursors issued before result-window enforcement; treated as 0.
   */
  depth?: number;
};

export type CursorSigningKey = {
  id: string;
  secret: string;
};

export type CursorKeyRing = {
  current: CursorSigningKey;
  previous?: readonly CursorSigningKey[];
};

export type CursorBindingContext = {
  endpoint: string;
  filters?: Record<string, unknown>;
  sort?: string;
};

export type SignedCursorCodecOptions = {
  keys: CursorKeyRing;
  defaultTtlMs?: number;
  now?: () => number;
};

export type SealCursorOptions = {
  ttlMs?: number;
};

export type UnsealedCursor<T> = {
  version: typeof CURSOR_ENVELOPE_VERSION;
  keyId: string;
  expiresAt: number;
  payload: T;
};

export type SignedCursorCodec = {
  seal<T>(payload: T, binding: CursorBindingContext, options?: SealCursorOptions): string;
  unseal<T>(token: string, binding: CursorBindingContext): UnsealedCursor<T>;
  keyIds(): readonly string[];
};

type InternalCursorEnvelope<T> = {
  p: T;
  e: number;
  ep: string;
  c: string;
};

export function normalizeLimit(limit: number | undefined) {
  if (limit === undefined || Number.isNaN(limit)) {
    return defaultPageLimit;
  }

  return Math.min(Math.max(Math.trunc(limit), 1), maxPageLimit);
}

export function encodeCursor(cursor: DecodedCursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): DecodedCursor | undefined {
  if (cursor === undefined || cursor.length === 0) {
    return undefined;
  }

  let decoded: DecodedCursor;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as DecodedCursor;
  } catch {
    throw new LumenCursorError("malformed", "Invalid pagination cursor.");
  }

  if (
    decoded === null ||
    typeof decoded !== "object" ||
    typeof decoded.id !== "string" ||
    decoded.id.length === 0
  ) {
    throw new LumenCursorError("malformed", "Invalid pagination cursor.");
  }

  return decoded;
}

export class LumenCursorError extends Error {
  readonly reason: CursorErrorReason;

  constructor(
    reason: CursorErrorReason = "malformed",
    message = defaultCursorErrorMessage(reason)
  ) {
    super(message);
    this.name = "LumenCursorError";
    this.reason = reason;
  }
}

function defaultCursorErrorMessage(reason: CursorErrorReason): string {
  switch (reason) {
    case "expired":
      return "Pagination cursor has expired; restart pagination without a cursor.";
    case "context_mismatch":
      return "Pagination cursor does not match this endpoint, filter set, or sort order.";
    case "unsupported_version":
      return "Pagination cursor version is not supported.";
    case "unknown_key":
    case "invalid_signature":
    case "malformed":
      return "Invalid pagination cursor.";
  }
}

export function validateCursorKeyRing(ring: CursorKeyRing): CursorKeyRing {
  const previous = ring.previous ?? [];
  if (previous.length > MAX_PREVIOUS_CURSOR_KEYS) {
    throw new Error(
      `Cursor key ring exceeds maximum of ${MAX_PREVIOUS_CURSOR_KEYS} previous signing keys.`
    );
  }

  const seenIds = new Set<string>();
  for (const key of [ring.current, ...previous]) {
    const idBytes = Buffer.from(key.id, "utf8");
    if (idBytes.length === 0 || idBytes.length > MAX_CURSOR_KEY_ID_BYTES) {
      throw new Error(`Cursor signing key id must be 1 to ${MAX_CURSOR_KEY_ID_BYTES} UTF-8 bytes.`);
    }
    if (key.secret.length === 0) {
      throw new Error(`Cursor signing key "${key.id}" must have a non-empty secret.`);
    }
    if (seenIds.has(key.id)) {
      throw new Error(`Duplicate cursor signing key id "${key.id}".`);
    }
    seenIds.add(key.id);
  }

  return {
    current: { id: ring.current.id, secret: ring.current.secret },
    previous: previous.map((key) => ({ id: key.id, secret: key.secret }))
  };
}

export function createSignedCursorCodec(options: SignedCursorCodecOptions): SignedCursorCodec {
  const ring = validateCursorKeyRing(options.keys);
  const defaultTtlMs = normalizeTtlMs(options.defaultTtlMs ?? DEFAULT_CURSOR_TTL_MS);
  const now = options.now ?? (() => Date.now());

  const derivedKeys = new Map<string, Buffer>();
  for (const key of [ring.current, ...(ring.previous ?? [])]) {
    derivedKeys.set(key.id, deriveEnvelopeKey(key));
  }
  const currentKeyId = ring.current.id;
  const currentKeyIdBytes = Buffer.from(currentKeyId, "utf8");
  const currentDerivedKey = derivedKeys.get(currentKeyId)!;

  return {
    seal<T>(payload: T, binding: CursorBindingContext, sealOptions?: SealCursorOptions): string {
      const endpoint = normalizeEndpoint(binding.endpoint);
      const ttlMs = normalizeTtlMs(sealOptions?.ttlMs ?? defaultTtlMs);
      const expiresAt = now() + ttlMs;
      const envelope: InternalCursorEnvelope<T> = {
        p: payload,
        e: expiresAt,
        ep: endpoint,
        c: computeBindingDigest(endpoint, binding.filters, binding.sort)
      };

      const header = Buffer.concat([
        Buffer.from([CURSOR_ENVELOPE_VERSION, currentKeyIdBytes.length]),
        currentKeyIdBytes
      ]);
      const iv = randomBytes(CURSOR_IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", currentDerivedKey, iv);
      cipher.setAAD(header);
      const plaintext = Buffer.from(JSON.stringify(envelope), "utf8");
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const authTag = cipher.getAuthTag();

      return Buffer.concat([header, iv, authTag, ciphertext]).toString("base64url");
    },

    unseal<T>(token: string, binding: CursorBindingContext): UnsealedCursor<T> {
      if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > MAX_CURSOR_TOKEN_LENGTH ||
        !BASE64URL_PATTERN.test(token)
      ) {
        throw new LumenCursorError("malformed");
      }

      const raw = Buffer.from(token, "base64url");
      if (raw.length < 2 + 1 + CURSOR_IV_BYTES + CURSOR_AUTH_TAG_BYTES + 1) {
        throw new LumenCursorError("malformed");
      }

      const version = raw[0];
      if (version !== CURSOR_ENVELOPE_VERSION) {
        throw new LumenCursorError("unsupported_version");
      }

      const keyIdLen = raw[1]!;
      const headerLen = 2 + keyIdLen;
      const minTotalLen = headerLen + CURSOR_IV_BYTES + CURSOR_AUTH_TAG_BYTES + 1;
      if (keyIdLen === 0 || keyIdLen > MAX_CURSOR_KEY_ID_BYTES || raw.length < minTotalLen) {
        throw new LumenCursorError("malformed");
      }

      const header = raw.subarray(0, headerLen);
      const keyId = raw.subarray(2, headerLen).toString("utf8");
      const derivedKey = derivedKeys.get(keyId);
      if (derivedKey === undefined) {
        throw new LumenCursorError("unknown_key");
      }

      const ivStart = headerLen;
      const tagStart = ivStart + CURSOR_IV_BYTES;
      const ciphertextStart = tagStart + CURSOR_AUTH_TAG_BYTES;
      const iv = raw.subarray(ivStart, tagStart);
      const authTag = raw.subarray(tagStart, ciphertextStart);
      const ciphertext = raw.subarray(ciphertextStart);

      let plaintext: Buffer;
      try {
        const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv);
        decipher.setAAD(header);
        decipher.setAuthTag(authTag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        throw new LumenCursorError("invalid_signature");
      }

      let envelope: InternalCursorEnvelope<T>;
      try {
        envelope = JSON.parse(plaintext.toString("utf8")) as InternalCursorEnvelope<T>;
      } catch {
        throw new LumenCursorError("malformed");
      }

      if (
        envelope === null ||
        typeof envelope !== "object" ||
        typeof envelope.e !== "number" ||
        !Number.isFinite(envelope.e) ||
        typeof envelope.ep !== "string" ||
        typeof envelope.c !== "string" ||
        !("p" in envelope)
      ) {
        throw new LumenCursorError("malformed");
      }

      const expectedEndpoint = normalizeEndpoint(binding.endpoint);
      const expectedDigest = computeBindingDigest(expectedEndpoint, binding.filters, binding.sort);
      if (envelope.ep !== expectedEndpoint || !constantTimeEqualUtf8(envelope.c, expectedDigest)) {
        throw new LumenCursorError("context_mismatch");
      }

      if (now() >= envelope.e) {
        throw new LumenCursorError("expired");
      }

      return {
        version: CURSOR_ENVELOPE_VERSION,
        keyId,
        expiresAt: envelope.e,
        payload: envelope.p
      };
    },

    keyIds(): readonly string[] {
      return [...derivedKeys.keys()];
    }
  };
}

function deriveEnvelopeKey(key: CursorSigningKey): Buffer {
  return createHmac("sha256", key.secret)
    .update(`lumenbazaar:pagination-cursor:v${CURSOR_ENVELOPE_VERSION}:${key.id}`, "utf8")
    .digest();
}

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (trimmed.length === 0) {
    throw new Error("Cursor binding endpoint must be non-empty.");
  }
  return trimmed;
}

function normalizeTtlMs(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_CURSOR_TTL_MS) {
    throw new Error(`Cursor TTL must be between 1 and ${MAX_CURSOR_TTL_MS} ms.`);
  }
  return Math.trunc(ttlMs);
}

function computeBindingDigest(
  endpoint: string,
  filters: Record<string, unknown> | undefined,
  sort: string | undefined
): string {
  const canonical = canonicalSerialize({
    endpoint,
    filters: filters ?? {},
    sort: sort ?? ""
  });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalSerialize(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`).join(",")}}`;
}

function constantTimeEqualUtf8(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}
