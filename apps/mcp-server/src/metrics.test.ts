import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBudgetManager } from "@lumenbazaar/buyer-sdk";
import { LumenError, McpResponseArtifactStore } from "@lumenbazaar/shared";
import { testAssetContractId, testPaymentPayload } from "@lumenbazaar/testkit";

import { BackendClient } from "./client.js";
import {
  BackendError,
  CapabilityUnavailableError,
  ConcurrencyLimitError,
  NotFoundError,
  PermissionError,
  ValidationError
} from "./errors.js";
import {
  classifyToolError,
  createMcpMetricsService,
  KNOWN_MCP_TOOLS,
  normalizeMcpToolLabel,
  type McpToolOutcome
} from "./metrics.js";
import { McpPaymentToolService } from "./paymentTools.js";
import { createMcpServer } from "./server.js";

type RegisteredHandler = (
  request: { method: string; params: { name: string; arguments?: Record<string, unknown> } },
  extra?: { signal?: AbortSignal; sessionId?: string; authInfo?: { clientId?: string } }
) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

function getCallToolHandler(server: ReturnType<typeof createMcpServer>): RegisteredHandler {
  const handlers = (
    server as unknown as {
      _requestHandlers: Map<string, RegisteredHandler>;
    }
  )._requestHandlers;
  const handler = handlers.get(CallToolRequestSchema.shape.method.value);
  if (handler === undefined) {
    throw new Error("CallTool handler was not registered");
  }
  return handler;
}

function sampleResource() {
  return {
    id: "res_secret_id_999",
    name: "Paid Weather API",
    description: "Testnet weather",
    type: "http",
    url: "https://seller.example/weather",
    inputSchema: {},
    outputSchema: {},
    paymentTerms: {
      scheme: "exact" as const,
      network: "stellar:testnet" as const,
      asset: testAssetContractId,
      amount: "500000",
      payTo: "GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVVNRYANMDW2G3QOF2VCR4DQSQE",
      maxTimeoutSeconds: 60,
      extra: { assetCode: "USDC" }
    }
  };
}

