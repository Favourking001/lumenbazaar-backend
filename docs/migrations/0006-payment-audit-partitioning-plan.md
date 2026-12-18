# Payment & Audit History Database Partitioning Plan

> **Rollout Gate:** This document is a **planning and rehearsal specification only**. No schema changes, Prisma migrations, or live table partitioning may be rolled out under this issue. Any production or testnet rollout requires a separate, explicitly approved implementation issue referencing this plan and completed synthetic rehearsal evidence.

## 1. Scope and Target Tables

This plan covers the four append-heavy payment and audit tables defined in `prisma/schema.prisma`:

| Prisma Model                  | PostgreSQL Table                | Primary Role                                            | Inbound FKs                                                                      | Global Unique Constraints                               |
| ----------------------------- | ------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `PaymentAttempt`              | `"PaymentAttempt"`              | Payment authorization & replay protection               | `Settlement.paymentAttemptId`, `Receipt.paymentAttemptId` (`ON DELETE RESTRICT`) | `id`, `paymentHash`, `idempotencyKey`                   |
| `PaymentStateTransitionAudit` | `"PaymentStateTransitionAudit"` | Immutable `PaymentSession` state-transition audit trail | None                                                                             | `id`, `(sessionId, priorStatus, nextStatus, timestamp)` |
| `Receipt`                     | `"Receipt"`                     | Customer-facing payment proof & evidence hash           | None                                                                             | `id`, `paymentAttemptId`, `evidenceHash`                |
| `AuditLog`                    | `"AuditLog"`                    | Hash-chained compliance & operator audit log            | None                                                                             | `id`, `sequenceNumber`, `recordHash`, `chainHash`       |

Per `docs/PAYMENT_DATA_RETENTION.md`, payment attempts, settlements, receipts, and audit logs are retained indefinitely for financial compliance and dispute resolution. Partitioning enables bounded index working sets, predictable `VACUUM`/`ANALYZE` maintenance, and zero-lock archival (`DETACH PARTITION CONCURRENTLY`) to cold storage without ever deleting compliance evidence.

---

## 2. Synthetic Volume, Growth, and Access Estimates

All figures below are **synthetic engineering estimates** (no production data). Row footprints include PostgreSQL heap tuple overhead (~24 bytes), payload columns, and B-tree index amplification (~1.6x–2.2x heap size).

| Table                         | Avg Row + Index Footprint        | Baseline (10k payments/day) | 10x Growth (100k/day)   | 50x Growth (500k/day)     | Hot Window                           |
| ----------------------------- | -------------------------------- | --------------------------- | ----------------------- | ------------------------- | ------------------------------------ |
| `PaymentAttempt`              | ~1.4 KB                          | ~0.42 GB/mo (5.0 GB/yr)     | ~4.2 GB/mo (50 GB/yr)   | ~21.0 GB/mo (252 GB/yr)   | Last 7 days (active + stale cleanup) |
| `PaymentStateTransitionAudit` | ~1.1 KB (~3 transitions/session) | ~0.99 GB/mo (11.9 GB/yr)    | ~9.9 GB/mo (119 GB/yr)  | ~49.5 GB/mo (594 GB/yr)   | Last 30 days                         |
| `Receipt`                     | ~1.5 KB                          | ~0.45 GB/mo (5.4 GB/yr)     | ~4.5 GB/mo (54 GB/yr)   | ~22.5 GB/mo (270 GB/yr)   | Last 30 days                         |
| `AuditLog`                    | ~1.8 KB (~4 events/payment)      | ~2.16 GB/mo (25.9 GB/yr)    | ~21.6 GB/mo (259 GB/yr) | ~108.0 GB/mo (1.30 TB/yr) | Last 90 days                         |

**Maintenance threshold:** Once any unpartitioned table exceeds ~30–50 GB (or ~50M rows), autovacuum freeze scans, B-tree index bloat, and `REINDEX CONCURRENTLY` windows degrade API latency. At 10x synthetic growth, `AuditLog` reaches this threshold within ~2 months and `PaymentStateTransitionAudit` within ~4 months.

