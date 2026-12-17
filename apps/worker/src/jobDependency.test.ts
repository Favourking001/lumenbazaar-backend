import { describe, it, expect } from "vitest";
import {
  validateDependencyGraph,
  topologicalSort,
  emitDependencyDiagnostics,
  buildDependencyMetadata,
  type JobDependency
} from "./jobDependency.js";

describe("jobDependency", () => {
  describe("validateDependencyGraph", () => {
    it("accepts valid linear dependencies", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: [] },
        { jobId: "job-2", dependsOn: ["job-1"] },
        { jobId: "job-3", dependsOn: ["job-2"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(true);
      expect(result.cycles).toEqual([]);
      expect(result.selfDependencies).toEqual([]);
      expect(result.missingPredecessors).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it("rejects self-dependencies deterministically", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-1"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      expect(result.selfDependencies).toEqual(["job-1"]);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: "SELF_DEPENDENCY",
          jobIds: ["job-1"]
        })
      );
    });

    it("detects multiple self-dependencies with stable ordering", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-b", dependsOn: ["job-b"] },
        { jobId: "job-a", dependsOn: ["job-a"] },
        { jobId: "job-c", dependsOn: ["job-c"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      const errorEntry = result.errors.find((e) => e.code === "SELF_DEPENDENCY");
      expect(errorEntry?.jobIds).toEqual(["job-a", "job-b", "job-c"]);
    });

    it("detects direct circular dependencies", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-2"] },
        { jobId: "job-2", dependsOn: ["job-1"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      expect(result.cycles.length).toBeGreaterThan(0);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: "CIRCULAR_DEPENDENCY"
        })
      );
    });

    it("detects indirect circular dependencies (3-node cycle)", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-2"] },
        { jobId: "job-2", dependsOn: ["job-3"] },
        { jobId: "job-3", dependsOn: ["job-1"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      expect(result.cycles.length).toBeGreaterThan(0);
    });

    it("accepts diamond-shaped dependency graphs", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: [] },
        { jobId: "job-2", dependsOn: ["job-1"] },
        { jobId: "job-3", dependsOn: ["job-1"] },
        { jobId: "job-4", dependsOn: ["job-2", "job-3"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("detects missing predecessors", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-nonexistent"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      expect(result.missingPredecessors).toContain("job-1");
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          code: "MISSING_PREDECESSOR",
          jobIds: ["job-1"]
        })
      );
    });

    it("detects multiple missing predecessors with stable ordering", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-c", dependsOn: ["missing-1"] },
        { jobId: "job-a", dependsOn: ["missing-2"] },
        { jobId: "job-b", dependsOn: ["missing-3", "missing-4"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      const errorEntry = result.errors.find((e) => e.code === "MISSING_PREDECESSOR");
      expect(errorEntry?.jobIds).toEqual(["job-a", "job-b", "job-c"]);
    });

    it("reports multiple error types together", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-1"] }, // Self-dependency
        { jobId: "job-2", dependsOn: ["job-3"] }, // Missing predecessor
        { jobId: "job-3", dependsOn: ["job-2"] } // Cycle with job-2
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(1);
      expect(result.errors.map((e) => e.code)).toContain("SELF_DEPENDENCY");
      expect(result.errors.map((e) => e.code)).toContain("MISSING_PREDECESSOR");
      expect(result.errors.map((e) => e.code)).toContain("CIRCULAR_DEPENDENCY");
    });

    it("handles empty job list", () => {
      const jobs: JobDependency[] = [];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("handles jobs with no dependencies", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: [] },
        { jobId: "job-2", dependsOn: [] },
        { jobId: "job-3", dependsOn: [] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("detects fan-out/fan-in graph patterns", () => {
      const jobs: JobDependency[] = [
        { jobId: "split", dependsOn: [] },
        { jobId: "task-1", dependsOn: ["split"] },
        { jobId: "task-2", dependsOn: ["split"] },
        { jobId: "task-3", dependsOn: ["split"] },
        { jobId: "merge", dependsOn: ["task-1", "task-2", "task-3"] }
      ];

      const result = validateDependencyGraph(jobs);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });
  });

  describe("topologicalSort", () => {
    it("sorts linear dependencies in correct order", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-3", dependsOn: ["job-2"] },
        { jobId: "job-1", dependsOn: [] },
        { jobId: "job-2", dependsOn: ["job-1"] }
      ];

      const sorted = topologicalSort(jobs);

      expect(sorted).toEqual(["job-1", "job-2", "job-3"]);
    });

    it("sorts diamond graph correctly", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: [] },
        { jobId: "job-2", dependsOn: ["job-1"] },
        { jobId: "job-3", dependsOn: ["job-1"] },
        { jobId: "job-4", dependsOn: ["job-2", "job-3"] }
      ];

      const sorted = topologicalSort(jobs);

      expect(sorted[0]).toBe("job-1");
      expect(sorted[sorted.length - 1]).toBe("job-4");
      expect(sorted.indexOf("job-2")).toBeLessThan(sorted.indexOf("job-4"));
      expect(sorted.indexOf("job-3")).toBeLessThan(sorted.indexOf("job-4"));
    });

    it("throws on cyclic dependencies", () => {
      const jobs: JobDependency[] = [
        { jobId: "job-1", dependsOn: ["job-2"] },
        { jobId: "job-2", dependsOn: ["job-1"] }
      ];

      expect(() => topologicalSort(jobs)).toThrow("Cycle detected");
    });
  });

  describe("emitDependencyDiagnostics", () => {
    it("emits bounded diagnostics without full job IDs", () => {
      const validation = validateDependencyGraph([
        { jobId: "job-1", dependsOn: ["job-1"] },
        { jobId: "job-2", dependsOn: ["missing"] }
      ]);

      const diagnostics = emitDependencyDiagnostics(validation, 10);

      expect(diagnostics.isValid).toBe(false);
      expect(diagnostics.totalErrors).toBe(2);
      expect(diagnostics.sampleNodes).toBeDefined();
      // Verify that nodeHash is a truncated hash, not the full ID
      for (const node of diagnostics.sampleNodes) {
        expect(node.nodeHash).toBeDefined();
        expect(node.nodeHash!.length).toBeLessThanOrEqual(8);
      }
    });

    it("respects maxNodes cap", () => {
      const jobs: JobDependency[] = Array.from({ length: 150 }, (_, i) => ({
        jobId: `job-${i}`,
        dependsOn: i > 0 ? [`job-${i - 1}`] : []
      }));

      const validation = validateDependencyGraph(jobs);
      const diagnostics = emitDependencyDiagnostics(validation, 50);

      // Sample nodes should be capped
      expect(diagnostics.sampleNodes.length).toBeLessThanOrEqual(50);
    });

    it("counts errors by code correctly", () => {
      const validation = validateDependencyGraph([
        { jobId: "job-1", dependsOn: ["job-1"] },
        { jobId: "job-2", dependsOn: ["job-2"] },
        { jobId: "job-3", dependsOn: ["missing"] }
      ]);

      const diagnostics = emitDependencyDiagnostics(validation);

      expect(diagnostics.errorsByCode["SELF_DEPENDENCY"]).toBe(1);
      expect(diagnostics.errorsByCode["MISSING_PREDECESSOR"]).toBe(1);
    });
  });

  describe("buildDependencyMetadata", () => {
    it("creates metadata with stable ordering", () => {
      const metadata1 = buildDependencyMetadata(["job-3", "job-1", "job-2"]);
      const metadata2 = buildDependencyMetadata(["job-1", "job-2", "job-3"]);

      expect(metadata1.dependsOn).toEqual(metadata2.dependsOn);
      expect(metadata1.dependsOn).toEqual(["job-1", "job-2", "job-3"]);
    });

    it("includes validation timestamp", () => {
      const before = new Date().getTime();
      const metadata = buildDependencyMetadata(["job-1"]);
      const after = new Date().getTime();

      const metadataTime = new Date(metadata.validatedAt).getTime();
      expect(metadataTime).toBeGreaterThanOrEqual(before);
      expect(metadataTime).toBeLessThanOrEqual(after);
    });
  });
});

