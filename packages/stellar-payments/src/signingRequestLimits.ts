import {
  TransactionBuilder,
  type FeeBumpTransaction,
  type Transaction
} from "@stellar/stellar-sdk";
import { type FacilitatorStellarSigner } from "@x402/stellar";

import { LumenError, getCorrelationId } from "@lumenbazaar/shared";

/**
 * Size limits for every input that can reach the facilitator signer.
 *
 * The signer boundary is where untrusted payment data turns into signing
 * work (in-process ed25519 signing or a KMS call), so each input is bounded
 * before expensive decoding and always before any signing provider is
 * invoked:
 *
 * - Raw byte limits are checked on the encoded form first (base64 character
 *   count, serialized request size), so an oversize request is rejected
 *   without decoding it.
 * - Decoded collection limits (operations, authorization entries,
 *   signatures, metadata entries) are checked after the bounded envelope
 *   is decoded, still before verification or signing.
 * - Rejections carry only a bounded reason code and, when available, the
 *   request correlation id. Payload data, observed sizes, and signer
 *   configuration are never included.
 *
 * The values are generous relative to a legitimate exact-scheme payment
 * (one operation, one authorization entry of a few hundred bytes, an
 * envelope well under 1 KiB, and a handful of metadata entries) while
 * keeping worst-case decoding and signing work small and predictable.
 * See docs/security/facilitator-signer.md.
 */

/** Maximum serialized size of a whole facilitator signing request. */
export const MAX_FACILITATOR_SIGNING_REQUEST_BYTES = 64 * 1024;
/** Maximum nesting depth accepted anywhere in a signing request. */
export const MAX_FACILITATOR_SIGNING_REQUEST_DEPTH = 32;
/** Maximum decoded size of a transaction envelope. */
export const MAX_FACILITATOR_ENVELOPE_BYTES = 32 * 1024;
/** Maximum base64 length of a transaction envelope (pre-decode gate). */
export const MAX_FACILITATOR_ENVELOPE_BASE64_CHARS =
  Math.ceil(MAX_FACILITATOR_ENVELOPE_BYTES / 3) * 4;
/** Maximum decoded size of one Soroban authorization entry. */
export const MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES = 8 * 1024;
/** Maximum base64 length of one authorization entry (pre-decode gate). */
export const MAX_FACILITATOR_AUTHORIZATION_ENTRY_BASE64_CHARS =
  Math.ceil(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES / 3) * 4;
/** Maximum authorization entries across all operations in an envelope. */
export const MAX_FACILITATOR_AUTHORIZATION_ENTRIES = 16;
/** Maximum operations in an envelope presented for signing. */
export const MAX_FACILITATOR_OPERATIONS = 16;
/** Maximum decorated signatures already attached to an envelope. */
export const MAX_FACILITATOR_SIGNATURES = 20;
/** Maximum serialized size of one metadata object (`extra`/`extensions`). */
export const MAX_FACILITATOR_METADATA_BYTES = 8 * 1024;
/** Maximum entries (object keys plus array items, recursively) per metadata object. */
export const MAX_FACILITATOR_METADATA_ENTRIES = 32;
/** Maximum nesting depth inside one metadata object. */
export const MAX_FACILITATOR_METADATA_DEPTH = 8;
/** Maximum raw payload handed to a signing provider (e.g. a KMS adapter). */
export const MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES = 32 * 1024;

export const FACILITATOR_SIGNING_LIMITS = {
  maxRequestBytes: MAX_FACILITATOR_SIGNING_REQUEST_BYTES,
  maxRequestDepth: MAX_FACILITATOR_SIGNING_REQUEST_DEPTH,
  maxEnvelopeBytes: MAX_FACILITATOR_ENVELOPE_BYTES,
  maxEnvelopeBase64Chars: MAX_FACILITATOR_ENVELOPE_BASE64_CHARS,
  maxAuthorizationEntryBytes: MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES,
  maxAuthorizationEntryBase64Chars: MAX_FACILITATOR_AUTHORIZATION_ENTRY_BASE64_CHARS,
  maxAuthorizationEntries: MAX_FACILITATOR_AUTHORIZATION_ENTRIES,
  maxOperations: MAX_FACILITATOR_OPERATIONS,
  maxSignatures: MAX_FACILITATOR_SIGNATURES,
  maxMetadataBytes: MAX_FACILITATOR_METADATA_BYTES,
  maxMetadataEntries: MAX_FACILITATOR_METADATA_ENTRIES,
  maxMetadataDepth: MAX_FACILITATOR_METADATA_DEPTH,
  maxSigningPayloadBytes: MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES
} as const;