---

## 3. Candidate Partition Keys and Granularity

### Recommended Key: `RANGE ("createdAt")` — Monthly Partitions (`YYYY_MM`)

- **Naming convention:** `<table_name>_pYYYY_MM` (e.g., `AuditLog_p2026_12`), with half-open bounds `FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')`.
- **Pre-creation window:** Always keep **3 future monthly partitions** pre-created (`N+1`, `N+2`, `N+3`) plus a monitored `DEFAULT` catch-all partition (alerting if any row ever lands in `DEFAULT`).
- **Why monthly `RANGE ("createdAt")` over alternatives:**
  - _Monthly vs. daily:_ 12 partitions/year keeps PostgreSQL planner overhead negligible even across 5+ years of online history (60 partitions vs. 1,825+ daily partitions), while keeping each monthly partition within ~4–25 GB at 10x volume.
  - _`createdAt` vs. `timestamp` (`PaymentStateTransitionAudit`):_ `createdAt` is server-assigned (`DEFAULT now()`), monotonic, and consistent across all four tables, avoiding clock-skewed client timestamps stranding rows in old partitions.
  - _`RANGE` vs. `HASH` or `LIST (network)`:_ `HASH` cannot detach historical cold partitions; `LIST (network)` only splits into 2 unbalanced buckets (`stellar:testnet` vs. `stellar:pubnet`) and still grows unboundedly.

---

## 4. Query and Retention Job Mapping

Every existing read/write path and retention worker job maps to the proposed monthly `RANGE ("createdAt")` partitions as follows:

