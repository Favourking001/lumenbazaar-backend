import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";

import {
  type NetworkConfig,
  type NetworkId,
  localIssuerPublicKey,
  stellarPassphrases,
  type SupportedAsset
} from "./networks.js";

export const runtimeEnvironments = ["local", "testnet", "staging", "mainnet"] as const;

export type RuntimeEnvironment = (typeof runtimeEnvironments)[number];

const booleanEnv = z.preprocess((value) => {
  if (value === undefined) {
    return false;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (value === "true" || value === "1") {
    return true;
  }

  if (value === "false" || value === "0") {
    return false;
  }

  return value;
}, z.boolean());

const optionalNonEmptyStringEnv = z
  .preprocess((value) => {
    if (value === "") {
      return undefined;
    }

    return value;
  }, z.string().min(1).optional())
  .optional();

/**
 * Official Stellar testnet USDC configuration.
 * Issuer: Circle's official testnet USDC issuer (https://developers.circle.com/stablecoins/quickstarts/transfer-usdc-stellar)
 * For Soroban contract ID, use `stellar contract id asset USDC:<issuer>` on testnet.
 */
const STELLAR_TESTNET_USDC_ISSUER_OFFICIAL =
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/**
 * Configuration key for selecting testnet exact payment asset.
 * Set to "lbt" to use the custom test-only asset (via LBT_ env vars).
 * Default is "usdc" (official Stellar testnet USDC via STELLAR_TESTNET_USDC_* env vars).
 * Pubnet rejects "lbt" at startup.
 */
const testnetAssetConfigKey = (env: { TESTNET_ASSET?: string }) => {
  const assetKey = env.TESTNET_ASSET?.toLowerCase().trim() || "usdc";
  if (assetKey !== "usdc" && assetKey !== "lbt") {
    throw new Error(
      `TESTNET_ASSET must be "usdc" or "lbt" (default: "usdc"). Got: "${env.TESTNET_ASSET}"`
    );
  }
  return assetKey as "usdc" | "lbt";
};

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default(process.env.NODE_ENV === "test" ? "test" : "development"),
  LUMEN_ENV: z.enum(runtimeEnvironments).default("local"),
  TESTNET_ASSET: z.string().optional().default("usdc"),
  API_HOST: z.string().min(1).default("0.0.0.0"),
  API_PORT: z.coerce.number().int().positive().max(65535).default(3000),
  API_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  MCP_PUBLIC_URL: z.string().url().default("http://localhost:3001/mcp"),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default("http://localhost:3000,https://lumenbazaar-frontend.vercel.app"),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://postgres:postgres@localhost:5432/lumenbazaar"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  ENABLE_UPTO_SCHEME: booleanEnv.default(false),
  DEFAULT_ASSET_CODE: z.string().min(1).max(12).default("USDC"),
  STELLAR_TESTNET_RPC_URL: z.string().url().default("https://soroban-testnet.stellar.org"),
  STELLAR_TESTNET_RPC_URLS: z.string().optional(),
  STELLAR_TESTNET_HORIZON_URL: z.string().url().default("https://horizon-testnet.stellar.org"),
  /**
   * Official testnet USDC issuer: Circle's public testnet issuer.
   * Default: GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
   * (https://developers.circle.com/stablecoins/quickstarts/transfer-usdc-stellar)
   * Only used if TESTNET_ASSET="usdc" (the default).
   */
  STELLAR_TESTNET_USDC_ISSUER: z.string().min(1).default(STELLAR_TESTNET_USDC_ISSUER_OFFICIAL),
  STELLAR_TESTNET_USDC_CONTRACT_ID: optionalNonEmptyStringEnv,
  /**
   * Custom Lumen Bazaar test-only asset issuer (LBT).
   * Only used if TESTNET_ASSET="lbt".
   * For local/testnet, defaults to localIssuerPublicKey (placeholder).
   */
  TESTNET_LBT_ISSUER: z.string().min(1).optional(),
  TESTNET_LBT_CONTRACT_ID: optionalNonEmptyStringEnv,
  STELLAR_TESTNET_UPTO_SESSION_CONTRACT_ID: optionalNonEmptyStringEnv,
  STELLAR_PUBNET_RPC_URL: z.string().url().default("https://mainnet.sorobanrpc.com"),
  STELLAR_PUBNET_RPC_URLS: z.string().optional(),
  STELLAR_PUBNET_HORIZON_URL: z.string().url().default("https://horizon.stellar.org"),
  /**
   * Pubnet USDC issuer. Must be explicitly configured for mainnet deployment.
   * This is the official USDC issuer on Stellar mainnet.
   */
  STELLAR_PUBNET_USDC_ISSUER: z.string().min(1).default(localIssuerPublicKey),
  STELLAR_PUBNET_USDC_CONTRACT_ID: optionalNonEmptyStringEnv,
  STELLAR_PUBNET_UPTO_SESSION_CONTRACT_ID: optionalNonEmptyStringEnv,
  /**
   * Base network (eip155:8453) USDC configuration.
   * USDC on Base is the native USD Coin contract on Base Sepolia/Mainnet.
   * Contract address: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (mainnet)
   * For testnet/development, use a test deployment or mock address.
   */
  BASE_USDC_CONTRACT_ADDRESS: optionalNonEmptyStringEnv,
  /**
   * Base network RPC URL for transaction broadcasting and verification.
   * Testnet: https://sepolia.base.org
   * Mainnet: https://mainnet.base.org
   */
  BASE_RPC_URL: z.string().url().optional(),
  FACILITATOR_ACCOUNT: z.string().min(1).default(localIssuerPublicKey),
  FACILITATOR_SIGNER_PROVIDER: z.enum(["disabled", "environment", "kms"]).default("disabled"),
  FACILITATOR_SIGNER_NETWORK: z
    .enum(["stellar:testnet", "stellar:pubnet"])
    .default("stellar:testnet"),
  FACILITATOR_SIGNING_KEY_VERSION: optionalNonEmptyStringEnv,
  FACILITATOR_KMS_PROVIDER: optionalNonEmptyStringEnv,
  FACILITATOR_KMS_KEY_ID: optionalNonEmptyStringEnv,
  FACILITATOR_KMS_REGION: optionalNonEmptyStringEnv,
  FACILITATOR_KMS_ENDPOINT: optionalNonEmptyStringEnv,
  FACILITATOR_KMS_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  EVENT_STREAM_SIGNING_SECRET: optionalNonEmptyStringEnv,
  /**
   * Shared credential for moderation reviewers (resource quarantine and
   * appeal decisions). When unset, reviewer actions fail closed: no
   * request can quarantine a resource or decide an appeal over HTTP.
   * Seller API keys never grant reviewer access.
   */
  MODERATION_REVIEWER_TOKEN: optionalNonEmptyStringEnv,
  STELLAR_MAX_TRANSACTION_FEE_STROOPS: z.coerce.number().int().positive().default(50_000),
  STELLAR_INCLUSION_FEE_STROOPS: z.coerce.number().int().positive().default(100),
  /**
   * Repo-enforced settlement fee ceiling in stroops, checked immediately
   * before signing (see docs/payments/settlement-fee-ceilings.md).
   * Defaults to STELLAR_MAX_TRANSACTION_FEE_STROOPS when unset and must
   * never exceed it: the maximum is the outer bound the settlement adapter
   * enforces, so a ceiling above it could never take effect.
   */
  STELLAR_FEE_CEILING_STROOPS: z.coerce.number().int().positive().optional(),
  /**
   * Deployment-level gate for per-settlement fee ceiling overrides.
   * Default deny: overrides are honoured only when this is explicitly true
   * and the settlement call supplies an override with an operator identity
   * and a reason.
   */
  STELLAR_FEE_CEILING_OVERRIDE_ENABLED: booleanEnv.default(false),
  /**
   * Horizon history traversal budgets (see
   * docs/payments/horizon-pagination-exhaustion-guard.md). Each bounds one
   * traversal; exceeding a bound stops it cleanly with a resumable cursor.
   */
  HORIZON_TRAVERSAL_MAX_PAGES: z.coerce.number().int().positive().default(100),
  HORIZON_TRAVERSAL_MAX_RECORDS: z.coerce.number().int().positive().default(1000),
  HORIZON_TRAVERSAL_MAX_DURATION_MS: z.coerce.number().int().positive().default(30_000),
  /**
   * MCP tool execution concurrency bounds, separate from the HTTP
   * request-rate limit in apps/mcp-server/src/http.ts. A single MCP
   * client must not be able to consume all tool execution capacity
   * with parallel calls.
   */
  MCP_TOOL_CONCURRENCY_PER_CLIENT: z.coerce.number().int().positive().default(5),
  MCP_TOOL_CONCURRENCY_GLOBAL: z.coerce.number().int().positive().default(50),
  /**
   * Maximum age (in milliseconds) of search index results before they are
   * considered stale and results are marked as degraded. Applies to all
   * search endpoints.
   */
  SEARCH_INDEX_MAX_AGE_MS: z.coerce.number().int().positive().default(300_000), // 5 minutes
  /**
   * Days seller API key usage audit records are retained before cleanup
   * deletes them. Records carry only the key identifier, route template,
   * outcome class, timestamp, and a keyed source fingerprint.
   */
  SELLER_API_KEY_USAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /**
   * Compiled resource-schema cache bounds (see
   * docs/catalog/compiled-schema-cache.md). Attacker-controlled schemas
   * must not exhaust process memory: entries, accounted bytes, and entry
   * lifetime are all capped, with hard ceilings enforced here.
   */
  SCHEMA_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().max(10_000).default(256),
  SCHEMA_CACHE_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024)
    .default(4 * 1024 * 1024),
  SCHEMA_CACHE_TTL_MS: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000)
    .default(5 * 60 * 1000),
  /**
   * MCP OAuth: canonical resource URL identifying this MCP server.
   * Must be https:// in production. Used as the audience claim for OAuth tokens.
   * Example: https://mcp.example.com/payments
   * When unset, OAuth validation is disabled.
   */
  MCP_OAUTH_RESOURCE_URL: optionalNonEmptyStringEnv,
  /**
   * MCP OAuth: issuer URL of the authorization server.
   * Must match the iss claim in OAuth tokens exactly.
   * Example: https://auth.example.com
   * Required when MCP_OAUTH_RESOURCE_URL is set.
   */
  MCP_OAUTH_ISSUER_URL: optionalNonEmptyStringEnv,
  /**
   * MCP OAuth: JWKS URI for retrieving signing keys.
   * Example: https://auth.example.com/.well-known/jwks.json
   * When unset, derived from issuer's OpenID Connect discovery.
   */
  MCP_OAUTH_JWKS_URI: optionalNonEmptyStringEnv,
  /**
   * MCP OAuth: comma-separated list of required scope names.
   * Example: read-resources,call-tools
   * Tokens must have all listed scopes to execute tools.
   */
  MCP_OAUTH_SCOPES: z.string().optional().default(""),
  /**
   * MCP OAuth: maximum allowed clock skew in seconds for token validation.
   * Default: 60 seconds. Accounts for small time differences between servers.
   */
  MCP_OAUTH_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  /**
   * MCP OAuth: optional comma-separated scope -> tool mapping for fine-grained authorization.
   * Format: scope1:tool1,tool2 scope2:tool3
   * When set, tokens enforce per-tool scopes; otherwise all tools require all scopes.
   */
  MCP_OAUTH_TOOL_SCOPES: z.string().optional().default("")
});

