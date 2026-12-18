-- Synthetic rehearsal script for payment & audit history partitioning (Issue #230).
-- Safe to run on a disposable PostgreSQL database: operates strictly inside an
-- isolated `partition_rehearsal` schema and uses 100% synthetic testnet data.
-- Does NOT modify `public` tables or roll out production partitions.

BEGIN;

DROP SCHEMA IF EXISTS partition_rehearsal CASCADE;
CREATE SCHEMA partition_rehearsal;
SET LOCAL search_path TO partition_rehearsal;

-- 1. Narrow global uniqueness registry for PaymentAttempt replay protection
CREATE TABLE payment_attempt_dedup_registry (
  "paymentHash" TEXT PRIMARY KEY,
  "idempotencyKey" TEXT NOT NULL UNIQUE,
  "attemptId" TEXT NOT NULL,
  "attemptCreatedAt" TIMESTAMPTZ NOT NULL
);

-- 2. Partitioned PaymentAttempt (monthly RANGE on createdAt)
CREATE TABLE payment_attempt (
  id TEXT NOT NULL,
  "correlationId" VARCHAR(64) NOT NULL,
  "paymentHash" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  network TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  "createdAt" TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, "createdAt")
) PARTITION BY RANGE ("createdAt");

CREATE TABLE payment_attempt_p2026_10 PARTITION OF payment_attempt
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
CREATE TABLE payment_attempt_p2026_11 PARTITION OF payment_attempt
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
CREATE TABLE payment_attempt_p2026_12 PARTITION OF payment_attempt
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');
CREATE TABLE payment_attempt_default PARTITION OF payment_attempt DEFAULT;

CREATE INDEX idx_pa_status_created ON payment_attempt (status, "createdAt");
CREATE INDEX idx_pa_correlation_created ON payment_attempt ("correlationId", "createdAt");

-- 3. Partitioned PaymentStateTransitionAudit
CREATE TABLE payment_state_transition_audit (
  id TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "correlationId" VARCHAR(64) NOT NULL,
  "priorStatus" TEXT NOT NULL,
  "nextStatus" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, "createdAt")
) PARTITION BY RANGE ("createdAt");

CREATE TABLE payment_state_transition_audit_p2026_10 PARTITION OF payment_state_transition_audit
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
CREATE TABLE payment_state_transition_audit_p2026_11 PARTITION OF payment_state_transition_audit
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
CREATE TABLE payment_state_transition_audit_p2026_12 PARTITION OF payment_state_transition_audit
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

-- 4. Partitioned Receipt + Lookup Registry
CREATE TABLE receipt_lookup_registry (
  "receiptId" TEXT PRIMARY KEY,
  "paymentAttemptId" TEXT NOT NULL UNIQUE,
  "evidenceHash" TEXT NOT NULL UNIQUE,
  "receiptCreatedAt" TIMESTAMPTZ NOT NULL
);

CREATE TABLE receipt (
  id TEXT NOT NULL,
  "correlationId" VARCHAR(64) NOT NULL,
  "paymentAttemptId" TEXT NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  network TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'finalized',
  "createdAt" TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, "createdAt")
) PARTITION BY RANGE ("createdAt");

CREATE TABLE receipt_p2026_10 PARTITION OF receipt
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
CREATE TABLE receipt_p2026_11 PARTITION OF receipt
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
CREATE TABLE receipt_p2026_12 PARTITION OF receipt
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

-- 5. Partitioned AuditLog + Boundary Checkpoints
CREATE TABLE partition_boundary_checkpoint (
  "tableName" TEXT NOT NULL,
  "partitionName" TEXT NOT NULL,
  "lastSequenceNumber" BIGINT NOT NULL,
  "lastChainHash" TEXT NOT NULL,
  "closedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("tableName", "partitionName")
);

CREATE TABLE audit_log (
  id TEXT NOT NULL,
  "sequenceNumber" BIGINT NOT NULL,
  "correlationId" VARCHAR(64),
  action TEXT NOT NULL,
  "chainHash" TEXT NOT NULL,
  "predecessorHash" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, "createdAt")
) PARTITION BY RANGE ("createdAt");

