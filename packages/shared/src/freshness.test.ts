import { describe, expect, it } from "vitest";

import {
  DefaultSearchFreshnessChecker,
  type FreshnessStatus
} from "./freshness.js";

describe("DefaultSearchFreshnessChecker", () => {
  const checker = new DefaultSearchFreshnessChecker();

  describe("checkFreshness - unknown state", () => {
    it("returns unknown status when completionTime is null", () => {
      const result = checker.checkFreshness(null, 300_000);
      expect(result.status).toBe("unknown");
      expect(result.reason).toContain("not recorded");
    });

    it("returns unknown status when completionTime has invalid format", () => {
      const result = checker.checkFreshness("not-a-date", 300_000);
      expect(result.status).toBe("unknown");
      expect(result.reason).toContain("Invalid");
    });
  });

  describe("checkFreshness - rebuilding state", () => {
    it("returns rebuilding status when completionTime is in the future", () => {
      const futureDate = new Date(Date.now() + 10_000).toISOString();
      const now = new Date();
      const result = checker.checkFreshness(futureDate, 300_000, now);
      
      expect(result.status).toBe("rebuilding");
      expect(result.ageMs).toBe(0);
      expect(result.reason).toContain("future");
    });

    it("detects rebuilding state from future timestamp with significant clock skew", () => {
      const skewedDate = new Date(Date.now() + 60_000).toISOString();
      const now = new Date();
      const result = checker.checkFreshness(skewedDate, 300_000, now);
      
      expect(result.status).toBe("rebuilding");
    });
  });

  describe("checkFreshness - stale state", () => {
    it("returns stale status when age exceeds maxAgeMs", () => {
      const pastDate = new Date(Date.now() - 400_000).toISOString();
      const now = new Date();
      const maxAge = 300_000; // 5 minutes
      
      const result = checker.checkFreshness(pastDate, maxAge, now);
      
      expect(result.status).toBe("stale");
      expect(result.ageMs).toBeGreaterThan(maxAge);
      expect(result.reason).toContain("exceeds maximum");
    });

    it("marks results as stale exactly at the boundary", () => {
      const boundaryDate = new Date(Date.now() - 300_001).toISOString();
      const now = new Date();
      const maxAge = 300_000;
      
      const result = checker.checkFreshness(boundaryDate, maxAge, now);
      
      expect(result.status).toBe("stale");
    });
  });

  describe("checkFreshness - fresh state", () => {
    it("returns fresh status when age is within limits", () => {
      const recentDate = new Date(Date.now() - 150_000).toISOString();
      const now = new Date();
      const maxAge = 300_000;
      
      const result = checker.checkFreshness(recentDate, maxAge, now);
      
      expect(result.status).toBe("fresh");
      expect(result.ageMs).toBeLessThan(maxAge);
      expect(result.ageMs).toBeGreaterThan(0);
    });

    it("returns fresh status for very recent completion", () => {
      const justNowDate = new Date(Date.now() - 1_000).toISOString();
      const now = new Date();
      const maxAge = 300_000;
      
      const result = checker.checkFreshness(justNowDate, maxAge, now);
      
      expect(result.status).toBe("fresh");
      expect(result.ageMs).toBeLessThan(10_000);
    });

    it("returns fresh status at the boundary (just under maxAge)", () => {
      const boundaryDate = new Date(Date.now() - 299_999).toISOString();
      const now = new Date();
      const maxAge = 300_000;
      
      const result = checker.checkFreshness(boundaryDate, maxAge, now);
      
      expect(result.status).toBe("fresh");
    });

    it("includes age in milliseconds for fresh results", () => {
      const recentDate = new Date(Date.now() - 50_000).toISOString();
      const now = new Date();
      const result = checker.checkFreshness(recentDate, 300_000, now);
      
      expect(result.ageMs).toBeDefined();
      expect(result.ageMs).toBeGreaterThan(49_000);
      expect(result.ageMs).toBeLessThan(51_000);
    });
  });

  describe("checkFreshness - policy enforcement", () => {
    it("respects different maxAgeMs thresholds", () => {
      const indexDate = new Date(Date.now() - 100_000).toISOString();
      const now = new Date();
      
      // With high threshold: fresh
      const freshResult = checker.checkFreshness(indexDate, 200_000, now);
      expect(freshResult.status).toBe("fresh");
      
      // With low threshold: stale
      const staleResult = checker.checkFreshness(indexDate, 50_000, now);
      expect(staleResult.status).toBe("stale");
    });

    it("validates configuration with strict thresholds", () => {
      const indexDate = new Date(Date.now() - 100).toISOString();
      const now = new Date();
      
      const result = checker.checkFreshness(indexDate, 50, now);
      
      expect(result.status).toBe("stale");
    });
  });

  describe("checkFreshness - timestamp handling", () => {
    it("handles ISO 8601 timestamp format correctly", () => {
      const iso8601Date = "2026-09-03T12:00:00.000Z";
      const now = new Date("2026-09-03T12:05:00.000Z"); // 5 minutes later
      
      const result = checker.checkFreshness(iso8601Date, 300_000, now);
      
      expect(result.status).toBe("fresh");
      expect(result.ageMs).toBeCloseTo(300_000, { margin: 100 });
    });

    it("uses current time as default when now parameter not provided", () => {
      const recentDate = new Date(Date.now() - 10_000).toISOString();
      
      const result = checker.checkFreshness(recentDate, 300_000);
      
      expect(result.status).toBe("fresh");
      expect(result.ageMs).toBeDefined();
      expect(result.ageMs).toBeGreaterThan(9_000);
      expect(result.ageMs).toBeLessThan(20_000);
    });
  });
});
