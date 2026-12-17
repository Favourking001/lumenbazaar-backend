-- Monotonic catalog version for versioned discovery cache invalidation.
-- A single row (id = 'catalog') is incremented inside the same transaction
-- as every committed searchable catalog change, so failed transactions do
-- not advance it and concurrent mutations serialize on this row. Discovery
-- cache keys embed the version, making pre-mutation entries unreachable
-- without scanning or deleting keys.
CREATE TABLE "CatalogVersion" (
    "id" TEXT NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogVersion_pkey" PRIMARY KEY ("id")
);

INSERT INTO "CatalogVersion" ("id", "version", "updatedAt")
VALUES ('catalog', 0, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
