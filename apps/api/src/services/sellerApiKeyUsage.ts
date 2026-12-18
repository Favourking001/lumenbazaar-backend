import { createHmac, randomBytes, randomUUID } from "node:crypto";

import {
  decodeCursor,
  encodeCursor,
  LumenError,
  maxResultWindow,
  redactSensitiveText
} from "@lumenbazaar/shared";

/**
 * Seller API key usage audit.
 *
 * Every request authenticated with a seller API key produces one usage
 * record attributable to the key identifier (never the key secret). Records
 * deliberately exclude raw IP addresses, tokens, request bodies, and query
 * strings: the route is stored as its template (for example
 * `/v1/sellers/:sellerId/api-keys`), and the caller is represented only by a
 * keyed source fingerprint so repeat callers can be recognised without
 * persisting where they called from.
 */

export const SELLER_API_KEY_USAGE_OUTCOMES = [
  "success",
  "denied",
  "rate_limited",
  "client_error",
  "server_error"
] as const;

export type SellerApiKeyUsageOutcome = (typeof SELLER_API_KEY_USAGE_OUTCOMES)[number];

export const DEFAULT_SELLER_API_KEY_USAGE_RETENTION_DAYS = 90;
export const MAX_SELLER_API_KEY_USAGE_RETENTION_DAYS = 3650;
export const MAX_SELLER_API_KEY_USAGE_PAGE_SIZE = 100;
export const DEFAULT_SELLER_API_KEY_USAGE_PAGE_SIZE = 25;
/** Summary aggregation is bounded to at most one year of records. */
export const MAX_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS = 366;
export const DEFAULT_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS = 30;
/** Per-group caps keep summary responses bounded regardless of key count. */
export const MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS = 100;

const RETENTION_CLEANUP_BATCH_SIZE = 1000;
const RETENTION_CLEANUP_MAX_BATCHES = 100;
const KNOWN_METHODS = new Set(["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"]);

export type SellerApiKeyUsageRecord = {
  id: string;
  sellerId: string;
  /** Identifier of the API key that was used. Never the key secret or hash. */
  keyId: string;
  method: string;
  /** Route template (for example `/v1/resources/:id`), never a concrete URL. */
  routeTemplate: string;
  outcome: SellerApiKeyUsageOutcome;
  statusCode: number;
  /** Keyed one-way fingerprint of the caller; raw addresses are never stored. */
  sourceFingerprint: string;
  createdAt: string;
};

export type RecordSellerApiKeyUsageInput = {
  sellerId: string;
  keyId: string;
  method: string;
  routeTemplate?: string;
  statusCode: number;
  /** Raw source address, used only to derive the fingerprint in memory. */
  sourceAddress?: string;
  /** Raw user agent, used only to derive the fingerprint in memory. */
  userAgent?: string;
  occurredAt?: Date;
};

export type SellerApiKeyUsageListQuery = {
  sellerId: string;
  keyId?: string;
  outcome?: SellerApiKeyUsageOutcome;
  from?: Date;
  to?: Date;
  cursor?: { id: string; createdAt?: string };
  limit: number;
};

export type SellerApiKeyUsageSummaryQuery = {
  sellerId: string;
  keyId?: string;
  from: Date;
  to: Date;
};

export type SellerApiKeyUsageSummaryGroups = {
  total: number;
  byOutcome: Array<{ outcome: SellerApiKeyUsageOutcome; count: number }>;
  byKey: Array<{ keyId: string; count: number; lastSeenAt: string | null }>;
  byRoute: Array<{
    method: string;
    routeTemplate: string;
    count: number;
    lastSeenAt: string | null;
  }>;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
};

export type SellerApiKeyUsageStore = {
  create: (input: Omit<SellerApiKeyUsageRecord, "id">) => Promise<SellerApiKeyUsageRecord>;
  list: (query: SellerApiKeyUsageListQuery) => Promise<SellerApiKeyUsageRecord[]>;
  summarize: (query: SellerApiKeyUsageSummaryQuery) => Promise<SellerApiKeyUsageSummaryGroups>;
  /** Delete up to `limit` records created before `cutoff`; returns the count deleted. */
  deleteOlderThan: (cutoff: Date, limit: number) => Promise<number>;
};

export class InMemorySellerApiKeyUsageStore implements SellerApiKeyUsageStore {
  private readonly records: SellerApiKeyUsageRecord[] = [];