export type RawEnv = z.input<typeof envSchema>;
export type ParsedEnv = z.output<typeof envSchema>;

/**
 * Sensitivity of a configuration key for documentation purposes.
 *
 * - `secret`: the value is a credential (or can carry one, as with a
 *   connection string). Generated documentation must never print the value
 *   or the schema default for such a key; it is rendered as `<redacted>`.
 * - `non-secret`: the value is a public identifier, URL, or plain setting
 *   and the schema default is safe to show in generated documentation.
 */
export type ConfigKeySensitivity = "secret" | "non-secret";

export type ConfigKeySection =
  | "runtime"
  | "api"
  | "data"
  | "features"
  | "stellar-testnet"
  | "stellar-pubnet"
  | "facilitator"
  | "settlement"
  | "events";

export type ConfigKeyMetadata = {
  /** Which app, package, or service consumes the key. */
  owner: string;
  sensitivity: ConfigKeySensitivity;
  /** Section the key is grouped under in the generated reference. */
  section: ConfigKeySection;
  /** One-line description of what the key controls. */
  description: string;
  /**
   * Display override for the default value, used only when the schema
   * default depends on the process environment at import time (NODE_ENV).
   * When set, the generator renders this instead of the introspected default
   * so the generated reference stays deterministic.
   */
  defaultDisplay?: string;
  /** Extra default/requirement semantics (conditional requirements, etc.). */
  notes?: string;
};

