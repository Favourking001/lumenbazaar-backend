import { Counter, Gauge, Histogram, Registry } from "prom-client";
import { ZodError } from "zod";

import { LumenError } from "@lumenbazaar/shared";

import {
  BackendError,
  CapabilityUnavailableError,
  ConcurrencyLimitError,
  NotFoundError,
  PermissionError,
  ResponseTooLargeError,
  ValidationError
} from "./errors.js";

/**
 * Bounded per-tool execution outcomes.
 *
 * Every tool call terminates in exactly one of these low-cardinality outcomes:
 * - `success`: tool completed and passed output schema + response-budget checks
 * - `validation`: unknown tool, invalid arguments/output schema, not found,
 *   concurrency limit rejection, or response-budget refusal
 * - `payment`: budget cap, suspended seller, catalog URL mismatch, or x402
 *   payment verification / settlement / 402 failure
 * - `upstream`: backend API or paid upstream HTTP/network failure
 * - `timeout`: backend or paid upstream call timed out
 * - `cancelled`: caller aborted / cancelled the request signal
 * - `unavailable`: tool capability is currently disabled/unavailable
 * - `internal`: unexpected internal error
 */
export type McpToolOutcome =
  | "success"
  | "validation"
  | "payment"
  | "upstream"
  | "internal"
  | "cancelled"
  | "timeout"
  | "unavailable";

/**
 * Legacy-compatible union accepted by `recordTool`. Prefer `startTool` +
 * `McpToolOutcome` for all new instrumentation.
 */
export type McpToolResult = McpToolOutcome | "error";

export type McpToolMetricTimer = {
  finish: (outcome: McpToolOutcome) => void;
};

export type McpMetricsService = {
  collect: () => Promise<string>;
  recordHttp: (route: string, result: "accepted" | "rejected" | "rate_limited") => void;
  recordTool: (tool: string, result: McpToolResult, durationSeconds?: number) => void;
  startTool: (tool: string) => McpToolMetricTimer;
};

const knownRoutes = ["health", "mcp", "metrics", "ready", "schema", "version", "capabilities"] as const;
export const KNOWN_MCP_TOOLS = [
  "call_paid_resource",
  "get_payment_receipt",
  "get_response_artifact",
  "inspect_budget",
  "inspect_resource",
  "list_supported_networks",
  "prepare_payment",
  "search_paid_resources"
] as const;

const knownToolsSet = new Set<string>(KNOWN_MCP_TOOLS);
const knownRoutesSet = new Set<string>(knownRoutes);

const TOOL_DURATION_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

const METRIC_OUTCOME_SYMBOL = Symbol.for("lumenbazaar.mcp.metricOutcome");

/**
 * Attach a bounded `McpToolOutcome` hint to an existing Error instance without
 * altering its message, code, or redaction behavior.
 */
export function tagToolErrorOutcome<T>(error: T, outcome: Exclude<McpToolOutcome, "success">): T {
  if (typeof error === "object" && error !== null) {
    Object.defineProperty(error, METRIC_OUTCOME_SYMBOL, {
      value: outcome,
      enumerable: false,
      configurable: true
    });
  }
  return error;
}

function readTaggedOutcome(error: unknown): McpToolOutcome | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const value = (error as Record<PropertyKey, unknown>)[METRIC_OUTCOME_SYMBOL];
  if (
    value === "validation" ||
    value === "payment" ||
    value === "upstream" ||
    value === "internal" ||
    value === "cancelled" ||
    value === "timeout" ||
    value === "unavailable"
  ) {
    return value;
  }
  return undefined;
}

export function normalizeMcpToolLabel(tool: string): string {
  return knownToolsSet.has(tool) ? tool : "unknown";
}

export function isTimeoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    details?: Record<string, unknown>;
    cause?: unknown;
  };
  if (err.details?.timedOut === true) {
    return true;
  }
  if (err.name === "TimeoutError") {
    return true;
  }
  if (
    err.code === "ETIMEDOUT" ||
    err.code === "UND_ERR_CONNECT_TIMEOUT" ||
    err.code === "UND_ERR_HEADERS_TIMEOUT" ||
    err.code === "UND_ERR_BODY_TIMEOUT" ||
    err.code === "REQUEST_TIMEOUT" ||
    err.code === "GATEWAY_TIMEOUT"
  ) {
    return true;
  }
  if (typeof err.message === "string" && /\b(timed?\s*out|timeout)\b/iu.test(err.message)) {
    return true;
  }
  if (err.cause !== undefined && err.cause !== error) {
    return isTimeoutError(err.cause);
  }
  return false;
}