/** Bounded rejection reasons. These are the only detail a rejection records. */
export type SigningRequestLimitReason =
  | "request_too_large"
  | "request_too_deep"
  | "envelope_too_large"
  | "authorization_entry_too_large"
  | "too_many_authorization_entries"
  | "too_many_operations"
  | "too_many_signatures"
  | "metadata_too_large"
  | "too_many_metadata_entries"
  | "metadata_too_deep"
  | "signing_payload_too_large"
  | "malformed_signing_request";

/**
 * Build the rejection error for a limit violation. The error reveals no
 * payload data and no signer configuration: only the bounded reason code
 * and, when it is well-formed, the ambient correlation id.
 */
export function signingLimitError(reason: SigningRequestLimitReason): LumenError {
  const correlationId = getCorrelationId();
  return new LumenError(
    "INVALID_PAYMENT_PAYLOAD",
    "Facilitator signing request exceeds the permitted size limits.",
    {
      details: {
        component: "facilitator_signer",
        reason,
        ...(correlationId !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(correlationId)
          ? { correlationId }
          : {})
      }
    }
  );
}

/**
 * Reject a whole signing request whose serialized size or nesting depth is
 * over budget. Runs on the unvalidated input, before schema decoding, and
 * stops measuring as soon as the budget is exceeded.
 */
export function assertSigningRequestWithinLimits(input: unknown): void {
  measureBounded(input, {
    maxBytes: MAX_FACILITATOR_SIGNING_REQUEST_BYTES,
    maxDepth: MAX_FACILITATOR_SIGNING_REQUEST_DEPTH,
    byteReason: "request_too_large",
    depthReason: "request_too_deep"
  });
}

/**
 * Reject an envelope whose encoded or decoded size is over budget. The
 * base64 character count is checked before any decoding happens. A
 * non-string value is left to structural validation; malformed base64 is
 * left to the existing payload validation.
 */
export function assertEnvelopeWithinLimits(transactionXdr: unknown): void {
  assertBase64WithinLimits(
    transactionXdr,
    MAX_FACILITATOR_ENVELOPE_BASE64_CHARS,
    MAX_FACILITATOR_ENVELOPE_BYTES,
    "envelope_too_large"
  );
}

/**
 * Reject a standalone authorization entry whose encoded or decoded size is
 * over budget, before it reaches a signer. Non-string values are left to
 * the caller, which fails closed on them.
 */
export function assertAuthorizationEntryWithinLimits(authEntryXdr: unknown): void {
  assertBase64WithinLimits(
    authEntryXdr,
    MAX_FACILITATOR_AUTHORIZATION_ENTRY_BASE64_CHARS,
    MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES,
    "authorization_entry_too_large"
  );
}

export type EnvelopeCollectionCounts = {
  operations: number;
  authorizationEntries: number;
  signatures: number;
  largestAuthorizationEntryBytes: number;
};

/** Reject decoded envelope collections that exceed their count/size limits. */
export function assertEnvelopeCollectionCountsWithinLimits(counts: EnvelopeCollectionCounts): void {
  if (counts.operations > MAX_FACILITATOR_OPERATIONS) {
    throw signingLimitError("too_many_operations");
  }
  if (counts.authorizationEntries > MAX_FACILITATOR_AUTHORIZATION_ENTRIES) {
    throw signingLimitError("too_many_authorization_entries");
  }
  if (counts.signatures > MAX_FACILITATOR_SIGNATURES) {
    throw signingLimitError("too_many_signatures");
  }
  if (counts.largestAuthorizationEntryBytes > MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES) {
    throw signingLimitError("authorization_entry_too_large");
  }
}