/**
 * Authoritative per-key metadata for every key in {@link envSchema}.
 *
 * Type and required/optional/default semantics are NOT duplicated here:
 * the reference generator introspects `envSchema` directly, so a schema
 * change is reflected in the generated docs (and `pnpm
 * config:reference:check` fails until the reference is regenerated).
 * This table supplies only what the schema cannot express: ownership,
 * sensitivity, and a human description. It is keyed by `keyof RawEnv`,
 * so adding a schema key without a metadata entry (or leaving a stale
 * entry behind) is a compile error.
 */
export const configKeyMetadata: Record<keyof RawEnv, ConfigKeyMetadata> = {
  NODE_ENV: {
    owner: "api, mcp-server, worker",
    sensitivity: "non-secret",
    section: "runtime",
    description: "Node runtime mode: development, test, or production.",
    defaultDisplay: "`development` (`test` when `NODE_ENV=test`)",
    notes: "Hosted-environment placeholder checks only run when production."
  },
  LUMEN_ENV: {
    owner: "api, mcp-server, worker",
    sensitivity: "non-secret",
    section: "runtime",
    description:
      "Deployment environment: local, testnet, staging, or mainnet. Selects the active Stellar network.",
    notes: "mainnet selects stellar:pubnet; every other value selects stellar:testnet."
  },
  TESTNET_ASSET: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "runtime",
    description:
      "Exact-payment asset on testnet: usdc (official Stellar testnet USDC) or lbt (custom test-only asset).",
    notes: "lbt is rejected on mainnet; only USDC is supported for production."
  },
  API_HOST: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description: "Host interface the API server binds to."
  },
  API_PORT: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description: "Port the API server listens on."
  },
  API_PUBLIC_URL: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description: "Public base URL of the API, used in readiness checks and advertised endpoints.",
    notes: "Must not be a localhost or placeholder value in hosted environments."
  },
  MCP_PUBLIC_URL: {
    owner: "api, mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Public URL of the MCP Streamable HTTP endpoint.",
    notes: "Must not be a localhost or placeholder value in hosted environments."
  },
  MCP_TOOL_CONCURRENCY_PER_CLIENT: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description:
      "Maximum number of MCP tool calls executing concurrently for one client, keyed on the authenticated client identity where available.",
    notes: "Separate from the HTTP request-rate limit. Must not exceed MCP_TOOL_CONCURRENCY_GLOBAL."
  },
  MCP_TOOL_CONCURRENCY_GLOBAL: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Maximum number of MCP tool calls executing concurrently across all clients.",
    notes: "Separate from the HTTP request-rate limit."
  },
  CORS_ALLOWED_ORIGINS: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description:
      "Comma-separated list of origins allowed by API CORS. At least one origin is required."
  },
  DATABASE_URL: {
    owner: "api, worker",
    sensitivity: "secret",
    section: "data",
    description: "Postgres connection string used by the Prisma client.",
    notes:
      "Connection string; supply via the hosting provider's secret manager in hosted environments. The schema default is a local-development value only."
  },
  REDIS_URL: {
    owner: "api, worker",
    sensitivity: "secret",
    section: "data",
    description: "Redis connection string used by queues and rate limiting.",
    notes:
      "Connection string; supply via the hosting provider's secret manager in hosted environments. The schema default is a local-development value only."
  },
  ENABLE_UPTO_SCHEME: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "features",
    description: "Enables the UPTO payment scheme when true.",
    notes: "Requires the active asset and upto session contract IDs in hosted environments."
  },
  DEFAULT_ASSET_CODE: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "features",
    description:
      "Default asset code accepted for exact payments. Validated and upper-cased at startup.",
    notes: "Validated by loadConfig; not currently surfaced in AppConfig."
  },
  STELLAR_TESTNET_RPC_URL: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Primary Soroban RPC URL for Stellar testnet."
  },
  STELLAR_TESTNET_RPC_URLS: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description:
      "Optional comma-separated list of Soroban RPC URLs for Stellar testnet (failover).",
    notes: "Falls back to STELLAR_TESTNET_RPC_URL when unset."
  },
  STELLAR_TESTNET_HORIZON_URL: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Horizon API URL for Stellar testnet."
  },
  STELLAR_TESTNET_USDC_ISSUER: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Issuer of official Stellar testnet USDC (Circle). Public identifier.",
    notes: "Only used when TESTNET_ASSET=usdc (the default)."
  },
  STELLAR_TESTNET_USDC_CONTRACT_ID: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Soroban contract ID of the testnet USDC asset contract, when deployed."
  },
  TESTNET_LBT_ISSUER: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Issuer of the custom Lumen Bazaar test-only (LBT) asset.",
    notes:
      "Only used when TESTNET_ASSET=lbt. Defaults at runtime to the local placeholder issuer when unset."
  },
  TESTNET_LBT_CONTRACT_ID: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Soroban contract ID of the LBT test-only asset contract, when deployed.",
    notes: "Only used when TESTNET_ASSET=lbt."
  },
  STELLAR_TESTNET_UPTO_SESSION_CONTRACT_ID: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-testnet",
    description: "Soroban contract ID of the upto session contract on testnet, when deployed.",
    notes: "Required when ENABLE_UPTO_SCHEME is true in hosted environments."
  },
  STELLAR_PUBNET_RPC_URL: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Primary Soroban RPC URL for Stellar pubnet (mainnet)."
  },
  STELLAR_PUBNET_RPC_URLS: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Optional comma-separated list of Soroban RPC URLs for Stellar pubnet (failover).",
    notes: "Falls back to STELLAR_PUBNET_RPC_URL when unset."
  },
  STELLAR_PUBNET_HORIZON_URL: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Horizon API URL for Stellar pubnet (mainnet)."
  },
  STELLAR_PUBNET_USDC_ISSUER: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Issuer of USDC on Stellar pubnet. Public identifier.",
    notes:
      "The schema default is the local placeholder issuer and must be replaced before mainnet startup; loadConfig fails on mainnet while the placeholder is configured."
  },
  STELLAR_PUBNET_USDC_CONTRACT_ID: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Soroban contract ID of the pubnet USDC asset contract, when deployed."
  },
  STELLAR_PUBNET_UPTO_SESSION_CONTRACT_ID: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "stellar-pubnet",
    description: "Soroban contract ID of the upto session contract on pubnet, when deployed.",
    notes: "Required when ENABLE_UPTO_SCHEME is true in hosted environments."
  },
  FACILITATOR_ACCOUNT: {
    owner: "api, worker, stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description: "Stellar account that facilitates exact payments. Public identifier.",
    notes:
      "The schema default is the local placeholder account and must be replaced in hosted environments."
  },
  FACILITATOR_SIGNER_PROVIDER: {
    owner: "api, worker, stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description:
      "How the facilitator signs: disabled, environment (key from the environment), or kms (cloud KMS).",
    notes:
      "disabled means no signing; the signer network must match the active Stellar network when signing is enabled."
  },
  FACILITATOR_SIGNER_NETWORK: {
    owner: "api, worker, stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description:
      "Stellar network the facilitator signer operates on: stellar:testnet or stellar:pubnet.",
    notes: "Must match the active Stellar network when signing is enabled."
  },
  FACILITATOR_SIGNING_KEY_VERSION: {
    owner: "api, worker, stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description:
      "Version label of the facilitator signing key (secret-manager version, not the key itself).",
    notes:
      "Required for hosted environment signers; the key material itself is supplied separately as FACILITATOR_SIGNING_KEY."
  },
  FACILITATOR_KMS_PROVIDER: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description: "Cloud KMS provider name used when the signer provider is kms.",
    notes: "Required when FACILITATOR_SIGNER_PROVIDER=kms."
  },
  FACILITATOR_KMS_KEY_ID: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description:
      "Cloud KMS key resource identifier used when the signer provider is kms. An identifier, not key material.",
    notes: "Required when FACILITATOR_SIGNER_PROVIDER=kms."
  },
  FACILITATOR_KMS_REGION: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description: "Cloud KMS region used when the signer provider is kms."
  },
  FACILITATOR_KMS_ENDPOINT: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description: "Optional custom endpoint for the cloud KMS provider."
  },
  FACILITATOR_KMS_TIMEOUT_MS: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "facilitator",
    description: "Timeout in milliseconds for cloud KMS operations."
  },
  EVENT_STREAM_SIGNING_SECRET: {
    owner: "api",
    sensitivity: "secret",
    section: "events",
    description:
      "Secret used to sign event-stream payloads. When unset, signed event streams are unavailable.",
    notes: "Supply via the hosting provider's secret manager; never commit a value."
  },
  MODERATION_REVIEWER_TOKEN: {
    owner: "api",
    sensitivity: "secret",
    section: "api",
    description:
      "Credential for moderation reviewers to quarantine resources and decide appeals. When unset, reviewer actions fail closed.",
    notes: "Supply via the hosting provider's secret manager; never commit a value."
  },
  STELLAR_MAX_TRANSACTION_FEE_STROOPS: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Maximum Stellar transaction fee in stroops for settlement transactions."
  },
  STELLAR_INCLUSION_FEE_STROOPS: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Inclusion fee bid in stroops for settlement transactions.",
    notes: "Must not exceed STELLAR_MAX_TRANSACTION_FEE_STROOPS."
  },
  STELLAR_FEE_CEILING_STROOPS: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Repo-enforced settlement fee ceiling in stroops, checked before signing.",
    notes: "Defaults to STELLAR_MAX_TRANSACTION_FEE_STROOPS when unset; must never exceed it."
  },
  STELLAR_FEE_CEILING_OVERRIDE_ENABLED: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Deployment-level gate for per-settlement fee ceiling overrides.",
    notes: "Default deny: overrides are honoured only when explicitly true."
  },
  HORIZON_TRAVERSAL_MAX_PAGES: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Maximum Horizon history pages fetched in one traversal before it stops."
  },
  HORIZON_TRAVERSAL_MAX_RECORDS: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Maximum unique Horizon history records returned in one traversal before it stops."
  },
  HORIZON_TRAVERSAL_MAX_DURATION_MS: {
    owner: "stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "Maximum wall-clock duration in milliseconds of one Horizon history traversal."
  },
  SEARCH_INDEX_MAX_AGE_MS: {
    owner: "api, worker",
    sensitivity: "non-secret",
    section: "features",
    description: "Maximum age in milliseconds of search index results before they are marked as stale."
  },
  SELLER_API_KEY_USAGE_RETENTION_DAYS: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description:
      "Days seller API key usage audit records are retained before cleanup deletes them.",
    notes: "Usage records never contain key material, raw IP addresses, tokens, or request bodies."
  },
  SCHEMA_CACHE_MAX_ENTRIES: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description: "Maximum compiled resource schemas retained in the in-process schema cache.",
    notes: "Hard ceiling of 10000 entries; least-recently-used entries are evicted first."
  },
  SCHEMA_CACHE_MAX_BYTES: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description:
      "Maximum accounted bytes retained by the compiled resource-schema cache (canonical form plus parsed copy plus overhead per entry).",
    notes:
      "Hard ceiling of 64 MiB. Schemas whose accounted cost exceeds the bound are validated but not cached."
  },
  SCHEMA_CACHE_TTL_MS: {
    owner: "api",
    sensitivity: "non-secret",
    section: "api",
    description: "Lifetime in milliseconds of a compiled resource-schema cache entry.",
    notes: "Hits do not extend the lifetime; expired entries are recompiled on next use."
  },
  BASE_USDC_CONTRACT_ADDRESS: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "EVM contract address for USDC on Base (eip155:8453).",
    defaultDisplay:
      "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (official Base mainnet USDC)",
    notes: "Required for Base/USDC resource discovery and payment verification."
  },
  BASE_RPC_URL: {
    owner: "api, stellar-payments",
    sensitivity: "non-secret",
    section: "settlement",
    description: "JSON-RPC endpoint URL for Base (eip155:8453).",
    defaultDisplay: "https://mainnet.base.org",
    notes: "Used for transaction verification and settlement confirmation."
  },
  MCP_OAUTH_RESOURCE_URL: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Canonical resource URL for this MCP server (RFC 9728 protected resource).",
    notes: "Must be https:// in production. When unset, OAuth validation is disabled."
  },
  MCP_OAUTH_ISSUER_URL: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Authorization server issuer URL for OAuth token validation.",
    notes: "Must match the iss claim exactly. Required when MCP_OAUTH_RESOURCE_URL is set."
  },
  MCP_OAUTH_JWKS_URI: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "JWKS URI for retrieving OAuth signing keys.",
    notes: "When unset, derived from issuer's OpenID Connect discovery endpoint."
  },
  MCP_OAUTH_SCOPES: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Comma-separated list of required OAuth scope names.",
    notes: "Tokens must contain all listed scopes to execute tools."
  },
  MCP_OAUTH_CLOCK_SKEW_SECONDS: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Maximum allowed clock skew in seconds for token validation.",
    notes: "Defaults to 60 seconds to account for small time differences between servers."
  },
  MCP_OAUTH_TOOL_SCOPES: {
    owner: "mcp-server",
    sensitivity: "non-secret",
    section: "api",
    description: "Optional scope-to-tool mapping for fine-grained authorization.",
    notes: "Format: scope1:tool1,tool2 scope2:tool3. When unset, all tools require all scopes."
  }
};

