-- Add CatalogReindexRun table for resumable full catalog reindex runs.
-- A partial unique index enforces the single-active-run constraint at the
-- database level so concurrent workers cannot both hold a "running" lease.

CREATE TABLE "CatalogReindexRun" (
  "id"             TEXT         NOT NULL,
  "status"         TEXT         NOT NULL DEFAULT 'running',
  "cursor"         TEXT,
  "indexedCount"   INTEGER      NOT NULL DEFAULT 0,
  "failedCount"    INTEGER      NOT NULL DEFAULT 0,
  "batchSize"      INTEGER      NOT NULL DEFAULT 50,
  "workerId"       TEXT         NOT NULL,
  "leaseExpiresAt" TIMESTAMPTZ  NOT NULL,
  "cancelledAt"    TIMESTAMPTZ,
  "cancelledBy"    TEXT,
  "completedAt"    TIMESTAMPTZ,
  "startedAt"      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMPTZ  NOT NULL,
  CONSTRAINT "CatalogReindexRun_pkey" PRIMARY KEY ("id")
);

-- Only one running run at a time. The partial index covers rows whose status
-- is exactly 'running'; completed, failed, and cancelled runs are excluded so
-- historical records are preserved.
CREATE UNIQUE INDEX "CatalogReindexRun_one_running_idx"
  ON "CatalogReindexRun" ("status")
  WHERE "status" = 'running';

CREATE INDEX "CatalogReindexRun_status_lease_idx"
  ON "CatalogReindexRun" ("status", "leaseExpiresAt");

CREATE INDEX "CatalogReindexRun_startedAt_idx"
  ON "CatalogReindexRun" ("startedAt");
