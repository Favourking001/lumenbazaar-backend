# MCP Tool Latency and Error Metrics

The MCP server exposes Prometheus metrics on `/metrics` via `createMcpMetricsService` (`apps/mcp-server/src/metrics.ts`) to measure per-tool latency, execution outcomes, and concurrency without recording prompts, credentials, paid payloads, or high-cardinality identifiers.

## Exported Tool Metrics

| Metric                                  | Type      | Labels            | Purpose                                                                                                                                                 |
| --------------------------------------- | --------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lumenbazaar_mcp_tool_calls_total`      | Counter   | `tool`, `result`  | Total tool invocations by stable registered tool name and bounded outcome.                                                                              |
| `lumenbazaar_mcp_tool_duration_seconds` | Histogram | `tool`, `outcome` | End-to-end tool execution latency in seconds (`[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]`).                                         |
| `lumenbazaar_mcp_tool_in_flight`        | Gauge     | `tool`            | Currently executing tool calls per registered tool name. Always decremented in a one-shot completion guard on success, error, cancellation, or timeout. |

HTTP transport requests continue to be tracked separately by `lumenbazaar_mcp_http_requests_total{route,result}`.

## Bounded Label Cardinality

Every label value is drawn from a fixed allowlist:

- **`tool` (9 values max):**
  - `call_paid_resource`
  - `get_payment_receipt`
  - `get_response_artifact`
  - `inspect_budget`
  - `inspect_resource`
  - `list_supported_networks`
  - `prepare_payment`
  - `search_paid_resources`
  - `unknown` (any unregistered or attacker-supplied tool name collapses to `unknown`)
- **`outcome` / `result` (8 values max):**
  - `success`: tool completed and passed output schema and response-budget checks
  - `validation`: unknown tool name, invalid arguments/output schema (`ZodError` / `ValidationError`), `NotFoundError`, `ResponseTooLargeError`, or `ConcurrencyLimitError`
  - `payment`: budget cap exceeded, catalog URL mismatch (`PermissionError`), suspended seller (`SELLER_SUSPENDED`), unsupported payment terms, or x402 verification/settlement/`402` failure
  - `upstream`: backend API or paid upstream HTTP/network failure (`BackendError` / 5xx / transport error)
  - `timeout`: backend or paid upstream request timed out (`AbortSignal.timeout`, `TimeoutError`, `ETIMEDOUT`, etc.)
  - `cancelled`: caller aborted or cancelled the request signal (`AbortSignal` / `ToolCancelledError`)
  - `unavailable`: tool capability is disabled (`CapabilityUnavailableError`)
  - `internal`: unexpected internal failure

Maximum time-series cardinality across tool metrics is strictly bounded (`9` tools × `8` outcomes), independent of traffic volume, number of sellers, or number of resources.

## Privacy Constraints

Metric labels and help strings **must never** contain:

- Prompt text, search queries, or arbitrary request arguments
- Resource IDs, receipt IDs, artifact IDs, or URLs
- Stellar public keys, wallet addresses, or transaction hashes
- Credentials, bearer tokens, API keys, seed phrases, or paid response payloads
- Client IDs, session IDs, or raw error messages

Error classification runs purely in memory inside `classifyToolError` (`apps/mcp-server/src/metrics.ts`) and `McpPaymentToolService` (`apps/mcp-server/src/paymentTools.ts`) and emits only the fixed outcome enum above.
