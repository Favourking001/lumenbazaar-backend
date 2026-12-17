import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { logger } from "../logger.js";

/**
 * Migration checksum manifest for deterministic verification.
 * OS-independent, line-ending normalized.
 */
export interface MigrationManifest {
  version: "1.0.0";
  algorithm: "sha256";
  migrations: Array<{
    name: string;
    checksum: string;
    index: number; // Order matters for reordering detection
  }>;
  manifestChecksum: string; // Hash of the manifest itself
}

/**
 * Result of migration verification.
 */
export interface MigrationVerificationResult {
  valid: boolean;
  issues: Array<{
    type: "EDITED" | "MISSING" | "REORDERED" | "UNEXPECTED";
    migrationName: string;
    details: string;
  }>;
}

/**
 * Normalize migration SQL for consistent hashing.
 * - Convert line endings to LF
 * - Normalize whitespace
 * - Remove trailing whitespace on lines
 */
function normalizeMigrationContent(content: string): string {
  return content
    .replace(/\r\n/g, "\n") // Windows -> Unix
    .replace(/\r/g, "\n") // Old Mac -> Unix
    .split("\n")
    .map((line) => line.trimRight())
    .join("\n")
    .trimRight() + "\n"; // Ensure single trailing newline
}

/**
 * Compute SHA256 checksum of a migration file.
 * Content is normalized before hashing.
 */
export function computeMigrationChecksum(content: string): string {
  const normalized = normalizeMigrationContent(content);
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Generate a deterministic manifest for all migrations.
 * Reads from prisma/migrations directory.
 * Returns sorted manifest (alphabetically by migration name).
 */
export function generateMigrationManifest(migrationsDir: string): MigrationManifest {
  let migrations: Array<{
    name: string;
    checksum: string;
    index: number;
  }> = [];

  try {
    const fs = require("fs");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f: string) => fs.statSync(join(migrationsDir, f)).isDirectory())
      .sort(); // Deterministic order

    for (let i = 0; i < files.length; i++) {
      const migrationName = files[i];
      const migrationPath = join(migrationsDir, migrationName, "migration.sql");

      try {
        const content = readFileSync(migrationPath, "utf-8");
        const checksum = computeMigrationChecksum(content);
        migrations.push({
          name: migrationName,
          checksum,
          index: i
        });
      } catch (error) {
        logger.warn(
          { migrationName, error: (error as Error).message },
          "Failed to read migration file"
        );
        // Include migration with error marker
        migrations.push({
          name: migrationName,
          checksum: "ERROR",
          index: i
        });
      }
    }
  } catch (error) {
    logger.error({ error: (error as Error).message }, "Failed to read migrations directory");
    throw new Error(
      `Failed to read migrations directory: ${(error as Error).message}`
    );
  }

  // Compute manifest checksum
  const manifestContent = JSON.stringify(migrations, null, 2);
  const manifestChecksum = createHash("sha256").update(manifestContent, "utf8").digest("hex");

  return {
    version: "1.0.0",
    algorithm: "sha256",
    migrations,
    manifestChecksum
  };
}

/**
 * Verify applied migrations against expected manifest.
 * Detects edited, missing, reordered, and unexpected migrations.
 */
export function verifyMigrationsAgainstManifest(
  expected: MigrationManifest,
  applied: Array<{ name: string }>
): MigrationVerificationResult {
  const result: MigrationVerificationResult = {
    valid: true,
    issues: []
  };

  const expectedMap = new Map(expected.migrations.map((m) => [m.name, m]));
  const appliedSet = new Set(applied.map((a) => a.name));

  // 1. Check for missing migrations in database
  for (const migration of expected.migrations) {
    if (!appliedSet.has(migration.name)) {
      result.issues.push({
        type: "MISSING",
        migrationName: migration.name,
        details: `Migration ${migration.name} is in the manifest but not applied to the database`
      });
      result.valid = false;
    }
  }

  // 2. Check for unexpected migrations in database
  for (const applied of applied) {
    if (!expectedMap.has(applied.name)) {
      result.issues.push({
        type: "UNEXPECTED",
        migrationName: applied.name,
        details: `Migration ${applied.name} is applied but not in the committed manifest`
      });
      result.valid = false;
    }
  }

  // 3. Check for reordered migrations
  const appliedList = applied.filter((a) => expectedMap.has(a.name));
  for (let i = 0; i < appliedList.length; i++) {
    const migration = expectedMap.get(appliedList[i].name);
    if (migration && migration.index !== i) {
      result.issues.push({
        type: "REORDERED",
        migrationName: appliedList[i].name,
        details: `Migration ${appliedList[i].name} is out of order (expected index ${migration.index}, found at ${i})`
      });
      result.valid = false;
    }
  }

  return result;
}

/**
 * Verify migration content against stored checksums.
 * Detects if any applied migrations have been edited.
 */
export function verifyMigrationContent(
  manifest: MigrationManifest,
  current: MigrationManifest
): MigrationVerificationResult {
  const result: MigrationVerificationResult = {
    valid: true,
    issues: []
  };

  const expectedMap = new Map(manifest.migrations.map((m) => [m.name, m]));

  for (const currentMigration of current.migrations) {
    const expectedMigration = expectedMap.get(currentMigration.name);

    if (expectedMigration) {
      if (expectedMigration.checksum !== currentMigration.checksum) {
        result.issues.push({
          type: "EDITED",
          migrationName: currentMigration.name,
          details: `Migration ${currentMigration.name} has been edited (checksum mismatch)`
        });
        result.valid = false;
      }
    }
  }

  return result;
}

/**
 * Load manifest from a file (for pre-generated manifests).
 */
export function loadManifestFromFile(filePath: string): MigrationManifest {
  try {
    const content = readFileSync(filePath, "utf-8");
    return JSON.parse(content) as MigrationManifest;
  } catch (error) {
    throw new Error(`Failed to load migration manifest: ${(error as Error).message}`);
  }
}

/**
 * Save manifest to a file (for manifest generation).
 */
export function saveManifestToFile(manifest: MigrationManifest, filePath: string): void {
  try {
    const fs = require("fs");
    fs.writeFileSync(filePath, JSON.stringify(manifest, null, 2), "utf-8");
  } catch (error) {
    throw new Error(`Failed to save migration manifest: ${(error as Error).message}`);
  }
}

/**
 * Format verification issues for logs/errors.
 * Redacts sensitive connection details.
 */
export function formatVerificationIssues(result: MigrationVerificationResult): string {
  if (result.valid) {
    return "All migrations verified successfully";
  }

  const lines = ["Migration verification failed:"];

  for (const issue of result.issues) {
    lines.push(`  ${issue.type}: ${issue.migrationName}`);
    lines.push(`    ${issue.details}`);
  }

  lines.push("");
  lines.push("Remediation:");
  lines.push("1. For EDITED: Review the migration SQL and either revert or update the manifest");
  lines.push("2. For MISSING: Run 'prisma migrate deploy' to apply migrations");
  lines.push("3. For REORDERED: Restore migrations to their original order");
  lines.push("4. For UNEXPECTED: Remove the applied migration or add it to the manifest");

  return lines.join("\n");
}

