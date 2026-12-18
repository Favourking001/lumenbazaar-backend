import { describe, it, expect } from "vitest";
import {
  computeMigrationChecksum,
  verifyMigrationsAgainstManifest,
  verifyMigrationContent,
  formatVerificationIssues,
  type MigrationManifest
} from "./migrationChecksum.js";

describe("migrationChecksum", () => {
  describe("computeMigrationChecksum", () => {
    it("produces consistent checksums for identical content", () => {
      const content = "CREATE TABLE users (id SERIAL PRIMARY KEY);";
      const checksum1 = computeMigrationChecksum(content);
      const checksum2 = computeMigrationChecksum(content);

      expect(checksum1).toBe(checksum2);
    });

    it("normalizes Windows line endings (CRLF)", () => {
      const unixContent = "CREATE TABLE users (\n  id SERIAL PRIMARY KEY\n);";
      const windowsContent = "CREATE TABLE users (\r\n  id SERIAL PRIMARY KEY\r\n);";

      const unixChecksum = computeMigrationChecksum(unixContent);
      const windowsChecksum = computeMigrationChecksum(windowsContent);

      expect(unixChecksum).toBe(windowsChecksum);
    });

    it("normalizes Mac line endings (CR)", () => {
      const unixContent = "CREATE TABLE users (\n  id SERIAL PRIMARY KEY\n);";
      const macContent = "CREATE TABLE users (\r  id SERIAL PRIMARY KEY\r);";

      const unixChecksum = computeMigrationChecksum(unixContent);
      const macChecksum = computeMigrationChecksum(macContent);

      expect(unixChecksum).toBe(macChecksum);
    });

    it("removes trailing whitespace", () => {
      const noTrailingContent = "CREATE TABLE users (\n  id SERIAL PRIMARY KEY\n);";
      const trailingContent = "CREATE TABLE users (  \n  id SERIAL PRIMARY KEY  \n);  ";

      const noTrailingChecksum = computeMigrationChecksum(noTrailingContent);
      const trailingChecksum = computeMigrationChecksum(trailingContent);

      expect(noTrailingChecksum).toBe(trailingChecksum);
    });

    it("detects content changes", () => {
      const content1 = "CREATE TABLE users (id SERIAL PRIMARY KEY);";
      const content2 = "CREATE TABLE users (id INTEGER PRIMARY KEY);";

      const checksum1 = computeMigrationChecksum(content1);
      const checksum2 = computeMigrationChecksum(content2);

      expect(checksum1).not.toBe(checksum2);
    });

    it("produces valid SHA256 hexadecimal strings", () => {
      const content = "CREATE TABLE users (id SERIAL PRIMARY KEY);";
      const checksum = computeMigrationChecksum(content);

      expect(checksum).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe("verifyMigrationsAgainstManifest", () => {
    it("passes when applied migrations match manifest", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const applied = [
        { name: "0001_init" },
        { name: "0002_users" }
      ];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
    });

    it("detects missing migrations", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 },
          { name: "0003_products", checksum: "ghi789", index: 2 }
        ],
        manifestChecksum: "xyz789"
      };

      const applied = [
        { name: "0001_init" },
        { name: "0002_users" }
      ];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          type: "MISSING",
          migrationName: "0003_products"
        })
      );
    });

    it("detects unexpected migrations", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 }
        ],
        manifestChecksum: "xyz789"
      };

      const applied = [
        { name: "0001_init" },
        { name: "0002_manual", checksum: "def456", index: 1 }
      ];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          type: "UNEXPECTED",
          migrationName: "0002_manual"
        })
      );
    });

    it("detects reordered migrations", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 },
          { name: "0003_products", checksum: "ghi789", index: 2 }
        ],
        manifestChecksum: "xyz789"
      };

      const applied = [
        { name: "0001_init" },
        { name: "0003_products" }, // Out of order
        { name: "0002_users" }
      ];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(false);
      expect(result.issues.some((i) => i.type === "REORDERED")).toBe(true);
    });

    it("detects multiple issues simultaneously", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const applied = [
        { name: "0002_users" }, // Reordered
        { name: "0001_init" },
        { name: "0003_manual" } // Unexpected
      ];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(false);
      expect(result.issues.length).toBeGreaterThan(1);
    });

    it("handles empty migration lists", () => {
      const manifest: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [],
        manifestChecksum: "xyz789"
      };

      const applied: Array<{ name: string }> = [];

      const result = verifyMigrationsAgainstManifest(manifest, applied);

      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
    });
  });

  describe("verifyMigrationContent", () => {
    it("passes when checksums match", () => {
      const expected: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const current: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const result = verifyMigrationContent(expected, current);

      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
    });

    it("detects edited migrations", () => {
      const expected: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 }
        ],
        manifestChecksum: "xyz789"
      };

      const current: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "MODIFIED", index: 0 }
        ],
        manifestChecksum: "xyz789"
      };

      const result = verifyMigrationContent(expected, current);

      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          type: "EDITED",
          migrationName: "0001_init"
        })
      );
    });

    it("detects multiple edited migrations", () => {
      const expected: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "abc123", index: 0 },
          { name: "0002_users", checksum: "def456", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const current: MigrationManifest = {
        version: "1.0.0",
        algorithm: "sha256",
        migrations: [
          { name: "0001_init", checksum: "MODIFIED1", index: 0 },
          { name: "0002_users", checksum: "MODIFIED2", index: 1 }
        ],
        manifestChecksum: "xyz789"
      };

      const result = verifyMigrationContent(expected, current);

      expect(result.valid).toBe(false);
      expect(result.issues.filter((i) => i.type === "EDITED").length).toBe(2);
    });
  });

  describe("formatVerificationIssues", () => {
    it("returns success message for valid verification", () => {
      const result = {
        valid: true,
        issues: []
      };

      const formatted = formatVerificationIssues(result);

      expect(formatted).toContain("successfully");
      expect(formatted.toLowerCase()).toContain("verified");
    });

    it("formats issues with remediation steps", () => {
      const result = {
        valid: false,
        issues: [
          {
            type: "EDITED" as const,
            migrationName: "0001_init",
            details: "Migration has been edited"
          },
          {
            type: "MISSING" as const,
            migrationName: "0002_users",
            details: "Migration is not applied"
          }
        ]
      };

      const formatted = formatVerificationIssues(result);

      expect(formatted).toContain("EDITED");
      expect(formatted).toContain("MISSING");
      expect(formatted).toContain("Remediation");
      expect(formatted).toContain("0001_init");
      expect(formatted).toContain("0002_users");
    });

    it("includes actionable remediation advice", () => {
      const result = {
        valid: false,
        issues: [
          {
            type: "REORDERED" as const,
            migrationName: "0002_users",
            details: "Migration is out of order"
          }
        ]
      };

      const formatted = formatVerificationIssues(result);

      expect(formatted).toContain("Restore migrations to their original order");
    });
  });
});