CREATE TABLE audit_log_p2026_10 PARTITION OF audit_log
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
CREATE TABLE audit_log_p2026_11 PARTITION OF audit_log
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
CREATE TABLE audit_log_p2026_12 PARTITION OF audit_log
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

-- 6. Seed synthetic stellar:testnet records across 3 monthly partitions
INSERT INTO payment_attempt (id, "correlationId", "paymentHash", "idempotencyKey", network, status, "createdAt")
VALUES
  ('pa_syn_1', 'corr_syn_1', 'hash_syn_1', 'idem_syn_1', 'stellar:testnet', 'confirmed', '2026-10-15 10:00:00+00'),
  ('pa_syn_2', 'corr_syn_2', 'hash_syn_2', 'idem_syn_2', 'stellar:testnet', 'confirmed', '2026-11-15 10:00:00+00'),
  ('pa_syn_3', 'corr_syn_3', 'hash_syn_3', 'idem_syn_3', 'stellar:testnet', 'received',  '2026-12-15 10:00:00+00');

INSERT INTO payment_attempt_dedup_registry ("paymentHash", "idempotencyKey", "attemptId", "attemptCreatedAt")
SELECT "paymentHash", "idempotencyKey", id, "createdAt" FROM payment_attempt;

INSERT INTO payment_state_transition_audit (id, "sessionId", "correlationId", "priorStatus", "nextStatus", "createdAt")
VALUES
  ('psta_syn_1', 'sess_syn_1', 'corr_syn_1', 'open', 'settled', '2026-10-15 10:00:05+00'),
  ('psta_syn_2', 'sess_syn_2', 'corr_syn_2', 'open', 'settled', '2026-11-15 10:00:05+00'),
  ('psta_syn_3', 'sess_syn_3', 'corr_syn_3', 'open', 'settling', '2026-12-15 10:00:05+00');

INSERT INTO receipt (id, "correlationId", "paymentAttemptId", "evidenceHash", network, status, "createdAt")
VALUES
  ('rcpt_syn_1', 'corr_syn_1', 'pa_syn_1', 'ev_syn_1', 'stellar:testnet', 'finalized', '2026-10-15 10:00:10+00'),
  ('rcpt_syn_2', 'corr_syn_2', 'pa_syn_2', 'ev_syn_2', 'stellar:testnet', 'finalized', '2026-11-15 10:00:10+00');

INSERT INTO receipt_lookup_registry ("receiptId", "paymentAttemptId", "evidenceHash", "receiptCreatedAt")
SELECT id, "paymentAttemptId", "evidenceHash", "createdAt" FROM receipt;

INSERT INTO audit_log (id, "sequenceNumber", "correlationId", action, "chainHash", "predecessorHash", "createdAt")
VALUES
  ('aud_syn_1', 1, 'corr_syn_1', 'payment.confirmed', 'chain_1', 'GENESIS', '2026-10-15 10:00:11+00'),
  ('aud_syn_2', 2, 'corr_syn_2', 'payment.confirmed', 'chain_2', 'chain_1', '2026-11-15 10:00:11+00'),
  ('aud_syn_3', 3, 'corr_syn_3', 'payment.received',  'chain_3', 'chain_2', '2026-12-15 10:00:11+00');

-- 7. Verify partition pruning on a single-month bounded query
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, status
FROM payment_attempt
WHERE status = 'received'
  AND "createdAt" >= '2026-12-01 00:00:00+00'
  AND "createdAt" < '2027-01-01 00:00:00+00';

-- 8. Record boundary checkpoint and rehearse detaching the oldest cold partition
INSERT INTO partition_boundary_checkpoint ("tableName", "partitionName", "lastSequenceNumber", "lastChainHash")
SELECT 'audit_log', 'audit_log_p2026_10', "sequenceNumber", "chainHash"
FROM audit_log_p2026_10
ORDER BY "sequenceNumber" DESC
LIMIT 1;

ALTER TABLE audit_log DETACH PARTITION audit_log_p2026_10;

-- Verify remaining partitions remain readable and intact
SELECT count(*) AS active_audit_rows FROM audit_log;
SELECT count(*) AS archived_october_rows FROM audit_log_p2026_10;

-- 9. Tear down rehearsal schema cleanly (leaves database unchanged)
DROP SCHEMA partition_rehearsal CASCADE;

COMMIT;