/**
 * Decode a size-bounded envelope and reject oversize decoded collections.
 * Envelopes that do not decode as Stellar XDR are left to the official
 * verifier, which rejects malformed transactions before signing (the same
 * convention as the memo policy); their raw size is already bounded by
 * {@link assertEnvelopeWithinLimits} and by the signer wrapper.
 */
export function assertDecodedEnvelopeWithinLimits(
  transactionXdr: string,
  networkPassphrase: string
): void {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(transactionXdr, networkPassphrase);
  } catch {
    return;
  }
  const transaction = "innerTransaction" in parsed ? parsed.innerTransaction : parsed;
  let authorizationEntries = 0;
  let largestAuthorizationEntryBytes = 0;
  for (const operation of transaction.operations) {
    const auth = (operation as { auth?: unknown }).auth;
    if (!Array.isArray(auth)) {
      continue;
    }
    authorizationEntries += auth.length;
    for (const entry of auth) {
      const bytes = authorizationEntryBytes(entry);
      if (bytes > largestAuthorizationEntryBytes) {
        largestAuthorizationEntryBytes = bytes;
      }
    }
  }
  assertEnvelopeCollectionCountsWithinLimits({
    operations: transaction.operations.length,
    authorizationEntries,
    signatures:
      transaction.signatures.length + (parsed === transaction ? 0 : parsed.signatures.length),
    largestAuthorizationEntryBytes
  });
}

/**
 * Reject one metadata object (`extra` or `extensions`) whose serialized
 * size, entry count, or nesting depth is over budget. Absent metadata is
 * fine; present metadata of any shape is measured, and structural
 * validation still decides whether the shape itself is acceptable.
 */
export function assertMetadataWithinLimits(metadata: unknown): void {
  if (metadata === undefined || metadata === null) {
    return;
  }
  measureBounded(metadata, {
    maxBytes: MAX_FACILITATOR_METADATA_BYTES,
    maxDepth: MAX_FACILITATOR_METADATA_DEPTH,
    maxEntries: MAX_FACILITATOR_METADATA_ENTRIES,
    byteReason: "metadata_too_large",
    depthReason: "metadata_too_deep",
    entriesReason: "too_many_metadata_entries"
  });
}

/**
 * Reject a raw signing payload over budget before it reaches a signing
 * provider such as a KMS adapter. Fails closed on non-byte payloads.
 */
export function assertSigningPayloadWithinLimits(payload: unknown): void {
  if (!(payload instanceof Uint8Array)) {
    throw signingLimitError("malformed_signing_request");
  }
  if (payload.byteLength > MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES) {
    throw signingLimitError("signing_payload_too_large");
  }
}

/**
 * Wrap a facilitator signer so every signing input is size-checked before
 * the underlying signer (and therefore any KMS or in-process key) sees it.
 * Oversize or malformed inputs fail closed without invoking the signer.
 */
export function wrapFacilitatorSignerWithLimits(
  signer: FacilitatorStellarSigner
): FacilitatorStellarSigner {
  if (
    typeof signer?.signTransaction !== "function" ||
    typeof signer?.signAuthEntry !== "function"
  ) {
    throw signingLimitError("malformed_signing_request");
  }
  return {
    address: signer.address,
    signTransaction: async (xdr, opts) => {
      if (typeof xdr !== "string" || xdr.length === 0) {
        throw signingLimitError("malformed_signing_request");
      }
      assertEnvelopeWithinLimits(xdr);
      return signer.signTransaction(xdr, opts);
    },
    signAuthEntry: async (authEntry, opts) => {
      if (typeof authEntry !== "string" || authEntry.length === 0) {
        throw signingLimitError("malformed_signing_request");
      }
      assertAuthorizationEntryWithinLimits(authEntry);
      return signer.signAuthEntry(authEntry, opts);
    }
  };
}

