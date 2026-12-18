-- Add hash chaining fields to AuditLog for tamper-evident chain verification.
-- These fields enable detection of audit record deletion, insertion, or reordering
-- without storing sensitive data or private keys.

-- Create sequence for monotonic ordering
CREATE SEQUENCE "AuditLog_sequenceNumber_seq" START 1;

-- Backfill existing records with sequence numbers and hashes
-- Records created before this migration will start from sequence 1
ALTER TABLE "AuditLog"
ADD COLUMN "sequenceNumber" BIGINT,
ADD COLUMN "digestVersion" INT NOT NULL DEFAULT 1,
ADD COLUMN "recordHash" TEXT,
ADD COLUMN "chainHash" TEXT,
ADD COLUMN "predecessorHash" TEXT;

-- Backfill sequence numbers for existing records
-- Use ROW_NUMBER ordered by createdAt, id for deterministic ordering
WITH numbered_records AS (
  SELECT
    id,
    ROW_NUMBER() OVER (ORDER BY "createdAt" ASC, id ASC) as seq
  FROM "AuditLog"
)
UPDATE "AuditLog"
SET "sequenceNumber" = numbered_records.seq
FROM numbered_records
WHERE "AuditLog".id = numbered_records.id;

-- Compute record hash (SHA-256 of canonical digest) for all records
-- This requires a temporary function since we can't do complex crypto in SQL
-- For now, fill with placeholder; application must compute on first checkpoint

-- For records with no sequenceNumber (shouldn't exist after backfill), use default
UPDATE "AuditLog" SET "sequenceNumber" = "AuditLog_sequenceNumber_seq".nextval
WHERE "sequenceNumber" IS NULL;

-- Make sequenceNumber required and unique
ALTER TABLE "AuditLog"
ALTER COLUMN "sequenceNumber" SET NOT NULL;

ALTER TABLE "AuditLog"
ADD CONSTRAINT "AuditLog_sequenceNumber_key" UNIQUE ("sequenceNumber");

-- Set all hashes to placeholder (application must compute during checkpoint)
UPDATE "AuditLog"
SET
  "recordHash" = 'pending',
  "chainHash" = 'pending',
  "predecessorHash" = 'GENESIS'
WHERE "recordHash" IS NULL;

-- Make hash fields required
ALTER TABLE "AuditLog"
ALTER COLUMN "recordHash" SET NOT NULL,
ALTER COLUMN "chainHash" SET NOT NULL,
ALTER COLUMN "predecessorHash" SET NOT NULL;

-- Add unique constraints on hashes
ALTER TABLE "AuditLog"
ADD CONSTRAINT "AuditLog_recordHash_key" UNIQUE ("recordHash"),
ADD CONSTRAINT "AuditLog_chainHash_key" UNIQUE ("chainHash");

-- Add indexes for hash chain verification queries
CREATE INDEX "AuditLog_sequenceNumber_idx" ON "AuditLog" ("sequenceNumber");
CREATE INDEX "AuditLog_createdAt_sequenceNumber_idx" ON "AuditLog" ("createdAt", "sequenceNumber");

-- Drop the temporary sequence after migration
DROP SEQUENCE "AuditLog_sequenceNumber_seq";
