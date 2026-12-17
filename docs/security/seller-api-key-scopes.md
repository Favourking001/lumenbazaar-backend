# Seller API key scopes

Seller API keys (`lbk_...`, presented in the `X-Api-Key` header) are limited
to explicit fine-grained scopes. Scopes are the only authorization mechanism
for key-authenticated calls: a key cannot access a seller-facing route
outside its granted scopes, and scope failures return the public error model
(`403` with code `FORBIDDEN` and `details.requiredScope` /
`details.grantedScopes`). Granted scope names are not secret and may appear
in errors and in redacted audit events; key material never does.

Requests without a seller API key keep the existing unauthenticated
(testnet/public) behaviour, and public read routes (for example
`GET /v1/resources` and discovery) stay public for every caller. Presenting
a malformed, revoked, or expired seller key always fails closed.

## Scope vocabulary

The vocabulary is stable: existing values never change meaning, and new
capabilities are added as new scopes.

| Scope             | Capability                                                                |
| ----------------- | ------------------------------------------------------------------------- |
| `resources:read`  | Read the owning seller's catalog resources and resource versions.         |
| `resources:write` | Catalog writes: create, update, delete, roll back, restore, and catalog.  |
| `seller:read`     | Read the owning seller's profile and API key metadata.                    |
| `seller:write`    | Seller administration: verify domain; issue, rotate, and revoke API keys. |
| `payments:read`   | Read payment sessions, receipts, and receipt streams.                     |
| `webhooks:manage` | Webhook management: endpoints, secrets, deliveries, and events.           |

Unknown scope values are rejected when a key is issued, and a key can never
grant scopes beyond its own: scopes requested while issuing a key with a
key-authenticated call, or while rotating a key, must be a subset of the
granted scopes of the calling key (and, for rotation, of the key being
rotated). Widening a key's capabilities requires issuing a new key through
the seller's normal administration path, never rotation.

## Route boundaries

Scope enforcement happens at the seller-facing route boundary, before the
handler runs, and is always combined with seller ownership checks (a key
only ever acts for its owning seller and that seller's resources).

| Routes                                                                                    | Required scope    |
| ----------------------------------------------------------------------------------------- | ----------------- |
| `POST /v1/resources`, `PATCH`/`DELETE /v1/resources/{id}`                                 | `resources:write` |
| `POST /v1/resources/{id}/rollback`, `POST /v1/resources/{id}/restore`                     | `resources:write` |
| `POST /v1/sellers/{sellerId}/catalog`                                                     | `resources:write` |
| `GET /v1/resources/{id}/versions[/{version}]`                                             | `resources:read`  |
| `GET /v1/sellers/{sellerId}/resources`                                                    | `resources:read`  |
| `GET /v1/sellers/{sellerId}`, `GET /v1/sellers/{sellerId}/api-keys`                       | `seller:read`     |
| `POST /v1/sellers/{sellerId}/verify-domain`, API key issue/rotate/revoke                  | `seller:write`    |
| `GET /v1/payment-sessions/{sessionId}[/state-transitions]`                                | `payments:read`   |
| `GET /v1/receipts/{receiptId}[/verify]`, receipt stream-access/stream                     | `payments:read`   |
| `POST /v1/sellers/{sellerId}/stream-access`, `GET /v1/sellers/{sellerId}/receipts/stream` | `payments:read`   |
| `/v1/sellers/{sellerId}/webhooks[...]` (all methods)                                      | `webhooks:manage` |

No seller API key scope grants payment writes, so key-authenticated
`POST /v1/payment-sessions` and `POST /v1/payment-sessions/{id}/settle`
fail closed with `FORBIDDEN`.

## Least-privilege migration policy for existing keys

Existing keys keep exactly the scopes they were granted. In particular:

- New scopes are never auto-granted. A key issued before `payments:read`
  and `webhooks:manage` existed does not gain them; it must be reissued (or
  a new key issued) with the additional scope explicitly requested.
- `seller:read`/`seller:write` no longer cover webhook routes, and no
  pre-existing scope covers payment reads. Integrations that used a
  `seller:write` key for webhooks, or any key for payment-session/receipt
  reads, need a key carrying `webhooks:manage` / `payments:read`
  respectively before those calls succeed again. This is deliberate:
  silently widening old keys to the new capabilities would violate least
  privilege.
- A legacy key whose stored scope list is empty or contains no recognized
  scope is normalized to the read-only defaults `resources:read` and
  `seller:read`. It keeps read access to its own seller/catalog data and
  gains no write, payment, or webhook capability until reissued with
  explicit scopes.
- Unknown values in a stored scope list are dropped rather than honoured,
  so a corrupted or future scope value can never widen a key's access.

## Audit events

Key lifecycle audit events (`seller.api_key.created`,
`seller.api_key.rotated`, `seller.api_key.revoked`) include the key's
granted scopes in their redacted metadata (rotation also records the
previous key's scopes), so scope grants can be reviewed without exposing
key material.