/**
 * Serialized-size accounting used by the byte limits: UTF-8 bytes of every
 * string and key, plus JSON structural characters. Throws the bounded
 * limit error as soon as the request budget or depth budget is exceeded,
 * and fails closed on cyclic structures.
 */
export function measureSigningInputBytes(value: unknown): number {
  return measureBounded(value, {
    maxBytes: MAX_FACILITATOR_SIGNING_REQUEST_BYTES,
    maxDepth: MAX_FACILITATOR_SIGNING_REQUEST_DEPTH,
    byteReason: "request_too_large",
    depthReason: "request_too_deep"
  }).bytes;
}

function assertBase64WithinLimits(
  value: unknown,
  maxChars: number,
  maxBytes: number,
  reason: SigningRequestLimitReason
): void {
  if (typeof value !== "string") {
    return;
  }
  if (value.length > maxChars) {
    throw signingLimitError(reason);
  }
  if (decodedBase64Bytes(value) > maxBytes) {
    throw signingLimitError(reason);
  }
}

/**
 * Decoded byte count implied by a base64 string, without decoding it.
 * Returns 0 for strings that are not base64-shaped; those are rejected by
 * payload validation or the verifier, and their length is already capped.
 */
function decodedBase64Bytes(value: string): number {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return 0;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function authorizationEntryBytes(entry: unknown): number {
  const toXDR = (entry as { toXDR?: unknown } | null)?.toXDR;
  if (typeof toXDR !== "function") {
    throw signingLimitError("malformed_signing_request");
  }
  const encoded = (toXDR as () => unknown).call(entry);
  if (!(encoded instanceof Uint8Array)) {
    throw signingLimitError("malformed_signing_request");
  }
  return encoded.byteLength;
}

type MeasureOptions = {
  maxBytes: number;
  maxDepth: number;
  maxEntries?: number;
  byteReason: SigningRequestLimitReason;
  depthReason: SigningRequestLimitReason;
  entriesReason?: SigningRequestLimitReason;
};

function measureBounded(
  value: unknown,
  options: MeasureOptions
): { bytes: number; entries: number } {
  const seen = new WeakSet<object>();
  let entries = 0;

  const visit = (current: unknown, depth: number): number => {
    if (depth > options.maxDepth) {
      throw signingLimitError(options.depthReason);
    }
    if (typeof current === "string") {
      return Buffer.byteLength(current, "utf8") + 2;
    }
    if (typeof current === "number" || typeof current === "boolean") {
      return String(current).length;
    }
    if (typeof current === "bigint") {
      return String(current).length;
    }
    if (current === null || current === undefined) {
      return 4;
    }
    if (typeof current !== "object") {
      // Functions and symbols cannot arrive over JSON; fail closed rather
      // than silently under-measuring an internal caller's input.
      throw signingLimitError("malformed_signing_request");
    }
    if (seen.has(current)) {
      throw signingLimitError("malformed_signing_request");
    }
    seen.add(current);
    try {
      if (Array.isArray(current)) {
        entries += current.length;
        assertEntryBudget();
        let bytes = 2 + Math.max(0, current.length - 1);
        for (const item of current) {
          bytes += visit(item, depth + 1);
          assertByteBudget(bytes);
        }
        return bytes;
      }
      const record = current as Record<string, unknown>;
      const keys = Object.keys(record);
      entries += keys.length;
      assertEntryBudget();
      let bytes = 2 + Math.max(0, keys.length - 1);
      for (const key of keys) {
        bytes += Buffer.byteLength(key, "utf8") + 3 + visit(record[key], depth + 1);
        assertByteBudget(bytes);
      }
      return bytes;
    } finally {
      seen.delete(current);
    }
  };

  const assertByteBudget = (bytes: number) => {
    if (bytes > options.maxBytes) {
      throw signingLimitError(options.byteReason);
    }
  };
  const assertEntryBudget = () => {
    if (
      options.maxEntries !== undefined &&
      options.entriesReason !== undefined &&
      entries > options.maxEntries
    ) {
      throw signingLimitError(options.entriesReason);
    }
  };

  const bytes = visit(value, 1);
  assertByteBudget(bytes);
  return { bytes, entries };
}