export type AppConfig = {
  nodeEnv: ParsedEnv["NODE_ENV"];
  lumenEnv: RuntimeEnvironment;
  api: {
    host: string;
    port: number;
    publicUrl: string;
    corsAllowedOrigins: string[];
  };
  mcp: {
    publicUrl: string;
    toolConcurrency: {
      perClient: number;
      global: number;
    };
    oauth?: {
      resourceUrl: string;
      issuerUrl: string;
      jwksUri?: string;
      requiredScopes: string[];
      clockSkewSeconds: number;
      toolScopes: Map<string, Set<string>>;
    };
  };
  databaseUrl: string;
  redisUrl: string;
  facilitatorAccount: string;
  signer: {
    provider: ParsedEnv["FACILITATOR_SIGNER_PROVIDER"];
    network: NetworkId;
    keyVersion?: string;
    kms?: {
      provider: string;
      keyId: string;
      region?: string;
      endpoint?: string;
      timeoutMs: number;
    };
  };
  settlement: {
    maxTransactionFeeStroops: number;
    inclusionFeeStroops: number;
    feeCeilingStroops: number;
    feeCeilingOverrideEnabled: boolean;
    horizonTraversal: {
      maxPages: number;
      maxRecords: number;
      maxDurationMs: number;
    };
  };
  eventStreams: {
    signingSecret: string | undefined;
  };
  moderation: {
    /** Reviewer credential; undefined disables reviewer HTTP actions (fail closed). */
    reviewerToken: string | undefined;
  };
  features: {
    uptoScheme: boolean;
    searchIndexMaxAgeMs: number;
  };
  networks: Record<NetworkId, NetworkConfig>;
};

