import { type Logger } from "pino";
import { getPrismaClient } from "@lumenbazaar/shared";

/**
 * Supported job dependency model.
 * Represents a dependency from a dependent job to its prerequisites.
 */
export interface JobDependency {
  jobId: string;
  dependsOn: string[]; // List of job IDs this job depends on
}

/**
 * Validation result for a job dependency graph.
 */
export interface DependencyValidationResult {
  valid: boolean;
  cycles: string[][]; // Cycles found, if any
  selfDependencies: string[]; // Job IDs with self-dependencies
  missingPredecessors: string[]; // Job IDs with missing predecessors
  errors: Array<{
    code: string;
    message: string;
    jobIds: string[]; // Stable, sorted list of affected job IDs
  }>;
}

/**
 * Topologically sort job dependencies.
 * Returns jobs in execution order (dependencies before dependents).
 * Throws if the graph is not acyclic.
 */
export function topologicalSort(jobs: JobDependency[]): string[] {
  const jobMap = new Map(jobs.map((j) => [j.jobId, j]));
  const visited = new Set<string>();
  const recursionStack = new Set<string>();
  const sorted: string[] = [];

  function visit(jobId: string, path: string[] = []): void {
    if (visited.has(jobId)) {
      return;
    }

    if (recursionStack.has(jobId)) {
      // Cycle detected
      const cycleStart = path.indexOf(jobId);
      const cycle = [...path.slice(cycleStart), jobId];
      throw new Error(`Cycle detected: ${cycle.join(" -> ")}`);
    }

    recursionStack.add(jobId);
    const job = jobMap.get(jobId);

    if (job) {
      for (const dep of job.dependsOn) {
        visit(dep, [...path, jobId]);
      }
    }

    recursionStack.delete(jobId);
    visited.add(jobId);
    sorted.push(jobId);
  }

  for (const job of jobs) {
    visit(job.jobId);
  }

  return sorted.reverse();
}

/**
 * Validate a job dependency graph deterministically.
 * Returns a comprehensive validation result with all detected issues.
 * Errors are reported with stable ordering.
 */
export function validateDependencyGraph(jobs: JobDependency[]): DependencyValidationResult {
  const result: DependencyValidationResult = {
    valid: true,
    cycles: [],
    selfDependencies: [],
    missingPredecessors: [],
    errors: []
  };

  const jobIds = new Set(jobs.map((j) => j.jobId));
  const jobMap = new Map(jobs.map((j) => [j.jobId, j]));

  // 1. Detect self-dependencies
  for (const job of jobs) {
    if (job.dependsOn.includes(job.jobId)) {
      result.selfDependencies.push(job.jobId);
      result.valid = false;
    }
  }

  // 2. Detect missing predecessors
  for (const job of jobs) {
    for (const dep of job.dependsOn) {
      if (!jobIds.has(dep)) {
        result.missingPredecessors.push(job.jobId);
        result.valid = false;
        break;
      }
    }
  }

  // 3. Detect cycles using topological sort
  try {
    topologicalSort(jobs);
  } catch (error) {
    // Cycle detected
    result.valid = false;
    // Extract cycle information from error message
    const errorMessage = (error as Error).message;
    const cycleMatch = errorMessage.match(/Cycle detected: (.+)/);
    if (cycleMatch) {
      const cycle = cycleMatch[1].split(" -> ");
      result.cycles.push(cycle);
    }
  }

  // 4. Compile errors with stable ordering
  if (result.selfDependencies.length > 0) {
    result.errors.push({
      code: "SELF_DEPENDENCY",
      message: "Job depends on itself",
      jobIds: [...result.selfDependencies].sort()
    });
  }

  if (result.missingPredecessors.length > 0) {
    result.errors.push({
      code: "MISSING_PREDECESSOR",
      message: "Job depends on non-existent predecessor",
      jobIds: [...result.missingPredecessors].sort()
    });
  }

  if (result.cycles.length > 0) {
    result.errors.push({
      code: "CIRCULAR_DEPENDENCY",
      message: "Circular dependency detected",
      jobIds: result.cycles.flatMap((c) => c).filter((v, i, a) => a.indexOf(v) === i).sort()
    });
  }

  return result;
}

/**
 * Check for persisted jobs blocked by missing predecessors.
 * This detects stale or orphaned jobs that would block dependent jobs forever.
 */
export async function detectBlockedJobs(logger: Logger) {
  const prisma = getPrismaClient();

  // This is a placeholder implementation.
  // In practice, this would query the job queue and database
  // to find jobs that depend on missing predecessors.

  logger.debug("Scanning for blocked jobs with missing predecessors");

  // Query logic would go here:
  // 1. Find all jobs with dependency metadata
  // 2. For each job, verify its predecessors exist
  // 3. Surface blocked jobs without executing them

  return {
    blockedJobs: [] as Array<{
      jobId: string;
      missingPredecessors: string[];
    }>
  };
}

/**
 * Emit bounded diagnostics for the dependency graph.
 * Caps the number of reported nodes and never emits unbounded job IDs as labels.
 */
export function emitDependencyDiagnostics(
  validation: DependencyValidationResult,
  maxNodes = 100
) {
  const diagnostics = {
    isValid: validation.valid,
    totalErrors: validation.errors.length,
    errorsByCode: {} as Record<string, number>,
    sampleNodes: [] as Array<{
      code: string;
      count: number;
      nodeHash?: string; // Safe hash instead of full ID
    }>
  };

  // Count errors by code
  for (const error of validation.errors) {
    diagnostics.errorsByCode[error.code] = (diagnostics.errorsByCode[error.code] ?? 0) + 1;
  }

  // Sample problematic nodes without exposing full IDs
  const allProblematicNodes = [
    ...validation.selfDependencies,
    ...validation.missingPredecessors,
    ...validation.cycles.flatMap((c) => c)
  ];

  const uniqueProblematicNodes = Array.from(new Set(allProblematicNodes))
    .slice(0, maxNodes);

  diagnostics.sampleNodes = uniqueProblematicNodes.map((nodeId) => ({
    code: validation.errors.find((e) => e.jobIds.includes(nodeId))?.code ?? "UNKNOWN",
    count: 1,
    nodeHash: hashJobId(nodeId).slice(0, 8) // 8-char truncated hash
  }));

  return diagnostics;
}

/**
 * Simple hash function for job IDs (for safe diagnostics).
 */
function hashJobId(jobId: string): string {
  let hash = 0;
  for (let i = 0; i < jobId.length; i++) {
    const char = jobId.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash).toString(16).padStart(8, "0");
}

/**
 * Utility to build dependency metadata for job enqueueing.
 * This is added to job data before persistence.
 */
export function buildDependencyMetadata(dependsOn: string[]) {
  return {
    dependsOn: dependsOn.sort(), // Stable ordering
    validatedAt: new Date().toISOString()
  };
}

