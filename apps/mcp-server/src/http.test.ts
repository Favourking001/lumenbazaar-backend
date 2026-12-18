import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { describe, expect, it } from "vitest";

import {
  applyCorsHeaders,
  handleMcpHttpRequest,
  McpHttpRequestGuard,
  parseCorsAllowedOrigins,
  parseMcpRequestPath,
  resolveCorsOrigin,
  startMcpHttpServer
} from "./http.js";

describe("MCP HTTP server", () => {
  it("exposes a deployment health endpoint", async () => {
    const server = await startMcpHttpServer({ host: "127.0.0.1", port: 0 });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: {
          traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
        }
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("traceparent")).toMatch(
        /^00-0123456789abcdef0123456789abcdef-[0-9a-f]{16}-01$/
      );
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        app: "mcp-server",
        transport: "streamable-http"
      });
      const metrics = await fetch(`http://127.0.0.1:${server.port}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain(
        'lumenbazaar_mcp_http_requests_total{route="health",result="accepted"} 1'
      );
    } finally {
      await server.close();
    }
  });

  it("routes only the configured MCP path to the transport", async () => {
    let handled = 0;
    const transport = {
      async close() {},
      async handleRequest(_request: IncomingMessage, response: ServerResponse) {
        handled += 1;
        response.writeHead(202, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
      }
    };
    const server = createServer((request, response) => {
      handleMcpHttpRequest(request, response, transport, "/agent").catch((error) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: String(error) }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
      const missing = await fetch(`http://127.0.0.1:${port}/mcp`);
      const routed = await fetch(`http://127.0.0.1:${port}/agent`);

      expect(missing.status).toBe(404);
      expect(routed.status).toBe(202);
      expect(handled).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    }
  });

  it("rejects absolute, protocol-relative, and malformed request targets", () => {
    expect(parseMcpRequestPath("/mcp?session=one")).toBe("/mcp");
    expect(parseMcpRequestPath("https://attacker.example/mcp")).toBeNull();
    expect(parseMcpRequestPath("//attacker.example/mcp")).toBeNull();
    expect(parseMcpRequestPath("/\\attacker.example/mcp")).toBeNull();
    expect(parseMcpRequestPath("/mcp\u0000suffix")).toBeNull();
  });

  it("does not expose OAuth metadata or redirect unmatched paths", async () => {
    const server = await startMcpHttpServer({ host: "127.0.0.1", port: 0 });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/.well-known/oauth-authorization-server`,
        { redirect: "manual" }
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
      await expect(response.json()).resolves.toEqual({ ok: false, error: "not_found" });
    } finally {
      await server.close();
    }
  });

  it("reports backend readiness, version, and capability-filtered schemas", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: true, exact: false })
    });

    try {
      const ready = await fetch(`http://127.0.0.1:${server.port}/ready`);
      const version = await fetch(`http://127.0.0.1:${server.port}/version`);
      const schema = await fetch(`http://127.0.0.1:${server.port}/schema`);

      expect(ready.status).toBe(200);
      await expect(ready.json()).resolves.toMatchObject({
        ok: true,
        capabilities: { backend: true, exact: false }
      });
      await expect(version.json()).resolves.toMatchObject({
        app: "mcp-server",
        version: "0.1.0",
        commit: expect.any(String)
      });
      const schemaBody = (await schema.json()) as { tools: Array<{ name: string }> };
      expect(schemaBody.tools.map((tool) => tool.name)).toContain("search_paid_resources");
      expect(schemaBody.tools.map((tool) => tool.name)).not.toContain("call_paid_resource");
    } finally {
      await server.close();
    }
  });

  it("fails readiness closed when the backend is unavailable", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: false, exact: false })
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/ready`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({ ok: false });
    } finally {
      await server.close();
    }
  });

  it("limits abusive request rates and oversized bodies", async () => {
    const rateLimited = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      requestGuard: new McpHttpRequestGuard(1, 60_000, 1024)
    });
    try {
      expect((await fetch(`http://127.0.0.1:${rateLimited.port}/health`)).status).toBe(200);
      const second = await fetch(`http://127.0.0.1:${rateLimited.port}/health`);
      expect(second.status).toBe(429);
      expect(second.headers.get("retry-after")).toBeTruthy();
    } finally {
      await rateLimited.close();
    }

    const sizeLimited = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      requestGuard: new McpHttpRequestGuard(10, 60_000, 8)
    });
    try {
      const response = await fetch(`http://127.0.0.1:${sizeLimited.port}/mcp`, {
        method: "POST",
        body: "payload too large"
      });
      expect(response.status).toBe(413);
    } finally {
      await sizeLimited.close();
    }
  });

  it("exposes a versioned capability discovery endpoint", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: true, exact: true })
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/capabilities`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("etag")).toBeTruthy();
      expect(response.headers.get("last-modified")).toBeTruthy();
      expect(response.headers.get("cache-control")).toMatch(/public/);

      const body = (await response.json()) as {
        schemaVersion: number;
        protocolVersion: string;
        server: { name: string; version: string; commit: string };
        capabilities: { tools: Record<string, unknown> };
        tools: Array<{
          name: string;
          paymentRequired: boolean;
          paymentRequirements: { scheme: string; networks: string[] } | null;
          capability: string;
        }>;
        limits: {
          request: { maxBodyBytes: number };
          rateLimit: { limit: number; windowMs: number };
          concurrency: { perClient: number; global: number };
          response: { defaultBudgetBytes: number; budgets: Record<string, number> };
        };
      };

      expect(body.schemaVersion).toBe(1);
      expect(body.protocolVersion).toBe("2025-06-18");
      expect(body.server.name).toBe("lumenbazaar-backend");
      expect(body.server.version).toBe("0.1.0");
      expect(body.capabilities.tools).toEqual({});

      // Deterministic ordering by name
      const names = body.tools.map((tool) => tool.name);
      expect(names).toEqual([...names].sort());

      // All registered backend+exact+local tools are present
      expect(names).toEqual(
        expect.arrayContaining([
          "list_supported_networks",
          "search_paid_resources",
          "inspect_resource",
          "prepare_payment",
          "call_paid_resource",
          "get_payment_receipt",
          "inspect_budget",
          "get_response_artifact"
        ])
      );

      // Payment requirements only for exact-payment tools
      const preparePayment = body.tools.find((tool) => tool.name === "prepare_payment");
      expect(preparePayment?.paymentRequired).toBe(true);
      expect(preparePayment?.paymentRequirements).toMatchObject({
        scheme: "exact",
        networks: ["stellar:testnet", "stellar:pubnet"]
      });
      const listNetworks = body.tools.find((tool) => tool.name === "list_supported_networks");
      expect(listNetworks?.paymentRequired).toBe(false);
      expect(listNetworks?.paymentRequirements).toBeNull();

      // Every tool carries JSON schemas
      expect(body.tools.every((tool) => tool.inputSchema !== undefined)).toBe(true);
      expect(body.tools.every((tool) => tool.outputSchema !== undefined)).toBe(true);

      // Server limits are reported
      expect(body.limits.request.maxBodyBytes).toBe(1024 * 1024);
      expect(body.limits.rateLimit.limit).toBe(120);
      expect(body.limits.concurrency.perClient).toBe(5);
      expect(body.limits.concurrency.global).toBe(50);
      expect(body.limits.response.defaultBudgetBytes).toBeGreaterThan(0);

      // Every descriptor validates against the capability schema
      for (const tool of body.tools) {
        expect(tool.capability).toMatch(/^(backend|exact|local)$/);
      }
    } finally {
      await server.close();
    }
  });

  it("redacts unavailable exact-payment tools when exact capability is off", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: true, exact: false })
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/capabilities`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { tools: Array<{ name: string }> };
      const names = body.tools.map((tool) => tool.name);
      expect(names).toContain("search_paid_resources");
      expect(names).not.toContain("call_paid_resource");
      expect(names).not.toContain("prepare_payment");
    } finally {
      await server.close();
    }
  });

  it("supports conditional requests with ETag and Last-Modified", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: true, exact: true })
    });

    try {
      const first = await fetch(`http://127.0.0.1:${server.port}/capabilities`);
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag");
      const lastModified = first.headers.get("last-modified");
      expect(etag).toBeTruthy();
      expect(lastModified).toBeTruthy();

      // If-None-Match matching returns 304
      const conditional = await fetch(`http://127.0.0.1:${server.port}/capabilities`, {
        headers: { "if-none-match": etag! }
      });
      expect(conditional.status).toBe(304);
      expect(await conditional.text()).toBe("");

      // If-Modified-Since at/after last-modified returns 304
      const since = await fetch(`http://127.0.0.1:${server.port}/capabilities`, {
        headers: { "if-modified-since": lastModified! }
      });
      expect(since.status).toBe(304);

      // Non-matching ETag returns 200
      const mismatched = await fetch(`http://127.0.0.1:${server.port}/capabilities`, {
        headers: { "if-none-match": '"stale"' }
      });
      expect(mismatched.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("returns 405 for non-GET on /capabilities", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      capabilityProvider: async () => ({ backend: true, exact: true })
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/capabilities`, {
        method: "POST"
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    } finally {
      await server.close();
    }
  });

  it("uses forwarding headers only when trusted proxy mode is explicit", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      requestGuard: new McpHttpRequestGuard(1, 60_000, 1024, true)
    });
    try {
      const first = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { "x-forwarded-for": "203.0.113.10" }
      });
      const secondClient = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { "x-forwarded-for": "203.0.113.11" }
      });
      const repeated = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { "x-forwarded-for": "203.0.113.10" }
      });

      expect(first.status).toBe(200);
      expect(secondClient.status).toBe(200);
      expect(repeated.status).toBe(429);
    } finally {
      await server.close();
    }
  });
});

describe("CORS helpers", () => {
  describe("parseCorsAllowedOrigins", () => {
    it("returns an empty set for undefined", () => {
      expect(parseCorsAllowedOrigins(undefined).size).toBe(0);
    });

    it("returns an empty set for an empty string", () => {
      expect(parseCorsAllowedOrigins("").size).toBe(0);
    });

    it("parses a single origin", () => {
      const s = parseCorsAllowedOrigins("https://app.example.com");
      expect(s.has("https://app.example.com")).toBe(true);
    });

    it("parses multiple comma-separated origins and trims whitespace", () => {
      const s = parseCorsAllowedOrigins(
        "https://a.example.com , https://b.example.com"
      );
      expect(s.has("https://a.example.com")).toBe(true);
      expect(s.has("https://b.example.com")).toBe(true);
      expect(s.size).toBe(2);
    });

    it("passes through wildcard", () => {
      const s = parseCorsAllowedOrigins("*");
      expect(s.has("*")).toBe(true);
    });
  });

  describe("resolveCorsOrigin", () => {
    it("returns null when allowed set is empty", () => {
      expect(resolveCorsOrigin("https://app.example.com", new Set())).toBeNull();
    });

    it("returns * when the allowed set contains *", () => {
      expect(resolveCorsOrigin("https://app.example.com", new Set(["*"]))).toBe("*");
    });

    it("returns the origin when it is in the allowed set", () => {
      const allowed = new Set(["https://app.example.com"]);
      expect(resolveCorsOrigin("https://app.example.com", allowed)).toBe(
        "https://app.example.com"
      );
    });

    it("returns null when the origin is not in the allowed set", () => {
      const allowed = new Set(["https://app.example.com"]);
      expect(resolveCorsOrigin("https://attacker.example.com", allowed)).toBeNull();
    });

    it("returns null when the request has no origin header", () => {
      const allowed = new Set(["https://app.example.com"]);
      expect(resolveCorsOrigin(undefined, allowed)).toBeNull();
    });
  });
});

describe("CORS HTTP integration", () => {
  it("responds to OPTIONS preflight with 204 and correct CORS headers", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["https://app.example.com"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "Content-Type, Mcp-Session-Id"
        }
      });

      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://app.example.com"
      );
      expect(response.headers.get("access-control-allow-headers")).toMatch(
        /Mcp-Session-Id/i
      );
      expect(response.headers.get("access-control-allow-headers")).toMatch(
        /Mcp-Protocol-Version/i
      );
      expect(response.headers.get("access-control-allow-headers")).toMatch(/traceparent/i);
      expect(response.headers.get("access-control-expose-headers")).toMatch(
        /Mcp-Session-Id/i
      );
      expect(response.headers.get("access-control-expose-headers")).toMatch(/traceparent/i);
      expect(response.headers.get("access-control-allow-credentials")).toBe("true");
      expect(response.headers.get("access-control-max-age")).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it("does not emit CORS headers for unknown origins", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["https://app.example.com"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { origin: "https://attacker.example.com" }
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("emits wildcard CORS header when configured with *", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["*"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { origin: "https://any.example.com" }
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      // No Allow-Credentials when using wildcard (browser restriction)
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("exposes Mcp-Session-Id in the Access-Control-Expose-Headers for non-OPTIONS requests", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["https://app.example.com"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        headers: { origin: "https://app.example.com" }
      });

      expect(response.headers.get("access-control-expose-headers")).toMatch(
        /Mcp-Session-Id/i
      );
    } finally {
      await server.close();
    }
  });

  it("returns 405 for non-GET on utility routes even with a known origin", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["https://app.example.com"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        method: "POST",
        headers: { origin: "https://app.example.com" }
      });

      expect(response.status).toBe(405);
    } finally {
      await server.close();
    }
  });

  it("OPTIONS preflight with no matching origin returns 204 but no CORS headers", async () => {
    const server = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: new Set(["https://app.example.com"])
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example.com" }
      });

      // Still 204 (handler ran), but no CORS origin header
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await server.close();
    }
  });
});

describe("applyCorsHeaders unit", () => {
  /**
   * Small helper: run applyCorsHeaders against synthetic IncomingMessage /
   * ServerResponse stand-ins without starting a real server.
   */
  function mockPair(method: string, origin?: string) {
    const capturedHeaders: Record<string, string | string[]> = {};
    let statusCode = 0;
    let ended = false;

    const request = {
      method,
      headers: origin !== undefined ? { origin } : {}
    } as unknown as IncomingMessage;

    const response = {
      setHeader(name: string, value: string) {
        capturedHeaders[name.toLowerCase()] = value;
      },
      writeHead(code: number) {
        statusCode = code;
      },
      end() {
        ended = true;
      },
      headersSent: false
    } as unknown as ServerResponse;

    return { request, response, capturedHeaders, getStatus: () => statusCode, isEnded: () => ended };
  }

  it("returns true and ends the response for OPTIONS preflight with a known origin", () => {
    const { request, response, capturedHeaders, getStatus, isEnded } = mockPair(
      "OPTIONS",
      "https://app.example.com"
    );
    const handled = applyCorsHeaders(request, response, new Set(["https://app.example.com"]));
    expect(handled).toBe(true);
    expect(isEnded()).toBe(true);
    expect(getStatus()).toBe(204);
    expect(capturedHeaders["access-control-allow-origin"]).toBe("https://app.example.com");
  });

  it("returns false for non-OPTIONS requests", () => {
    const { request, response } = mockPair("POST", "https://app.example.com");
    const handled = applyCorsHeaders(request, response, new Set(["https://app.example.com"]));
    expect(handled).toBe(false);
  });

  it("returns true for OPTIONS even when origin is not in the set", () => {
    const { request, response, getStatus, isEnded } = mockPair(
      "OPTIONS",
      "https://evil.example.com"
    );
    const handled = applyCorsHeaders(request, response, new Set(["https://app.example.com"]));
    expect(handled).toBe(true);
    expect(isEnded()).toBe(true);
    expect(getStatus()).toBe(204);
  });
});