| Caller / Job                                             | Table                                   | Current Predicate / Index                                                       | Partition Pruning Behavior                                                                                        | Required Adjustment (in Future Implementation Issue)                                                                                                                                                                                                         |
| -------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stalePaymentCleanup` worker                             | `PaymentAttempt`                        | `status = 'received' AND createdAt < now() - 7 days`                            | **Prunes** to partitions overlapping `<= cutoff` (active/warm only once old partitions have zero `received` rows) | Add lower bound `createdAt >= now() - interval '90 days'` after confirming older partitions contain no `received` rows; add composite index `(status, createdAt)`.                                                                                           |
| Payment replay / idempotency check                       | `PaymentAttempt`                        | `paymentHash = $1` or `idempotencyKey = $1`                                     | **Does not prune** on partitioned table alone (no `createdAt` in lookup)                                          | Keep a narrow, unpartitioned `PaymentAttemptDedupRegistry(paymentHash, idempotencyKey, attemptId, attemptCreatedAt)` so point lookups remain O(1) unique index hits and return `attemptCreatedAt` for single-partition fetch.                                |
| Receipt verification & lookup                            | `Receipt`                               | `id = $1`, `paymentAttemptId = $1`, `evidenceHash = $1`, `transactionHash = $1` | **Does not prune** without `createdAt`                                                                            | Maintain narrow unpartitioned `ReceiptLookupRegistry(receiptId, paymentAttemptId, evidenceHash, receiptCreatedAt)` or pass `createdAt` from `PaymentAttempt` / cursor to prune to 1 partition.                                                               |
| Incident triage (`docs/operations/payment-incidents.md`) | `PaymentAttempt`, `Receipt`, `AuditLog` | `WHERE "correlationId" = $1`                                                    | Scans active partitions unless bounded by incident window                                                         | Update incident runbook SQL templates to include `AND "createdAt" >= $window_start AND "createdAt" < $window_end` (default ±24h around incident timestamp) for single-partition pruning.                                                                     |
| `PaymentSession` state transition history                | `PaymentStateTransitionAudit`           | `WHERE "sessionId" = $1 ORDER BY "createdAt" ASC`                               | **Prunes** to 1–2 partitions when bounded by `session.createdAt`                                                  | Pass `createdAt >= session.createdAt` from the already-loaded `PaymentSession` row so PostgreSQL prunes all partitions predating the session.                                                                                                                |
| `AuditLog` hash-chain verification                       | `AuditLog`                              | `ORDER BY "sequenceNumber" ASC` / `(createdAt, sequenceNumber)`                 | **Prunes** per-month when verifying a date window                                                                 | Store a `PartitionBoundaryCheckpoint(tableName, partitionName, lastSequenceNumber, lastChainHash, closedAt)` row before detaching a cold partition so online verification validates from the latest checkpoint forward without scanning archived partitions. |
| Cold archival job (future)                               | All 4 tables                            | Partitions older than hot/warm window (e.g., > 12 months)                       | **Partition-level DDL** (`DETACH PARTITION CONCURRENTLY`)                                                         | Export detached partition with `pg_dump --format=custom`, record SHA-256 checksum manifest, verify restore in isolated staging DB, then move to cold tablespace or archived object storage (never silent deletion).                                          |

---

## 5. PostgreSQL Index, Constraint, Foreign-Key, Backup, and Rollback Implications

### 5.1 Primary Keys and Global Uniqueness

PostgreSQL requires every `PRIMARY KEY` and `UNIQUE` constraint on a declaratively partitioned table to include all partition key columns (`"createdAt"`):

- `PaymentAttempt`: PK becomes `(id, createdAt)`. Global uniqueness of `paymentHash` and `idempotencyKey` **cannot** be enforced natively on the partitioned parent; it must be enforced by an unpartitioned companion table (`PaymentAttemptDedupRegistry`) updated in the same transaction.
- `Receipt`: PK becomes `(id, createdAt)`. Global uniqueness of `paymentAttemptId` and `evidenceHash` must be enforced via a companion `ReceiptLookupRegistry` updated in the same transaction.
- `PaymentStateTransitionAudit`: PK becomes `(id, createdAt)`. The existing `@@unique([sessionId, priorStatus, nextStatus, timestamp])` becomes `UNIQUE (sessionId, priorStatus, nextStatus, timestamp, createdAt)` (safe because duplicate transition inserts occur within the same millisecond/month).
- `AuditLog`: PK becomes `(id, createdAt)`. `sequenceNumber` remains backed by a global `BIGSERIAL` sequence; per-partition uniqueness `(sequenceNumber, createdAt)` and `(chainHash, createdAt)` plus `PartitionBoundaryCheckpoint` preserve chain integrity across partition boundaries.

### 5.2 Foreign-Key Constraints

- **Outbound FKs from partitioned tables** (`PaymentStateTransitionAudit.sessionId -> PaymentSession.id`, `Receipt.resourceId -> Resource.id`, `Receipt.sellerId -> Seller.id`): supported natively in PostgreSQL 12+.
- **Inbound FKs referencing partitioned tables** (`Settlement.paymentAttemptId -> PaymentAttempt.id` and `Receipt.paymentAttemptId -> PaymentAttempt.id`, both `ON DELETE RESTRICT`): PostgreSQL requires the referenced columns to form a `PRIMARY KEY` or `UNIQUE` constraint on the partitioned parent, which must include `"createdAt"`.
  - **Required prerequisite for Phase 3 (`PaymentAttempt`):** Add nullable `paymentAttemptCreatedAt` to `Settlement` and `Receipt`, backfill from `PaymentAttempt.createdAt`, enforce `NOT NULL`, and replace the single-column FK with composite `FOREIGN KEY ("paymentAttemptId", "paymentAttemptCreatedAt") REFERENCES "PaymentAttempt"(id, "createdAt") ON DELETE RESTRICT`.

### 5.3 Backup, PITR, and Archival

- **Online backups (`pg_basebackup` / WAL PITR):** Unchanged; all attached partitions are backed up atomically with the parent database.
- **Logical backups (`pg_dump`):** Use `--load-via-partition-root` when taking logical dumps so restores route rows through the partitioned parent cleanly.
- **Detached partitions:** Once a partition is detached via `DETACH PARTITION CONCURRENTLY`, it is no longer scanned by live queries but remains a standalone table until archived. Capture a verified `pg_dump` + SHA-256 digest and store its `PartitionBoundaryCheckpoint` before moving it out of primary storage.

### 5.4 Rollback Strategy

- **During dual-write / backfill (before cutover):** Zero-risk rollback — drop the dual-write trigger and shadow partitioned table; the original unpartitioned table was never modified.
- **After cutover (within maintenance window):** Because the legacy unpartitioned table is retained as `<Table>_legacy` during the burn-in window (minimum 72 hours), rollback reverses the table rename only if no post-cutover writes need preservation; for any production traffic after cutover, replay delta rows from the new partitioned table into `<Table>_legacy` inside a brief writer-paused transaction or restore from the pre-cutover PITR checkpoint so **no payment evidence or idempotency record is ever lost**.

---

## 6. Phased Migration Plan (Separate Approved Implementation Issues)

Each phase is independently releasable, rehearsed on synthetic data first, and gated by a separate approved issue:

1. **Phase 0 — Rehearsal & Tooling:** Run `docs/migrations/rehearse-payment-audit-partitioning.sql` against a disposable PostgreSQL instance; verify `EXPLAIN (ANALYZE, BUFFERS)` partition pruning, dual-write parity, and `DETACH PARTITION CONCURRENTLY`.
2. **Phase 1 — `PaymentStateTransitionAudit` and `AuditLog` (Lowest Risk — Zero Inbound FKs):**
   - Create shadow partitioned tables (`*_partitioned`) + monthly partitions + `PartitionBoundaryCheckpoint`.
   - Install idempotent dual-write triggers from legacy table -> partitioned table.
   - Backfill historical rows in bounded batches (e.g., 10,000 rows/tx, throttled to keep replication lag < 500 ms).
   - Verify row counts, `AuditLog` hash-chain continuity, and checksum parity.
   - Cut over atomically inside a short `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE` window (`ALTER TABLE ... RENAME TO ..._legacy`, `ALTER TABLE ..._partitioned RENAME TO ...`).
3. **Phase 2 — `Receipt` (Zero Inbound FKs, Companion Registry):**
   - Deploy and backfill `ReceiptLookupRegistry(receiptId, paymentAttemptId, evidenceHash, receiptCreatedAt)`.
   - Dual-write, backfill, verify parity, and cut over `Receipt`.
4. **Phase 3 — `PaymentAttempt` (Inbound FKs from `Settlement` and `Receipt`):**
   - Add and backfill `paymentAttemptCreatedAt` on `Settlement` and `Receipt`; switch FKs to composite `(paymentAttemptId, paymentAttemptCreatedAt)`.
   - Deploy and backfill `PaymentAttemptDedupRegistry(paymentHash, idempotencyKey, attemptId, attemptCreatedAt)`.
   - Dual-write, backfill, verify parity, and cut over `PaymentAttempt`.

---

## 7. Rehearsing Without Production Data

To rehearse the full partitioning lifecycle locally or in CI without any production data:

```sh
# 1. Start a disposable local PostgreSQL instance (or testnet staging DB)
# 2. Run the self-contained synthetic rehearsal script (uses isolated schema `partition_rehearsal`)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/migrations/rehearse-payment-audit-partitioning.sql
```

The rehearsal script:

1. Creates an isolated `partition_rehearsal` schema (leaving `public` untouched).
2. Creates partitioned clones of `PaymentAttempt`, `PaymentStateTransitionAudit`, `Receipt`, and `AuditLog` with monthly partitions across three synthetic months.
3. Seeds synthetic `stellar:testnet` rows (no secrets, no real wallets or hashes).
4. Runs `EXPLAIN (ANALYZE, BUFFERS)` to confirm single-partition pruning on bounded queries.
5. Exercises `ALTER TABLE ... DETACH PARTITION` and verifies remaining partitions continue serving reads/writes cleanly.
6. Drops the isolated `partition_rehearsal` schema on completion.
