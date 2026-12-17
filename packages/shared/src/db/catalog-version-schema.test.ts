import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const schema = readFileSync("prisma/schema.prisma", "utf8");
const migration = readFileSync(
  "prisma/migrations/20261217030000_catalog_version/migration.sql",
  "utf8"
);

describe("catalog version database schema", () => {
  it("defines the CatalogVersion model and its migration table", () => {
    expect(schema).toContain("model CatalogVersion");
    expect(schema).toContain("version   BigInt");
    expect(migration).toContain('CREATE TABLE "CatalogVersion"');
    // The singleton row is seeded so the first advance is an increment.
    expect(migration).toContain('INSERT INTO "CatalogVersion"');
    expect(migration).toContain("'catalog'");
  });
});
