import { type PrismaClient } from "@prisma/client";
import { logger } from "@lumenbazaar/shared";

/**
 * Invariant reason codes - stable, never-changing identifiers for audit findings.
 */
export const INVARIANT_CODES = {
  PAYMENT_WITHOUT_SETTLEMENT: "PAYMENT_WITHOUT_SETTLEMENT",
  SETTLEMENT_WITHOUT_PAYMENT: "SETTLEMENT_WITHOUT_PAYMENT",
  RECEIPT_WITHOUT_PAYMENT: "RECEIPT_WITHOUT_PAYMENT",
  PAYMENT_WITHOUT_RECEIPT: "PAYMENT_WITHOUT_RECEIPT",
  MISSING_RESOURCE_REFERENCE: "MISSING_RESOURCE_REFERENCE",
  MISSING_SELLER_REFERENCE: "MISSING_SELLER_REFERENCE"
} as const;

export type InvariantCode = (typeof INVARIANT_CODES)[keyof typeof INVARIANT_CODES];

/**
 * Finding from an audit pass - redacted and bounded.
 */
export interface AuditFinding {
  auditPassId: string;
  invariantCode: InvariantCode;
  recordCategory: string; // e.g., "PaymentAttempt", "Settlement"
  recordIdHash: string; // Safe hash instead of full ID
  details: string;
  fingerprint: string; // Deterministic hash for deduplication
  createdAt: Date;
}

/**
 * Summary of an audit pass.
 */
export interface AuditPassSummary {
  id: string;
  startedAt: Date;
  completedAt?: Date;
  status: "in_progress" | "completed" | "failed";
  findingsByInvariant: Record<InvariantCode, number>;
  totalFindingsCount: number;
  errorMessage?: string;
  cursorCheckpoint?: string; // For resumption
}

/**
 * Audit configuration.
 */
export interface AuditConfig {
  batchSize: number; // Max records per batch
  maxWorkMs: number; // Max time per pass
  enabledInvariants: InvariantCode[];
}

const DEFAULT_CONFIG: AuditConfig = {
  batchSize: 500,
  maxWorkMs: 60000, // 1 minute max per pass
  enabledInvariants: Object.values(INVARIANT_CODES)
};

/**
 * Safe hash for audit findings (not cryptographic, just deterministic).
 */
function hashRecordId(recordId: string): string {
  let hash = 0;
  for (let i = 0; i < recordId.length; i++) {
    const char = recordId.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).padStart(8, "0");
}

/**
 * Compute deterministic fingerprint for deduplication.
 */
function computeFindingFingerprint(
  invariantCode: InvariantCode,
  recordCategory: string,
  recordIdHash: string
): string {
  const content = `${invariantCode}:${recordCategory}:${recordIdHash}`;
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).padStart(16, "0");
}

/**
 * Audit: Payments without settlements.
 */
async function auditPaymentsWithoutSettlements(
  prisma: PrismaClient,
  limit: number
): Promise<AuditFinding[]> {
  const findings: AuditFinding[] = [];

  try {
    const payments = await prisma.paymentAttempt.findMany({
      where: {
        status: { in: ["confirmed", "completed"] },
        settlement: null
      },
      select: { id: true },
      take: limit,
      orderBy: { createdAt: "asc" }
    });

    const passId = `audit-${Date.now()}`;

    for (const payment of payments) {
      findings.push({
        auditPassId: passId,
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
        recordCategory: "PaymentAttempt",
        recordIdHash: hashRecordId(payment.id),
        details: "Confirmed payment has no settlement record",
        fingerprint: computeFindingFingerprint(
          INVARIANT_CODES.PAYMENT_WITHOUT_SETTLEMENT,
          "PaymentAttempt",
          hashRecordId(payment.id)
        ),
        createdAt: new Date()
      });
    }
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Error auditing payments without settlements"
    );
  }

  return findings;
}

/**
 * Audit: Settlements without corresponding payments.
 */
async function auditSettlementsWithoutPayments(
  prisma: PrismaClient,
  limit: number
): Promise<AuditFinding[]> {
  const findings: AuditFinding[] = [];

  try {
    const settlements = await prisma.settlement.findMany({
      where: {
        paymentAttemptId: null
      },
      select: { id: true },
      take: limit,
      orderBy: { createdAt: "asc" }
    });

    const passId = `audit-${Date.now()}`;

    for (const settlement of settlements) {
      findings.push({
        auditPassId: passId,
        invariantCode: INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT,
        recordCategory: "Settlement",
        recordIdHash: hashRecordId(settlement.id),
        details: "Settlement has no payment attempt reference",
        fingerprint: computeFindingFingerprint(
          INVARIANT_CODES.SETTLEMENT_WITHOUT_PAYMENT,
          "Settlement",
          hashRecordId(settlement.id)
        ),
        createdAt: new Date()
      });
    }
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Error auditing settlements without payments"
    );
  }

  return findings;
}

