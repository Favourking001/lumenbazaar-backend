import { z } from "zod";

/**
 * Prefix used by every seller API key so keys can be recognized (and safely
 * excluded from logs) without ever storing the plaintext value.
 */
export const SELLER_API_KEY_PREFIX = "lbk";

/**
 * Number of seconds a rotated-out key remains valid after rotation.
 * Gives integrations a bounded window to deploy the replacement key.
 */
export const SELLER_API_KEY_ROTATION_OVERLAP_SECONDS = 3600;

/**
 * Maximum lifetime (days) a newly issued key may request.
 */
export const SELLER_API_KEY_MAX_TTL_DAYS = 365;

/**
 * Scopes a seller API key may carry. Scopes are the only authorization
 * mechanism for key-authenticated calls; anything not listed here is denied.
 * The vocabulary is stable: existing values never change meaning, and new
 * capabilities are added as new scopes that existing keys do not receive
 * until they are explicitly reissued with them (least-privilege migration,
 * see docs/security/seller-api-key-scopes.md).
 *
 * - `resources:read`  — read the seller's catalog resources and versions.
 * - `resources:write` — catalog writes: create, update, delete, roll back,
 *   restore, and catalog resources for the owning seller.
 * - `seller:read`     — read the owning seller's profile and key metadata.
 * - `seller:write`    — seller administration: verify domain, issue, rotate,
 *   and revoke API keys (never beyond the caller's own granted scopes).
 * - `payments:read`   — read payment sessions, receipts, and receipt streams.
 * - `webhooks:manage` — webhook management: create, read, update, delete,
 *   rotate secrets, and inspect deliveries/events for webhook endpoints.
 */
export const SELLER_API_KEY_SCOPES = [
  "resources:read",
  "resources:write",
  "seller:read",
  "seller:write",
  "payments:read",
  "webhooks:manage"
] as const;

export type SellerApiKeyScope = (typeof SELLER_API_KEY_SCOPES)[number];

export const sellerApiKeyScopeSchema = z.enum(SELLER_API_KEY_SCOPES);

export function isSellerApiKeyScope(value: string): value is SellerApiKeyScope {
  return (SELLER_API_KEY_SCOPES as readonly string[]).includes(value);
}

/**
 * Read-only scopes granted to a legacy key whose stored scope list is empty
 * or contains no recognized scope (for example a key issued before scopes
 * were recorded). This is the least-privilege migration default: such a key
 * keeps read access to its own seller/catalog data and gains no write,
 * payment, or webhook capability until it is reissued with explicit scopes.
 */
export const SELLER_API_KEY_LEGACY_DEFAULT_SCOPES: readonly SellerApiKeyScope[] = [
  "resources:read",
  "seller:read"
];

/**
 * Normalize a stored scope list to the stable vocabulary. Unknown values are
 * dropped (fail closed for that capability rather than bricking the key),
 * duplicates are removed, and an empty result falls back to the read-only
 * legacy default above. Order follows {@link SELLER_API_KEY_SCOPES}.
 */
export function normalizeSellerApiKeyScopes(value: unknown): SellerApiKeyScope[] {
  const granted = new Set<SellerApiKeyScope>();
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === "string" && isSellerApiKeyScope(entry)) {
        granted.add(entry);
      }
    }
  }
  if (granted.size === 0) {
    return [...SELLER_API_KEY_LEGACY_DEFAULT_SCOPES];
  }
  return SELLER_API_KEY_SCOPES.filter((scope) => granted.has(scope));
}

/**
 * True when every requested scope is already granted. Used to reject
 * privilege-escalating scope combinations: a key may only issue or rotate
 * into scopes it (or the key being rotated) already holds.
 */
export function isSellerApiKeyScopeSubset(
  requested: readonly SellerApiKeyScope[],
  granted: readonly SellerApiKeyScope[]
): boolean {
  return requested.every((scope) => granted.includes(scope));
}

/**
 * Key lifecycle status. Revocation is terminal; rotated-out keys stay usable
 * only for the rotation overlap window and are then treated as revoked.
 */
export type SellerApiKeyStatus = "active" | "revoked";

/**
 * Persisted seller API key metadata. Never contains the plaintext key; the
 * secret itself is only present in the creation response.
 */
export type SellerApiKey = {
  id: string;
  sellerId: string;
  name: string;
  keyPrefix: string;
  scopes: SellerApiKeyScope[];
  status: SellerApiKeyStatus;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  rotatedOutAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * Authenticated identity attached to a request that presented a valid seller
 * API key. Used for rate-limit identity and scope enforcement.
 */
export type SellerApiKeyPrincipal = {
  keyId: string;
  sellerId: string;
  scopes: SellerApiKeyScope[];
  expiresAt: string | null;
  /** True when the owning seller is suspended. Reads and recovery stay allowed; writes and paid operations are blocked by the enforcement hook. */
  sellerSuspended?: boolean;
};