describe("MCP tool metrics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes unknown tool names to 'unknown' and classifies every error class distinctly", () => {
    expect(normalizeMcpToolLabel("search_paid_resources")).toBe("search_paid_resources");
    expect(normalizeMcpToolLabel("res_123_GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVV")).toBe("unknown");

    expect(classifyToolError(new ValidationError("bad input"))).toBe("validation");
    expect(classifyToolError(new NotFoundError("missing"))).toBe("validation");
    expect(classifyToolError(new ConcurrencyLimitError("client"))).toBe("validation");
    expect(classifyToolError(new PermissionError("budget cap"))).toBe("payment");
    expect(classifyToolError(new LumenError("SELLER_SUSPENDED", 403, "suspended"))).toBe("payment");
    expect(classifyToolError(new BackendError("upstream 502", { status: 502 }))).toBe("upstream");
    expect(classifyToolError(new BackendError("timed out", { timedOut: true }))).toBe("timeout");
    expect(classifyToolError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe(
      "timeout"
    );
    expect(
      classifyToolError(
        Object.assign(new Error("Tool call cancelled."), { name: "ToolCancelledError" })
      )
    ).toBe("cancelled");
    expect(classifyToolError(new CapabilityUnavailableError())).toBe("unavailable");
    expect(classifyToolError(new Error("unexpected null deref"))).toBe("internal");
  });

  it("records deterministic duration, outcome counters, and idempotent in-flight gauge updates", async () => {
    let clockNs = 1_000_000_000n;
    const metrics = createMcpMetricsService(() => clockNs);

    const timer = metrics.startTool("inspect_resource");
    const during = await metrics.collect();
    expect(during).toContain('lumenbazaar_mcp_tool_in_flight{tool="inspect_resource"} 1');

    clockNs += 150_000_000n; // 0.15s
    timer.finish("success");
    // Second finish must be a no-op so in-flight cannot go negative or double-count.
    timer.finish("internal");

    const after = await metrics.collect();
    expect(after).toContain('lumenbazaar_mcp_tool_in_flight{tool="inspect_resource"} 0');
    expect(after).toContain(
      'lumenbazaar_mcp_tool_calls_total{tool="inspect_resource",result="success"} 1'
    );
    expect(after).toContain(
      'lumenbazaar_mcp_tool_duration_seconds_count{tool="inspect_resource",outcome="success"} 1'
    );
    expect(after).toContain(
      'lumenbazaar_mcp_tool_duration_seconds_sum{tool="inspect_resource",outcome="success"} 0.15'
    );
  });

  it("emits duration, outcome, and in-flight metrics for every registered tool without leaking PII", async () => {
    const backend = new BackendClient("https://api.example.test");
    vi.spyOn(backend, "listNetworks").mockResolvedValue([
      { id: "stellar:testnet", name: "Stellar Testnet", chain: "stellar" }
    ]);
    vi.spyOn(backend, "searchResources").mockResolvedValue({
      resources: [sampleResource()]
    });
    vi.spyOn(backend, "getResource").mockResolvedValue(sampleResource());
    vi.spyOn(backend, "getReceipt").mockResolvedValue({
      id: "rcpt_sensitive_42",
      status: "settled",
      network: "stellar:testnet",
      asset: "USDC",
      amount: "500000"
    });

    const paymentTools = new McpPaymentToolService({ client: backend });
    vi.spyOn(paymentTools, "callPaidResource").mockResolvedValue({
      response: { status: 200, body: { secretPromptReply: "PAID_PAYLOAD_DO_NOT_LEAK" } },
      verification: { isValid: true },
      settlement: {
        success: true,
        network: "stellar:testnet",
        amount: "500000",
        payer: "GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVVNRYANMDW2G3QOF2VCR4DQSQE",
        transaction: "tx_hash_sensitive_777"
      },
      budget: paymentTools.inspectBudget()
    } as Awaited<ReturnType<McpPaymentToolService["callPaidResource"]>>);

    const artifactStore = new McpResponseArtifactStore({
      maxBytes: 1024 * 64,
      ttlMs: 60_000,
      maxEntries: 10
    });
    const artifactId = artifactStore.store({
      tool: "search_paid_resources",
      originalBytes: 128,
      omitted: [{ path: "resources[0]", kind: "array-item", value: { id: "item_1" } }]
    });
    if (artifactId === null) {
      throw new Error("Expected artifactId to be stored");
    }

    const metrics = createMcpMetricsService();
    const server = createMcpServer({
      client: backend,
      paymentTools,
      artifactStore,
      metrics,
      capabilityProvider: async () => ({ backend: true, exact: true })
    });
    const callTool = getCallToolHandler(server);

    const invocations: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "list_supported_networks", arguments: {} },
      { name: "search_paid_resources", arguments: { query: "PROMPT_SECRET_QUERY_XYZ" } },
      { name: "inspect_resource", arguments: { resourceId: "res_secret_id_999" } },
      { name: "prepare_payment", arguments: { resourceId: "res_secret_id_999" } },
      {
        name: "call_paid_resource",
        arguments: {
          resourceId: "res_secret_id_999",
          paymentPayload: testPaymentPayload
        }
      },
      { name: "get_payment_receipt", arguments: { receiptId: "rcpt_sensitive_42" } },
      { name: "inspect_budget", arguments: {} },
      {
        name: "get_response_artifact",
        arguments: { artifactId, offset: 0, limit: 1 }
      }
    ];

    for (const call of invocations) {
      const res = await callTool({ method: "tools/call", params: call });
      expect(res.isError, `expected ${call.name} to succeed`).not.toBe(true);
    }

    const output = await metrics.collect();
    for (const tool of KNOWN_MCP_TOOLS) {
      expect(output).toContain(
        `lumenbazaar_mcp_tool_calls_total{tool="${tool}",result="success"} 1`
      );
      expect(output).toContain(
        `lumenbazaar_mcp_tool_duration_seconds_count{tool="${tool}",outcome="success"} 1`
      );
      expect(output).toContain(`lumenbazaar_mcp_tool_in_flight{tool="${tool}"} 0`);
    }

    // Privacy & cardinality assertions: no IDs, wallet addresses, queries, or payloads in /metrics.
    expect(output).not.toContain("res_secret_id_999");
    expect(output).not.toContain("rcpt_sensitive_42");
    expect(output).not.toContain("PROMPT_SECRET_QUERY_XYZ");
    expect(output).not.toContain("PAID_PAYLOAD_DO_NOT_LEAK");
    expect(output).not.toContain("GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVVNRYANMDW2G3QOF2VCR4DQSQE");
    expect(output).not.toContain("tx_hash_sensitive_777");
  });

  it("separates validation, payment, upstream, timeout, cancelled, unavailable, and internal outcomes", async () => {
    const backend = new BackendClient("https://api.example.test");
    let capabilities = { backend: true, exact: true };
    const metrics = createMcpMetricsService();

    const paymentTools = new McpPaymentToolService({
      client: backend,
      budgetManager: createBudgetManager({
        assetCode: "USDC",
        maxAmountPerCall: "0.01",
        maxTotalSpent: "1",
        network: "stellar:testnet"
      })
    });

    const server = createMcpServer({
      client: backend,
      paymentTools,
      metrics,
      capabilityProvider: async () => capabilities
    });
    const callTool = getCallToolHandler(server);

    // 1. validation (unknown tool collapses to tool="unknown")
    const unknownRes = await callTool({
      method: "tools/call",
      params: { name: "attacker_GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVV", arguments: {} }
    });
    expect(unknownRes.isError).toBe(true);

    // 2. validation (schema error on known tool)
    const badArgsRes = await callTool({
      method: "tools/call",
      params: { name: "search_paid_resources", arguments: { unexpected: true } }
    });
    expect(badArgsRes.isError).toBe(true);

    // 3. payment (budget exceeded in prepare_payment)
    vi.spyOn(backend, "getResource").mockResolvedValueOnce(sampleResource());
    const paymentRes = await callTool({
      method: "tools/call",
      params: { name: "prepare_payment", arguments: { resourceId: "res_secret_id_999" } }
    });
    expect(paymentRes.isError).toBe(true);

    // 4. upstream (BackendError 502)
    vi.spyOn(backend, "listNetworks").mockRejectedValueOnce(
      new BackendError("Backend request failed.", { status: 502 })
    );
    const upstreamRes = await callTool({
      method: "tools/call",
      params: { name: "list_supported_networks", arguments: {} }
    });
    expect(upstreamRes.isError).toBe(true);

    // 5. timeout (BackendError with timedOut: true)
    vi.spyOn(backend, "getResource").mockRejectedValueOnce(
      new BackendError("Backend request timed out.", { timedOut: true })
    );
    const timeoutRes = await callTool({
      method: "tools/call",
      params: { name: "inspect_resource", arguments: { resourceId: "res_secret_id_999" } }
    });
    expect(timeoutRes.isError).toBe(true);

    // 6. cancelled (AbortSignal aborted while call is in flight)
    let releasePending: () => void = () => {};
    vi.spyOn(backend, "listNetworks").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePending = () => resolve([]);
        })
    );
    const controller = new AbortController();
    const pendingCall = callTool(
      { method: "tools/call", params: { name: "list_supported_networks", arguments: {} } },
      { signal: controller.signal }
    );
    // Allow handler to enter dispatchTool and increment in-flight gauge.
    await Promise.resolve();
    await Promise.resolve();
    const inFlightSnapshot = await metrics.collect();
    expect(inFlightSnapshot).toContain(
      'lumenbazaar_mcp_tool_in_flight{tool="list_supported_networks"} 1'
    );

    controller.abort();
    const cancelledRes = await pendingCall;
    releasePending();
    expect(cancelledRes.isError).toBe(true);

    // 7. unavailable
    capabilities = { backend: true, exact: false };
    const unavailableRes = await callTool({
      method: "tools/call",
      params: { name: "call_paid_resource", arguments: {} }
    });
    expect(unavailableRes.isError).toBe(true);

    // 8. internal
    capabilities = { backend: true, exact: true };
    vi.spyOn(backend, "listNetworks").mockRejectedValueOnce(new Error("boom"));
    const internalRes = await callTool({
      method: "tools/call",
      params: { name: "list_supported_networks", arguments: {} }
    });
    expect(internalRes.isError).toBe(true);

    const output = await metrics.collect();
    const expectedCounters: Array<[string, McpToolOutcome]> = [
      ["unknown", "validation"],
      ["search_paid_resources", "validation"],
      ["prepare_payment", "payment"],
      ["list_supported_networks", "upstream"],
      ["inspect_resource", "timeout"],
      ["list_supported_networks", "cancelled"],
      ["call_paid_resource", "unavailable"],
      ["list_supported_networks", "internal"]
    ];

    for (const [tool, outcome] of expectedCounters) {
      expect(output).toContain(
        `lumenbazaar_mcp_tool_calls_total{tool="${tool}",result="${outcome}"} 1`
      );
      expect(output).toContain(
        `lumenbazaar_mcp_tool_duration_seconds_count{tool="${tool}",outcome="${outcome}"} 1`
      );
      expect(output).toContain(`lumenbazaar_mcp_tool_in_flight{tool="${tool}"} 0`);
    }
    expect(output).not.toContain("attacker_GBZXN7PIRZGNMHGAIQW7QEJWW36L5CVV");
  });
});