export function isCancellationError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (err.name === "ToolCancelledError" || err.name === "AbortError") {
    return true;
  }
  if (err.code === "CANCELLED" || err.code === "ABORT_ERR") {
    return true;
  }
  if (err.message === "Tool call cancelled.") {
    return true;
  }
  if (err.cause !== undefined && err.cause !== error) {
    return isCancellationError(err.cause);
  }
  return false;
}

/**
 * Classify a thrown tool error into a bounded, privacy-safe `McpToolOutcome`.
 */
export function classifyToolError(error: unknown): Exclude<McpToolOutcome, "success"> {
  const tagged = readTaggedOutcome(error);
  if (tagged !== undefined && tagged !== "success") {
    return tagged;
  }

  if (error instanceof CapabilityUnavailableError) {
    return "unavailable";
  }

  if (isCancellationError(error)) {
    return "cancelled";
  }

  if (isTimeoutError(error)) {
    return "timeout";
  }

  if (
    error instanceof ValidationError ||
    error instanceof ZodError ||
    error instanceof NotFoundError ||
    error instanceof ResponseTooLargeError ||
    error instanceof ConcurrencyLimitError
  ) {
    return "validation";
  }

  if (error instanceof PermissionError) {
    return "payment";
  }

  if (error instanceof LumenError) {
    const code = error.code.toUpperCase();
    if (code.includes("TIMEOUT")) {
      return "timeout";
    }
    if (
      code.includes("PAYMENT") ||
      code.includes("BUDGET") ||
      code.includes("INSUFFICIENT") ||
      code.includes("SELLER_SUSPENDED") ||
      code.includes("SETTLEMENT") ||
      code.includes("X402")
    ) {
      return "payment";
    }
    if (code.includes("INVALID") || code.includes("VALIDATION") || code.includes("NOT_FOUND")) {
      return "validation";
    }
    if (code.includes("UPSTREAM") || code.includes("UNAVAILABLE") || code.includes("NETWORK")) {
      return "upstream";
    }
    return "internal";
  }

  if (error instanceof BackendError) {
    return "upstream";
  }

  return "internal";
}

export function createMcpMetricsService(
  nowNs: () => bigint = () => process.hrtime.bigint()
): McpMetricsService {
  const registry = new Registry();
  const httpRequests = new Counter({
    name: "lumenbazaar_mcp_http_requests_total",
    help: "MCP HTTP requests by bounded route and result.",
    labelNames: ["route", "result"] as const,
    registers: [registry]
  });
  const toolCalls = new Counter({
    name: "lumenbazaar_mcp_tool_calls_total",
    help: "MCP tool calls by registered tool and bounded outcome.",
    labelNames: ["tool", "result"] as const,
    registers: [registry]
  });
  const toolDurationSeconds = new Histogram({
    name: "lumenbazaar_mcp_tool_duration_seconds",
    help: "MCP tool execution duration in seconds by registered tool and bounded outcome.",
    labelNames: ["tool", "outcome"] as const,
    buckets: TOOL_DURATION_BUCKETS_SECONDS,
    registers: [registry]
  });
  const toolInFlight = new Gauge({
    name: "lumenbazaar_mcp_tool_in_flight",
    help: "Number of MCP tool calls currently in flight by registered tool.",
    labelNames: ["tool"] as const,
    registers: [registry]
  });

  const recordTool = (tool: string, result: McpToolResult, durationSeconds?: number) => {
    const boundedTool = normalizeMcpToolLabel(tool);
    toolCalls.inc({ tool: boundedTool, result });
    if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds >= 0) {
      const outcome: McpToolOutcome = result === "error" ? "internal" : result;
      toolDurationSeconds.observe({ tool: boundedTool, outcome }, durationSeconds);
    }
  };

  return {
    collect: async () => registry.metrics(),
    recordHttp(route, result) {
      httpRequests.inc({ route: knownRoutesSet.has(route) ? route : "unknown", result });
    },
    recordTool,
    startTool(tool) {
      const boundedTool = normalizeMcpToolLabel(tool);
      const startedAt = nowNs();
      toolInFlight.inc({ tool: boundedTool });
      let finished = false;
      return {
        finish(outcome) {
          if (finished) return;
          finished = true;
          toolInFlight.dec({ tool: boundedTool });
          const elapsedNs = nowNs() - startedAt;
          const elapsedSeconds = elapsedNs > 0n ? Number(elapsedNs) / 1e9 : 0;
          recordTool(boundedTool, outcome, elapsedSeconds);
        }
      };
    }
  };
}

export function mcpMetricRoute(path: string | null, mcpPath: string) {
  if (path === mcpPath) return "mcp";
  const route = path?.slice(1) ?? "unknown";
  return knownRoutesSet.has(route) ? route : "unknown";
}
