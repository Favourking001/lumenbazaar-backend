# Seller API key usage audit

Authorized sellers can inspect when and how their API keys were used,
without exposing key material or raw credentials.

## What is recorded

Every request authenticated with a seller API key produces one usage
record:

- `keyId` — the identifier of the key that was used, never the key secret
  or its hash
- `sellerId` — the owning seller, enforced on every query
- `method` and `routeTemplate` — for example `GET` and
  `/v1/sellers/:sellerId/api-keys`; concrete URLs and query strings are
  never stored
- `outcome` — `success` (2xx/3xx), `denied` (401/403), `rate_limited`
  (429), `client_error` (other 4xx), or `server_error` (5xx), with the
  numeric `statusCode`
- `sourceFingerprint` — a keyed one-way fingerprint of the caller, so
  repeat callers can be recognised without persisting where they called
  from
- `createdAt` — when the request completed

Raw IP addresses, tokens, request bodies, and user agents are never
stored. Requests whose key fails authentication (malformed, revoked, or
expired) are not attributable to a key identifier and are not recorded;
denied requests made with a valid key (wrong seller, missing scope,
suspension) are recorded against that key with the `denied` outcome.

## Endpoints

Both endpoints fail closed: they require a valid seller API key with the
`seller:read` scope belonging to the seller in the path. Unauthenticated
reads are rejected, and one seller can never read another seller's usage.

- `GET /v1/sellers/{sellerId}/api-keys/usage` — bounded list, newest
  first. Query filters: `keyId`, `outcome`, `from`, `to`, plus cursor
  pagination (`limit` defaults to 25, maximum 100).
- `GET /v1/sellers/{sellerId}/api-keys/usage/summary` — totals by
  outcome, key, and route template over a window of at most 366 days
  (default: the last 30 days), with per-group results capped at 100.

## Retention and redaction

Usage records are deleted by retention cleanup after
`SELLER_API_KEY_USAGE_RETENTION_DAYS` days (default 90). Cleanup runs at
API startup and periodically thereafter, deleting in bounded batches.
Seller API key plaintext (`lbk_...`) is also covered by the shared
redaction patterns, so key material cannot survive into logs or audit
metadata.
