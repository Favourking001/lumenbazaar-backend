# Signed Opaque Pagination Cursors

Public cursor-paginated HTTP endpoints (`/v1/discovery/resources`, `/v1/discovery/search`, `/v1/resources`, and `/v1/sellers/:sellerId/api-keys/usage`) seal pagination cursors in a versioned, authenticated, opaque envelope defined in `packages/shared/src/pagination.ts`.

## Envelope Format (`v1`)

Each cursor token is a single URL-safe `base64url` string (`/^[A-Za-z0-9_-]+$/`, max 2048 characters) encoding:

| Offset             | Length        | Field         | Purpose                                                                                                                                                                 |
| ------------------ | ------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`                | `1 byte`      | `version`     | Envelope format version (`0x01`). Unsupported versions fail closed with `unsupported_version`.                                                                          |
| `1`                | `1 byte`      | `keyIdLength` | Byte length (`1..32`) of the signing key identifier.                                                                                                                    |
| `2`                | `keyIdLength` | `keyId`       | Non-secret UTF-8 key identifier used to select a verification key during rotation.                                                                                      |
| `2 + keyIdLength`  | `12 bytes`    | `iv`          | Fresh random AES-256-GCM nonce per issued cursor.                                                                                                                       |
| `14 + keyIdLength` | `16 bytes`    | `authTag`     | AES-256-GCM authentication tag covering both ciphertext and AAD (`version \|\| keyIdLength \|\| keyId`).                                                                |
| `30 + keyIdLength` | variable      | `ciphertext`  | Encrypted JSON payload `{ p, e, ep, c }` containing the inner cursor payload (`p`), expiry epoch ms (`e`), endpoint (`ep`), and canonical SHA-256 context digest (`c`). |

Encryption and authentication keys are derived per key ID via `HMAC-SHA256(secret, "lumenbazaar:pagination-cursor:v1:<keyId>")`. Raw internal resource IDs, snapshot IDs, timestamps, and signing material never appear in plaintext inside the cursor token or in error responses.

## Context Binding and Expiry

- **Context binding:** Every cursor is bound to `{ endpoint, filters, sort }` via a canonical SHA-256 digest (`canonicalSerialize` sorts keys and drops `undefined` fields). Replaying a cursor on another endpoint, with changed filter parameters, or with a different sort order fails deterministically with HTTP `400` (`VALIDATION_FAILED`, `details.reason = "context_mismatch"`).
- **Expiry:** Cursors default to a 15-minute TTL (`DEFAULT_CURSOR_TTL_MS = 900_000`, configurable up to 24 hours via `CURSOR_TTL_MS`). Requests at or past `expiresAt` (`now >= expiresAt`) fail deterministically with HTTP `400` (`VALIDATION_FAILED`, `details.reason = "expired"`).

## Key Rotation

`createApiCursorCodec` reads:

- `CURSOR_SIGNING_KEY_ID` (default `"k1"`)
- `CURSOR_SIGNING_SECRET` (required in deployed environments; local/test falls back to a process-local random 32-byte key)
- `CURSOR_PREVIOUS_SIGNING_SECRETS` (comma-separated `keyId:secret` entries, bounded to at most `3` previous keys via `MAX_PREVIOUS_CURSOR_KEYS`)
- `CURSOR_TTL_MS` (optional TTL override in milliseconds)

### Rotation Procedure

1. Generate a new key ID and secret (e.g., `k2`).
2. Deploy with `CURSOR_SIGNING_KEY_ID=k2`, `CURSOR_SIGNING_SECRET=<new-secret>`, and `CURSOR_PREVIOUS_SIGNING_SECRETS=k1:<old-secret>`.
3. New cursors are sealed with `k2`, while in-flight `k1` cursors continue to verify until they expire.
4. Once `CURSOR_TTL_MS` has elapsed after deployment, remove `k1` from `CURSOR_PREVIOUS_SIGNING_SECRETS`.
