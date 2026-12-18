import { createHash } from "node:crypto";
import { z } from "zod";

import type { McpToolCapabilities } from "./tools.js";
import { listToolDefinitions } from "./tools.js";

export const mcpCapabilitySchemaVersion = 1;

/** MCP protocol version this server implements. */
export const mcpProtocolVersion = "2025-06-18";

/** Tool names whose invocation itself requires an x402 exact payment. */
const paymentRequiredTools = new Set(["prepare_payment", "call_paid_resource"]);

/** Supported payment networks for exact-payment tools (matches paymentRequirementsSchema). */
const exactPaymentNetworks = ["stellar:testnet", "stellar:pubnet"] as const;

export type CapabilityLimits = {
  request: { maxBodyBytes: number };
  rateLimit: { limit: number; windowMs: number };
  concurrency: { perClient: number; global: number };
  response: {
    defaultBudgetBytes: number;
    budgets: Readonly<Record<string, number>>;
    artifactMaxBytes: number;
    artifactTtlMs: number;
    artifactMaxEntries: number;
  };
};

export type CapabilityDocumentInputs = {
  capabilities: McpToolCapabilities;
  server: { name: string; version: string; commit: string };
  limits: CapabilityLimits;
};

const toolDescriptorSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  paymentRequired: z.boolean(),
  paymentRequirements: z
    .object({
      scheme: z.literal("exact"),
      networks: z.array(z.enum(["stellar:testnet", "stellar:pubnet"]))
    })
    .nullish(),
  capability: z.enum(["backend", "exact", "local"])
});

export const mcpCapabilityDocumentSchema = z.object({
  protocolVersion: z.string(),
  server: z.object({
    name: z.string(),
    version: z.string(),
    commit: z.string()
  }),
  schemaVersion: z.literal(mcpCapabilitySchemaVersion),
  capabilities: z.object({
    tools: z.object({})
  }),
  tools: z.array(toolDescriptorSchema),
  limits: z.object({
    request: z.object({ maxBodyBytes: z.number().int().nonnegative() }),
    rateLimit: z.object({
      limit: z.number().int().positive(),
      windowMs: z.number().int().positive()
    }),
    concurrency: z.object({
      perClient: z.number().int().positive(),
      global: z.number().int().positive()
    }),
    response: z.object({
      defaultBudgetBytes: z.number().int().positive(),
      budgets: z.record(z.string(), z.number().int().positive()),
      artifactMaxBytes: z.number().int().positive(),
      artifactTtlMs: z.number().int().positive(),
      artifactMaxEntries: z.number().int().positive()
    })
  })
});

export type CapabilityDocument = z.infer<typeof mcpCapabilityDocumentSchema>;

/**
 * Build the versioned, schema-validated capability discovery document for the
 * tools actually registered (capability-filtered). Tool descriptors are
 * deterministically ordered by name. Payment requirements are redacted for
 * tools that do not require payment and for tools unavailable under the given
 * capabilities (they are omitted entirely).
 */
export function buildCapabilityDocument(inputs: CapabilityDocumentInputs): {
  document: CapabilityDocument;
  lastModified: string;
} {
  const tools = listToolDefinitions(inputs.capabilities)
    .map((definition) => {
      const required = paymentRequiredTools.has(definition.name);
      return {
        name: definition.name,
        description: definition.description,
        inputSchema: z.toJSONSchema(definition.inputSchema),
        outputSchema: z.toJSONSchema(definition.outputSchema),
        paymentRequired: required,
        paymentRequirements: required
          ? ({ scheme: "exact", networks: [...exactPaymentNetworks] } as const)
          : null,
        capability: definition.capability
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const document: CapabilityDocument = mcpCapabilityDocumentSchema.parse({
    protocolVersion: mcpProtocolVersion,
    server: inputs.server,
    schemaVersion: mcpCapabilitySchemaVersion,
    capabilities: { tools: {} },
    tools,
    limits: inputs.limits
  });

  return {
    document,
    lastModified: computeCapabilityLastModified(document)
  };
}

/** Compute a deterministic strong ETag for a capability document. */
export function computeCapabilityEtag(document: CapabilityDocument): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(document), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `"${digest}"`;
}

/**
 * Compute a deterministic Last-Modified timestamp from document content so
 * identical documents produce identical validators, enabling reliable
 * conditional requests across a stateless endpoint.
 */
export function computeCapabilityLastModified(document: CapabilityDocument): string {
  const digest = createHash("sha256").update(JSON.stringify(document), "utf8").digest("hex");
  const offsetMs = Number.parseInt(digest.slice(0, 8), 16) % (30 * 24 * 60 * 60 * 1000);
  return new Date(1704067200000 + offsetMs).toISOString(); // 2024-01-01T00:00:00Z
}

/** Compare an `If-None-Match` header value against a document ETag. */
export function etagMatches(
  headerValue: string | string[] | undefined,
  etag: string
): boolean {
  const values =
    headerValue === undefined ? [] : (Array.isArray(headerValue) ? headerValue : [headerValue]);
  if (values.length === 0) return false;
  const normalize = (value: string) => value.replace(/^W\//i, "");
  const target = normalize(etag);
  return values.some((value) => normalize(value) === target || value === "*");
}