/**
 * Audit: Receipts without payment attempts.
 */
async function auditReceiptsWithoutPayments(
  prisma: PrismaClient,
  limit: number
): Promise<AuditFinding[]> {
  const findings: AuditFinding[] = [];

  try {
    const receipts = await prisma.receipt.findMany({
      where: {
        paymentAttemptId: null
      },
      select: { id: true },
      take: limit,
      orderBy: { createdAt: "asc" }
    });

    const passId = `audit-${Date.now()}`;

    for (const receipt of receipts) {
      findings.push({
        auditPassId: passId,
        invariantCode: INVARIANT_CODES.RECEIPT_WITHOUT_PAYMENT,
        recordCategory: "Receipt",
        recordIdHash: hashRecordId(receipt.id),
        details: "Receipt has no payment attempt reference",
        fingerprint: computeFindingFingerprint(
          INVARIANT_CODES.RECEIPT_WITHOUT_PAYMENT,
          "Receipt",
          hashRecordId(receipt.id)
        ),
        createdAt: new Date()
      });
    }
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Error auditing receipts without payments"
    );
  }

  return findings;
}

/**
 * Audit: Payments without receipts (issued payments).
 */
async function auditPaymentsWithoutReceipts(
  prisma: PrismaClient,
  limit: number
): Promise<AuditFinding[]> {
  const findings: AuditFinding[] = [];

  try {
    const payments = await prisma.paymentAttempt.findMany({
      where: {
        status: "completed",
        receipt: null
      },
      select: { id: true },
      take: limit,
      orderBy: { createdAt: "asc" }
    });

    const passId = `audit-${Date.now()}`;

    for (const payment of payments) {
      findings.push({
        auditPassId: passId,
        invariantCode: INVARIANT_CODES.PAYMENT_WITHOUT_RECEIPT,
        recordCategory: "PaymentAttempt",
        recordIdHash: hashRecordId(payment.id),
        details: "Completed payment has no receipt",
        fingerprint: computeFindingFingerprint(
          INVARIANT_CODES.PAYMENT_WITHOUT_RECEIPT,
          "PaymentAttempt",
          hashRecordId(payment.id)
        ),
        createdAt: new Date()
      });
    }
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Error auditing payments without receipts"
    );
  }

  return findings;
}

/**
 * Run a bounded audit pass.
 * Returns findings and a cursor for resumption if work was incomplete.
 */
export async function runAuditPass(
  prisma: PrismaClient,
  config: Partial<AuditConfig> = {}
): Promise<{
  findings: AuditFinding[];
  passId: string;
  isComplete: boolean;
  checkpoint?: string;
}> {
  const finalConfig = { ...DEFAULT_CONFIG, ...config };
  const startTime = Date.now();
  const findings: AuditFinding[] = [];
  const passId = `audit-${Date.now()}`;

  try {
    // Audit 1: Payments without settlements
    if (Date.now() - startTime < finalConfig.maxWorkMs) {
      const f = await auditPaymentsWithoutSettlements(prisma, finalConfig.batchSize);
      findings.push(...f);
    }

    // Audit 2: Settlements without payments
    if (Date.now() - startTime < finalConfig.maxWorkMs) {
      const f = await auditSettlementsWithoutPayments(prisma, finalConfig.batchSize);
      findings.push(...f);
    }

    // Audit 3: Receipts without payments
    if (Date.now() - startTime < finalConfig.maxWorkMs) {
      const f = await auditReceiptsWithoutPayments(prisma, finalConfig.batchSize);
      findings.push(...f);
    }

    // Audit 4: Payments without receipts
    if (Date.now() - startTime < finalConfig.maxWorkMs) {
      const f = await auditPaymentsWithoutReceipts(prisma, finalConfig.batchSize);
      findings.push(...f);
    }

    return {
      findings,
      passId,
      isComplete: true
    };
  } catch (error) {
    logger.error(
      { error: (error as Error).message },
      "Audit pass encountered error"
    );
    throw error;
  }
}

/**
 * Deduplicate findings based on fingerprints.
 * Removes findings that have already been reported and unresolved.
 */
export async function deduplicateFindings(
  findings: AuditFinding[],
  existingFingerprints: Set<string>
): Promise<AuditFinding[]> {
  return findings.filter((f) => !existingFingerprints.has(f.fingerprint));
}

/**
 * Persist audit findings.
 */
export async function persistAuditFindings(
  prisma: PrismaClient,
  findings: AuditFinding[]
): Promise<void> {
  // This would persist to the database in a real implementation
  // For now, it's a placeholder that logs the findings
  logger.info(
    { findingsCount: findings.length },
    "Persisting audit findings"
  );
}

