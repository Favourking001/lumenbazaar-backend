/**
 * Search Result Freshness Policy
 *
 * This module enforces maximum search result staleness based on server-time
 * comparisons and index metadata, ensuring search responses explicitly indicate
 * when results may be outdated or when rebuilding is in progress.
 */

export type FreshnessStatus = "fresh" | "stale" | "rebuilding" | "unknown";

export type FreshnessMetadata = {
  status: FreshnessStatus;
  /** Age of the index in milliseconds, or undefined if unknown */
  ageMs?: number;
  /** Reason why results are not fresh, if applicable */
  reason?: string;
};

export interface SearchFreshnessChecker {
  /**
   * Check if search documents are fresh based on their completion time
   * and the configured freshness policy.
   *
   * @param completionTime - Server timestamp when the index was completed (ISO 8601)
   * @param maxAgeMs - Maximum acceptable age in milliseconds
   * @param now - Current server time (defaults to Date.now())
   * @returns Freshness metadata with status and age information
   */
  checkFreshness(
    completionTime: string | null,
    maxAgeMs: number,
    now?: Date
  ): FreshnessMetadata;
}

export class DefaultSearchFreshnessChecker implements SearchFreshnessChecker {
  checkFreshness(
    completionTime: string | null,
    maxAgeMs: number,
    now: Date = new Date()
  ): FreshnessMetadata {
    // Unknown state: no completion time recorded
    if (completionTime === null) {
      return {
        status: "unknown",
        reason: "Index completion time not recorded"
      };
    }

    try {
      const completedAt = new Date(completionTime).getTime();
      const currentTime = now.getTime();
      const ageMs = currentTime - completedAt;

      // Rebuilding state: negative age indicates clock skew or in-progress indexing
      if (ageMs < 0) {
        return {
          status: "rebuilding",
          ageMs: 0,
          reason: "Index completion time is in the future (indexing in progress or clock skew)"
        };
      }

      // Stale state: exceeded maximum age
      if (ageMs > maxAgeMs) {
        return {
          status: "stale",
          ageMs,
          reason: `Index age (${ageMs}ms) exceeds maximum (${maxAgeMs}ms)`
        };
      }

      // Fresh state: within acceptable age
      return {
        status: "fresh",
        ageMs
      };
    } catch {
      // Invalid timestamp format
      return {
        status: "unknown",
        reason: "Invalid completion time format"
      };
    }
  }
}
