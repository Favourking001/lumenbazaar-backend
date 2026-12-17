-- Resource moderation appeal lifecycle (issue #149).
-- Quarantine is a reviewer-set resource status; existing resources are
-- untouched. The pre-quarantine status is remembered so an accepted appeal
-- restores exactly what was there before, never more.
ALTER TABLE "Resource" ADD COLUMN "quarantinedAt" TIMESTAMP(3);
ALTER TABLE "Resource" ADD COLUMN "quarantineReasonCode" TEXT;
ALTER TABLE "Resource" ADD COLUMN "statusBeforeQuarantine" TEXT;

CREATE TABLE "ResourceModerationAppeal" (
    "id" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'submitted',
    "reasonCode" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "reviewerId" TEXT,
    "decisionReasonCode" TEXT,
    "decisionNote" TEXT,
    "decidedAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResourceModerationAppeal_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ResourceModerationAppealTransition" (
    "id" TEXT NOT NULL,
    "appealId" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "note" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResourceModerationAppealTransition_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ResourceModerationAppeal_sellerId_idempotencyKey_key"
    ON "ResourceModerationAppeal"("sellerId", "idempotencyKey");
CREATE INDEX "ResourceModerationAppeal_resourceId_status_idx"
    ON "ResourceModerationAppeal"("resourceId", "status");
CREATE INDEX "ResourceModerationAppeal_sellerId_createdAt_idx"
    ON "ResourceModerationAppeal"("sellerId", "createdAt");
CREATE INDEX "ResourceModerationAppeal_status_createdAt_idx"
    ON "ResourceModerationAppeal"("status", "createdAt");

-- At most one open appeal per resource. Prisma cannot express a partial
-- unique index in the schema, so it lives only here.
CREATE UNIQUE INDEX "ResourceModerationAppeal_one_open_per_resource"
    ON "ResourceModerationAppeal"("resourceId")
    WHERE "status" IN ('submitted', 'under_review');

CREATE UNIQUE INDEX "ResourceModerationAppealTransition_appealId_idempotencyKey_key"
    ON "ResourceModerationAppealTransition"("appealId", "idempotencyKey");
CREATE INDEX "ResourceModerationAppealTransition_appealId_createdAt_idx"
    ON "ResourceModerationAppealTransition"("appealId", "createdAt");

ALTER TABLE "ResourceModerationAppeal"
    ADD CONSTRAINT "ResourceModerationAppeal_resourceId_fkey"
    FOREIGN KEY ("resourceId") REFERENCES "Resource"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ResourceModerationAppealTransition"
    ADD CONSTRAINT "ResourceModerationAppealTransition_appealId_fkey"
    FOREIGN KEY ("appealId") REFERENCES "ResourceModerationAppeal"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- Appeal transition history is immutable audit evidence: reject any attempt
-- to rewrite or erase it at the database level.
CREATE OR REPLACE FUNCTION reject_moderation_appeal_transition_mutation()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ResourceModerationAppealTransition rows are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ResourceModerationAppealTransition_immutable"
    BEFORE UPDATE OR DELETE ON "ResourceModerationAppealTransition"
    FOR EACH ROW EXECUTE FUNCTION reject_moderation_appeal_transition_mutation();