export type LoadConfigOptions = {
  allowPlaceholders?: boolean;
};

export function loadConfig(
  input: RawEnv = process.env as RawEnv,
  options: LoadConfigOptions = {}
): AppConfig {
  const env = envSchema.parse(input);
  const defaultAssetCode = env.DEFAULT_ASSET_CODE.toUpperCase();

  // Determine which testnet asset configuration to use
  const testnetAssetKind = testnetAssetConfigKey(env);

  // Build testnet asset configuration based on TESTNET_ASSET selection
  let testnetAsset: SupportedAsset;
  if (testnetAssetKind === "usdc") {
    // Official Stellar testnet USDC
    testnetAsset = {
      code: "USDC",
      issuer: env.STELLAR_TESTNET_USDC_ISSUER,
      ...(env.STELLAR_TESTNET_USDC_CONTRACT_ID === undefined
        ? {}
        : { contractId: env.STELLAR_TESTNET_USDC_CONTRACT_ID }),
      decimals: 7,
      kind: "usdc",
      isTestOnly: false
    };
  } else {
    // Custom LBT test-only asset
    const lbtIssuer = env.TESTNET_LBT_ISSUER || localIssuerPublicKey;
    testnetAsset = {
      code: "LBT",
      issuer: lbtIssuer,
      ...(env.TESTNET_LBT_CONTRACT_ID === undefined
        ? {}
        : { contractId: env.TESTNET_LBT_CONTRACT_ID }),
      decimals: 7,
      kind: "lbt",
      isTestOnly: true
    };
  }

  const networks: Record<NetworkId, NetworkConfig> = {
    "stellar:testnet": {
      id: "stellar:testnet",
      displayName: "Stellar Testnet",
      passphrase: stellarPassphrases["stellar:testnet"],
      rpcUrl: env.STELLAR_TESTNET_RPC_URL,
      rpcUrls: parseUrlList(env.STELLAR_TESTNET_RPC_URLS) ?? [env.STELLAR_TESTNET_RPC_URL],
      horizonUrl: env.STELLAR_TESTNET_HORIZON_URL,
      assets: [testnetAsset],
      ...(env.STELLAR_TESTNET_UPTO_SESSION_CONTRACT_ID === undefined
        ? {}
        : { uptoSessionContractId: env.STELLAR_TESTNET_UPTO_SESSION_CONTRACT_ID })
    },
    "stellar:pubnet": {
      id: "stellar:pubnet",
      displayName: "Stellar Pubnet",
      passphrase: stellarPassphrases["stellar:pubnet"],
      rpcUrl: env.STELLAR_PUBNET_RPC_URL,
      rpcUrls: parseUrlList(env.STELLAR_PUBNET_RPC_URLS) ?? [env.STELLAR_PUBNET_RPC_URL],
      horizonUrl: env.STELLAR_PUBNET_HORIZON_URL,
      assets: [
        {
          code: "USDC",
          issuer: env.STELLAR_PUBNET_USDC_ISSUER,
          ...(env.STELLAR_PUBNET_USDC_CONTRACT_ID === undefined
            ? {}
            : { contractId: env.STELLAR_PUBNET_USDC_CONTRACT_ID }),
          decimals: 7,
          kind: "usdc",
          isTestOnly: false
        }
      ],
      ...(env.STELLAR_PUBNET_UPTO_SESSION_CONTRACT_ID === undefined
        ? {}
        : { uptoSessionContractId: env.STELLAR_PUBNET_UPTO_SESSION_CONTRACT_ID })
    },
    "eip155:8453": {
      id: "eip155:8453",
      displayName: "Base (eip155:8453)",
      passphrase: "", // EVM chains don't use Stellar passphrases
      rpcUrl: env.BASE_RPC_URL ?? "https://mainnet.base.org",
      rpcUrls: [env.BASE_RPC_URL ?? "https://mainnet.base.org"],
      horizonUrl: "", // EVM chains don't use Horizon
      assets: [
        {
          code: "USDC",
          issuer: env.BASE_USDC_CONTRACT_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          decimals: 6,
          kind: "usdc",
          isTestOnly: false
        }
      ]
    }
  };

  assertEnvironmentConfiguration(env, networks, testnetAssetKind, options);

  return {
    nodeEnv: env.NODE_ENV,
    lumenEnv: env.LUMEN_ENV,
    api: {
      host: env.API_HOST,
      port: env.API_PORT,
      publicUrl: env.API_PUBLIC_URL,
      corsAllowedOrigins: parseCorsAllowedOrigins(env.CORS_ALLOWED_ORIGINS)
    },

    mcp: {
      publicUrl: env.MCP_PUBLIC_URL,
      toolConcurrency: {
        perClient: env.MCP_TOOL_CONCURRENCY_PER_CLIENT,
        global: env.MCP_TOOL_CONCURRENCY_GLOBAL
      },
      ...(env.MCP_OAUTH_RESOURCE_URL === undefined
        ? {}
        : {
            oauth: {
              resourceUrl: env.MCP_OAUTH_RESOURCE_URL,
              issuerUrl: env.MCP_OAUTH_ISSUER_URL as string,
              ...(env.MCP_OAUTH_JWKS_URI === undefined ? {} : { jwksUri: env.MCP_OAUTH_JWKS_URI }),
              requiredScopes: env.MCP_OAUTH_SCOPES.split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              clockSkewSeconds: env.MCP_OAUTH_CLOCK_SKEW_SECONDS,
              toolScopes: parseToolScopes(env.MCP_OAUTH_TOOL_SCOPES)
            }
          })
    },
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    facilitatorAccount: env.FACILITATOR_ACCOUNT,
    signer: {
      provider: env.FACILITATOR_SIGNER_PROVIDER,
      network: env.FACILITATOR_SIGNER_NETWORK,
      ...(env.FACILITATOR_SIGNING_KEY_VERSION === undefined
        ? {}
        : { keyVersion: env.FACILITATOR_SIGNING_KEY_VERSION }),
      ...(env.FACILITATOR_SIGNER_PROVIDER === "kms"
        ? {
            kms: {
              provider: env.FACILITATOR_KMS_PROVIDER as string,
              keyId: env.FACILITATOR_KMS_KEY_ID as string,
              ...(env.FACILITATOR_KMS_REGION === undefined
                ? {}
                : { region: env.FACILITATOR_KMS_REGION }),
              ...(env.FACILITATOR_KMS_ENDPOINT === undefined
                ? {}
                : { endpoint: env.FACILITATOR_KMS_ENDPOINT }),
              timeoutMs: env.FACILITATOR_KMS_TIMEOUT_MS
            }
          }
        : {})
    },
    settlement: {
      maxTransactionFeeStroops: env.STELLAR_MAX_TRANSACTION_FEE_STROOPS,
      inclusionFeeStroops: env.STELLAR_INCLUSION_FEE_STROOPS,
      feeCeilingStroops: env.STELLAR_FEE_CEILING_STROOPS ?? env.STELLAR_MAX_TRANSACTION_FEE_STROOPS,
      feeCeilingOverrideEnabled: env.STELLAR_FEE_CEILING_OVERRIDE_ENABLED,
      horizonTraversal: {
        maxPages: env.HORIZON_TRAVERSAL_MAX_PAGES,
        maxRecords: env.HORIZON_TRAVERSAL_MAX_RECORDS,
        maxDurationMs: env.HORIZON_TRAVERSAL_MAX_DURATION_MS
      }
    },
    eventStreams: {
      signingSecret: env.EVENT_STREAM_SIGNING_SECRET
    },
    moderation: {
      reviewerToken: env.MODERATION_REVIEWER_TOKEN
    },
    features: {
      uptoScheme: env.ENABLE_UPTO_SCHEME,
      searchIndexMaxAgeMs: env.SEARCH_INDEX_MAX_AGE_MS
    },
    networks
  };
}