  async create(input: Omit<SellerApiKeyUsageRecord, "id">) {
    const record: SellerApiKeyUsageRecord = {
      id: `apikeyusage_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      ...input
    };
    this.records.push(record);
    return { ...record };
  }

  async list(query: SellerApiKeyUsageListQuery) {
    return this.records
      .filter((record) => matchesListQuery(record, query))
      .sort(compareUsageDesc)
      .slice(0, query.limit)
      .map((record) => ({ ...record }));
  }

  async summarize(query: SellerApiKeyUsageSummaryQuery) {
    const matching = this.records.filter(
      (record) =>
        record.sellerId === query.sellerId &&
        (query.keyId === undefined || record.keyId === query.keyId) &&
        record.createdAt >= query.from.toISOString() &&
        record.createdAt <= query.to.toISOString()
    );
    return summarizeRecords(matching);
  }

  async deleteOlderThan(cutoff: Date, limit: number) {
    const cutoffIso = cutoff.toISOString();
    const expired = this.records
      .filter((record) => record.createdAt < cutoffIso)
      .sort((left, right) => -compareUsageDesc(left, right))
      .slice(0, limit);
    const expiredIds = new Set(expired.map((record) => record.id));
    for (let index = this.records.length - 1; index >= 0; index -= 1) {
      if (expiredIds.has(this.records[index]!.id)) {
        this.records.splice(index, 1);
      }
    }
    return expired.length;
  }
}

export type SellerApiKeyUsageServiceOptions = {
  /** Days usage records are kept before retention cleanup removes them. */
  retentionDays?: number;
  /**
   * Secret keying the source fingerprint. When unset an ephemeral per-process
   * secret is generated, so fingerprints cannot be reversed to an address
   * but also do not survive a restart.
   */
  fingerprintSecret?: string;
  now?: () => Date;
};

export class SellerApiKeyUsageService {
  readonly retentionDays: number;
  private readonly fingerprintSecret: string;
  private readonly now: () => Date;

  constructor(
    private readonly store: SellerApiKeyUsageStore = new InMemorySellerApiKeyUsageStore(),
    options: SellerApiKeyUsageServiceOptions = {}
  ) {
    const retentionDays = options.retentionDays ?? DEFAULT_SELLER_API_KEY_USAGE_RETENTION_DAYS;
    if (
      !Number.isInteger(retentionDays) ||
      retentionDays < 1 ||
      retentionDays > MAX_SELLER_API_KEY_USAGE_RETENTION_DAYS
    ) {
      throw new LumenError(
        "VALIDATION_FAILED",
        `Seller API key usage retention must be between 1 and ${MAX_SELLER_API_KEY_USAGE_RETENTION_DAYS} days.`
      );
    }
    this.retentionDays = retentionDays;
    this.fingerprintSecret = options.fingerprintSecret ?? randomBytes(32).toString("hex");
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Record one authenticated key use. Only the key identifier, route
   * template, timestamp, outcome class, and source fingerprint are stored;
   * the raw source address and user agent are consumed here and discarded.
   */
  async recordUsage(input: RecordSellerApiKeyUsageInput) {
    return this.store.create({
      sellerId: input.sellerId,
      keyId: input.keyId,
      method: normalizeMethod(input.method),
      routeTemplate: sanitizeRouteTemplate(input.routeTemplate),
      outcome: classifyUsageOutcome(input.statusCode),
      statusCode: input.statusCode,
      sourceFingerprint: this.fingerprintSource(input.sourceAddress, input.userAgent),
      createdAt: (input.occurredAt ?? this.now()).toISOString()
    });
  }

  /**
   * Bounded, seller-scoped usage list, newest first. The seller boundary is
   * part of every store query, so records of another seller can never leak
   * through filters or cursors.
   */
  async listUsage(
    sellerId: string,
    query: {
      keyId?: string;
      outcome?: SellerApiKeyUsageOutcome;
      from?: Date;
      to?: Date;
      cursor?: string;
      limit?: number;
    } = {}
  ) {
    requireSellerId(sellerId);
    const limit = normalizePageSize(query.limit);
    assertOutcome(query.outcome);
    assertWindow(query.from, query.to);
    const cursor = decodeUsageCursor(query.cursor);

    const records = await this.store.list({
      sellerId,
      ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
      ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
      ...(cursor === undefined ? {} : { cursor: { id: cursor.id, createdAt: cursor.createdAt } }),
      limit: limit + 1
    });

    const page = records.slice(0, limit);
    const last = page.at(-1);
    return {
      usage: page,
      nextCursor:
        records.length > limit && last !== undefined
          ? encodeCursor({
              id: last.id,
              createdAt: last.createdAt,
              depth: (cursor?.depth ?? 0) + page.length
            })
          : null
    };
  }

  /**
   * Bounded, seller-scoped usage summary over a window of at most
   * {@link MAX_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS} days (default: the
   * last {@link DEFAULT_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS} days).
   */
  async summarizeUsage(sellerId: string, query: { keyId?: string; from?: Date; to?: Date } = {}) {
    requireSellerId(sellerId);
    const to = query.to ?? this.now();
    const from =
      query.from ??
      new Date(
        to.getTime() - DEFAULT_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS * 24 * 60 * 60 * 1000
      );
    assertWindow(from, to);
    if (to.getTime() - from.getTime() > MAX_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS * 86_400_000) {
      throw new LumenError(
        "VALIDATION_FAILED",
        `Usage summary window must not exceed ${MAX_SELLER_API_KEY_USAGE_SUMMARY_WINDOW_DAYS} days.`
      );
    }

    const groups = await this.store.summarize({
      sellerId,
      ...(query.keyId === undefined ? {} : { keyId: query.keyId }),
      from,
      to
    });

    const counts = new Map(groups.byOutcome.map((group) => [group.outcome, group.count]));
    return {
      sellerId,
      from: from.toISOString(),
      to: to.toISOString(),
      total: groups.total,
      byOutcome: SELLER_API_KEY_USAGE_OUTCOMES.map((outcome) => ({
        outcome,
        count: counts.get(outcome) ?? 0
      })),
      byKey: groups.byKey.slice(0, MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS),
      byRoute: groups.byRoute.slice(0, MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS),
      firstSeenAt: groups.firstSeenAt,
      lastSeenAt: groups.lastSeenAt
    };
  }

  /**
   * Retention cleanup: delete records older than the configured retention
   * window, in bounded batches. Safe to run repeatedly and concurrently with
   * reads; each batch only removes records already past the cutoff.
   */
  async cleanupExpired(now: Date = this.now()) {
    const cutoff = new Date(now.getTime() - this.retentionDays * 24 * 60 * 60 * 1000);
    let deleted = 0;
    for (let batch = 0; batch < RETENTION_CLEANUP_MAX_BATCHES; batch += 1) {
      const removed = await this.store.deleteOlderThan(cutoff, RETENTION_CLEANUP_BATCH_SIZE);
      deleted += removed;
      if (removed < RETENTION_CLEANUP_BATCH_SIZE) {
        break;
      }
    }
    return { deleted, cutoff: cutoff.toISOString(), retentionDays: this.retentionDays };
  }

  private fingerprintSource(sourceAddress: string | undefined, userAgent: string | undefined) {
    const material = `${sourceAddress?.trim() || "unknown"}\n${(userAgent ?? "").slice(0, 512)}`;
    return createHmac("sha256", this.fingerprintSecret)
      .update(material, "utf8")
      .digest("hex")
      .slice(0, 32);
  }
}

export function classifyUsageOutcome(statusCode: number): SellerApiKeyUsageOutcome {
  if (statusCode >= 200 && statusCode < 400) {
    return "success";
  }
  if (statusCode === 401 || statusCode === 403) {
    return "denied";
  }
  if (statusCode === 429) {
    return "rate_limited";
  }
  if (statusCode >= 400 && statusCode < 500) {
    return "client_error";
  }
  return "server_error";
}

/**
 * Keep only route templates. Anything that looks like a concrete URL (query
 * string, whitespace, embedded credentials, oversized) collapses to
 * "unmatched" so request data can never enter the audit record.
 */
export function sanitizeRouteTemplate(routeTemplate: string | undefined): string {
  if (
    routeTemplate === undefined ||
    routeTemplate.length === 0 ||
    routeTemplate.length > 200 ||
    !routeTemplate.startsWith("/") ||
    /[\s?#]/u.test(routeTemplate)
  ) {
    return "unmatched";
  }
  return redactSensitiveText(routeTemplate);
}

function normalizeMethod(method: string) {
  const normalized = method.trim().toUpperCase();
  return KNOWN_METHODS.has(normalized) ? normalized : "OTHER";
}

function requireSellerId(sellerId: string) {
  if (sellerId.trim().length === 0) {
    throw new LumenError("VALIDATION_FAILED", "Seller ID is required.");
  }
}

function normalizePageSize(limit: number | undefined) {
  if (limit === undefined) {
    return DEFAULT_SELLER_API_KEY_USAGE_PAGE_SIZE;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SELLER_API_KEY_USAGE_PAGE_SIZE) {
    throw new LumenError(
      "PAGE_SIZE_EXCEEDED",
      `Usage page size must be between 1 and ${MAX_SELLER_API_KEY_USAGE_PAGE_SIZE}.`
    );
  }
  return limit;
}

function assertOutcome(outcome: SellerApiKeyUsageOutcome | undefined) {
  if (outcome !== undefined && !SELLER_API_KEY_USAGE_OUTCOMES.includes(outcome)) {
    throw new LumenError("VALIDATION_FAILED", "Unknown usage outcome filter.");
  }
}

function assertWindow(from: Date | undefined, to: Date | undefined) {
  for (const value of [from, to]) {
    if (value !== undefined && Number.isNaN(value.getTime())) {
      throw new LumenError("VALIDATION_FAILED", "Usage window bounds must be valid timestamps.");
    }
  }
  if (from !== undefined && to !== undefined && from.getTime() > to.getTime()) {
    throw new LumenError("VALIDATION_FAILED", "Usage window start must not be after its end.");
  }
}

function decodeUsageCursor(cursor: string | undefined) {
  if (cursor === undefined) {
    return undefined;
  }
  let decoded;
  try {
    decoded = decodeCursor(cursor);
  } catch {
    throw new LumenError("VALIDATION_FAILED", "Invalid pagination cursor.");
  }
  if (decoded === undefined || decoded.createdAt === undefined) {
    throw new LumenError("VALIDATION_FAILED", "Invalid pagination cursor.");
  }
  if (decoded.depth !== undefined && decoded.depth >= maxResultWindow) {
    throw new LumenError(
      "RESULT_WINDOW_EXCEEDED",
      `Result window of ${maxResultWindow} results exceeded. Narrow the filters instead of paging further.`,
      { details: { depth: decoded.depth, maxResultWindow } }
    );
  }
  return decoded;
}

function matchesListQuery(record: SellerApiKeyUsageRecord, query: SellerApiKeyUsageListQuery) {
  if (record.sellerId !== query.sellerId) {
    return false;
  }
  if (query.keyId !== undefined && record.keyId !== query.keyId) {
    return false;
  }
  if (query.outcome !== undefined && record.outcome !== query.outcome) {
    return false;
  }
  if (query.from !== undefined && record.createdAt < query.from.toISOString()) {
    return false;
  }
  if (query.to !== undefined && record.createdAt > query.to.toISOString()) {
    return false;
  }
  if (query.cursor !== undefined && query.cursor.createdAt !== undefined) {
    const afterCursor =
      record.createdAt < query.cursor.createdAt ||
      (record.createdAt === query.cursor.createdAt && record.id < query.cursor.id);
    if (!afterCursor) {
      return false;
    }
  }
  return true;
}

function compareUsageDesc(left: SellerApiKeyUsageRecord, right: SellerApiKeyUsageRecord) {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function summarizeRecords(records: SellerApiKeyUsageRecord[]): SellerApiKeyUsageSummaryGroups {
  const outcomeCounts = new Map<SellerApiKeyUsageOutcome, number>();
  const keyGroups = new Map<string, { keyId: string; count: number; lastSeenAt: string }>();
  const routeGroups = new Map<
    string,
    { method: string; routeTemplate: string; count: number; lastSeenAt: string }
  >();
  let firstSeenAt: string | null = null;
  let lastSeenAt: string | null = null;

  for (const record of records) {
    outcomeCounts.set(record.outcome, (outcomeCounts.get(record.outcome) ?? 0) + 1);
    const keyGroup = keyGroups.get(record.keyId) ?? {
      keyId: record.keyId,
      count: 0,
      lastSeenAt: record.createdAt
    };
    keyGroup.count += 1;
    if (record.createdAt > keyGroup.lastSeenAt) keyGroup.lastSeenAt = record.createdAt;
    keyGroups.set(record.keyId, keyGroup);

    const routeKey = `${record.method}\n${record.routeTemplate}`;
    const routeGroup = routeGroups.get(routeKey) ?? {
      method: record.method,
      routeTemplate: record.routeTemplate,
      count: 0,
      lastSeenAt: record.createdAt
    };
    routeGroup.count += 1;
    if (record.createdAt > routeGroup.lastSeenAt) routeGroup.lastSeenAt = record.createdAt;
    routeGroups.set(routeKey, routeGroup);

    if (firstSeenAt === null || record.createdAt < firstSeenAt) firstSeenAt = record.createdAt;
    if (lastSeenAt === null || record.createdAt > lastSeenAt) lastSeenAt = record.createdAt;
  }

  const byCountDesc = <T extends { count: number }>(left: T, right: T) => right.count - left.count;
  return {
    total: records.length,
    byOutcome: [...outcomeCounts.entries()].map(([outcome, count]) => ({ outcome, count })),
    byKey: [...keyGroups.values()]
      .sort(byCountDesc)
      .slice(0, MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS),
    byRoute: [...routeGroups.values()]
      .sort(byCountDesc)
      .slice(0, MAX_SELLER_API_KEY_USAGE_SUMMARY_GROUPS),
    firstSeenAt,
    lastSeenAt
  };
}