export function listConfiguredNetworks(config: AppConfig) {
  const configuredNetworkIds: readonly NetworkId[] =
    config.lumenEnv === "mainnet" ? ["stellar:pubnet"] : ["stellar:testnet"];

  return configuredNetworkIds.map((networkId) => config.networks[networkId]);
}

function assertEnvironmentConfiguration(
  env: ParsedEnv,
  networks: Record<NetworkId, NetworkConfig>,
  testnetAssetKind: "usdc" | "lbt",
  options: LoadConfigOptions
) {
  if (env.STELLAR_INCLUSION_FEE_STROOPS > env.STELLAR_MAX_TRANSACTION_FEE_STROOPS) {
    throw new Error(
      "STELLAR_INCLUSION_FEE_STROOPS must not exceed STELLAR_MAX_TRANSACTION_FEE_STROOPS."
    );
  }

  if (env.MCP_TOOL_CONCURRENCY_PER_CLIENT > env.MCP_TOOL_CONCURRENCY_GLOBAL) {
    throw new Error("MCP_TOOL_CONCURRENCY_PER_CLIENT must not exceed MCP_TOOL_CONCURRENCY_GLOBAL.");
  }

  const feeCeilingStroops =
    env.STELLAR_FEE_CEILING_STROOPS ?? env.STELLAR_MAX_TRANSACTION_FEE_STROOPS;
  if (env.STELLAR_INCLUSION_FEE_STROOPS > feeCeilingStroops) {
    throw new Error("STELLAR_FEE_CEILING_STROOPS must not be below STELLAR_INCLUSION_FEE_STROOPS.");
  }
  if (feeCeilingStroops > env.STELLAR_MAX_TRANSACTION_FEE_STROOPS) {
    throw new Error(
      "STELLAR_FEE_CEILING_STROOPS must not exceed STELLAR_MAX_TRANSACTION_FEE_STROOPS."
    );
  }

  const activeNetwork =
    env.LUMEN_ENV === "mainnet" ? networks["stellar:pubnet"] : networks["stellar:testnet"];
  const activeAsset = activeNetwork.assets[0];

  if (
    env.FACILITATOR_SIGNER_PROVIDER !== "disabled" &&
    env.FACILITATOR_SIGNER_NETWORK !== activeNetwork.id
  ) {
    throw new Error("FACILITATOR_SIGNER_NETWORK must match the active Stellar network.");
  }

  if (env.FACILITATOR_SIGNER_PROVIDER === "kms") {
    if (env.FACILITATOR_KMS_PROVIDER === undefined) {
      throw new Error("FACILITATOR_KMS_PROVIDER is required when FACILITATOR_SIGNER_PROVIDER=kms.");
    }

    if (env.FACILITATOR_KMS_KEY_ID === undefined) {
      throw new Error("FACILITATOR_KMS_KEY_ID is required when FACILITATOR_SIGNER_PROVIDER=kms.");
    }
  }

  // Enforce USDC default for testnet exact payments
  if (env.LUMEN_ENV === "testnet" && testnetAssetKind !== "usdc") {
    if (!options.allowPlaceholders) {
      // In production-like testnet, LBT must be explicitly enabled. Warn or consider an error.
      // For now, we allow it but document it clearly.
    }
  }

  // Reject LBT on pubnet entirely
  if (env.LUMEN_ENV === "mainnet" && activeAsset?.kind === "lbt") {
    throw new Error(
      "LBT (custom test-only asset) cannot be used on pubnet. Use USDC only for mainnet deployments."
    );
  }

  if (env.LUMEN_ENV === "mainnet" && activeAsset?.issuer === localIssuerPublicKey) {
    throw new Error("STELLAR_PUBNET_USDC_ISSUER must be configured before mainnet startup.");
  }

  if (env.NODE_ENV !== "production" || env.LUMEN_ENV === "local" || options.allowPlaceholders) {
    return;
  }

  if (
    env.FACILITATOR_SIGNER_PROVIDER === "environment" &&
    env.FACILITATOR_SIGNING_KEY_VERSION === undefined
  ) {
    throw new Error("FACILITATOR_SIGNING_KEY_VERSION is required for hosted environment signers.");
  }

  const requiredPublicValues: Array<[string, string]> = [
    ["API_PUBLIC_URL", env.API_PUBLIC_URL],
    ["MCP_PUBLIC_URL", env.MCP_PUBLIC_URL],
    ["DATABASE_URL", env.DATABASE_URL],
    ["REDIS_URL", env.REDIS_URL],
    ["FACILITATOR_ACCOUNT", env.FACILITATOR_ACCOUNT],
    ["active asset issuer", activeAsset?.issuer ?? ""]
  ];

  for (const [name, value] of requiredPublicValues) {
    if (isPlaceholderValue(value)) {
      throw new Error(`${name} must not use a local or placeholder value in ${env.LUMEN_ENV}.`);
    }
  }

  if (!StrKey.isValidEd25519PublicKey(env.FACILITATOR_ACCOUNT)) {
    throw new Error(`FACILITATOR_ACCOUNT must be a valid Stellar account in ${env.LUMEN_ENV}.`);
  }
  if (activeAsset === undefined || !StrKey.isValidEd25519PublicKey(activeAsset.issuer)) {
    throw new Error(`The active asset issuer must be a valid Stellar account in ${env.LUMEN_ENV}.`);
  }
  if (activeAsset.contractId !== undefined && !StrKey.isValidContract(activeAsset.contractId)) {
    throw new Error(`The active asset contract ID must be valid in ${env.LUMEN_ENV}.`);
  }

  if (env.ENABLE_UPTO_SCHEME) {
    if (
      activeAsset?.contractId === undefined ||
      activeNetwork.uptoSessionContractId === undefined
    ) {
      throw new Error(
        `ENABLE_UPTO_SCHEME requires asset and upto session contract IDs in ${env.LUMEN_ENV}.`
      );
    }
    if (!StrKey.isValidContract(activeNetwork.uptoSessionContractId)) {
      throw new Error(`The upto session contract ID must be valid in ${env.LUMEN_ENV}.`);
    }
  }
}

function isPlaceholderValue(value: string) {
  const normalized = value.toLowerCase();
  return (
    value === localIssuerPublicKey ||
    normalized.includes(".example") ||
    normalized.includes("example.com") ||
    normalized.includes("localhost") ||
    normalized.includes("127.0.0.1")
  );
}

function parseCorsAllowedOrigins(value: string) {
  const origins = value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error("CORS_ALLOWED_ORIGINS must include at least one origin.");
  }

  return origins.map((origin) => {
    let url: URL;

    try {
      url = new URL(origin);
    } catch {
      throw new Error(`CORS_ALLOWED_ORIGINS contains an invalid origin: ${origin}`);
    }

    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) {
      throw new Error(`CORS_ALLOWED_ORIGINS contains an invalid origin: ${origin}`);
    }

    return origin;
  });
}

function parseUrlList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const urls = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (urls.length === 0) return undefined;
  for (const url of urls) {
    try {
      new URL(url);
    } catch {
      throw new Error(`Invalid URL in comma-separated list: ${url}`);
    }
  }
  return urls;
}
