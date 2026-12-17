import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type AppConfig } from "@lumenbazaar/shared";

import { apiOpenApiSpec } from "../openapi.js";
import { computeOpenApiRevision, unknownMetadata } from "../services/buildMetadata.js";
import { type MetricsService } from "../services/metrics.js";
import { type ReadinessService } from "../services/readiness.js";
import { registerMetadataRoutes, type MetadataRouteOptions } from "./metadata.js";

const commit = "000ec312cbd726db7e5c5ecadaaa9c835cf1db21";
const metadataFields = ["commit", "build", "openApiRevision", "runtimeCapabilityRevision"];

function buildMetadataApp(overrides: Partial<MetadataRouteOptions> = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  registerMetadataRoutes(app, {
    config: { lumenEnv: "testnet" } as unknown as AppConfig,
    metrics: {
      collect: async () => "",
      setDependencyStatus: () => undefined
    } as unknown as MetricsService,
    readiness: {
      evaluate: async () => {
        throw new Error("readiness must not be consulted by liveness");
      }
    } as unknown as ReadinessService,
    ...overrides
  });
  return app;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("health build and revision metadata", () => {
  it("exposes commit, build, OpenAPI revision, and runtime capability revision", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "");
    vi.stubEnv("GIT_COMMIT", commit);
    const app = buildMetadataApp({
      capabilities: () => [
        { scheme: "exact", network: "stellar:testnet" },
        { scheme: "upto", network: "stellar:testnet" }
      ]
    });

    const health = await app.inject({ method: "GET", url: "/health" });
    const version = await app.inject({ method: "GET", url: "/version" });

    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({
      ok: true,
      service: "lumenbazaar-backend",
      app: "api",
      commit,
      build: "0.1.0+000ec312cbd7",
      openApiRevision: computeOpenApiRevision(apiOpenApiSpec),
      runtimeCapabilityRevision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/)
    });
    expect(version.statusCode).toBe(200);
    expect(version.json()).toEqual({
      service: "lumenbazaar-backend",
      version: "0.1.0",
      commit,
      build: "0.1.0+000ec312cbd7",
      openApiRevision: health.json().openApiRevision,
      runtimeCapabilityRevision: health.json().runtimeCapabilityRevision,
      environment: "testnet"
    });
    await app.close();
  });

  it("is deterministic for the same build across repeated probes", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "");
    vi.stubEnv("GIT_COMMIT", commit);
    const app = buildMetadataApp({
      capabilities: () => [{ scheme: "exact", network: "stellar:testnet" }]
    });

    const first = await app.inject({ method: "GET", url: "/health" });
    const second = await app.inject({ method: "GET", url: "/health" });

    expect(second.json()).toEqual(first.json());
    await app.close();
  });

  it("keeps liveness available when revision metadata is unknown", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "");
    vi.stubEnv("GIT_COMMIT", "");
    const app = buildMetadataApp();

    const health = await app.inject({ method: "GET", url: "/health" });

    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({
      ok: true,
      commit: unknownMetadata,
      build: unknownMetadata,
      runtimeCapabilityRevision: unknownMetadata
    });
    expect(health.json().openApiRevision).toMatch(/^sha256:[0-9a-f]{64}$/);
    await app.close();
  });

  it("keeps liveness available when capability metadata generation fails", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "");
    vi.stubEnv("GIT_COMMIT", commit);
    const app = buildMetadataApp({
      capabilities: () => {
        throw new Error("registry exploded with SECRET=hunter2");
      }
    });

    const health = await app.inject({ method: "GET", url: "/health" });

    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({
      ok: true,
      commit,
      runtimeCapabilityRevision: unknownMetadata
    });
    expect(health.body).not.toContain("hunter2");
    await app.close();
  });

  it("never exposes host paths, secrets, or environment values", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "/srv/app/.env SECRET=hunter2");
    vi.stubEnv("GIT_COMMIT", commit);
    const app = buildMetadataApp({
      capabilities: () => [{ scheme: "exact", network: "stellar:testnet" }]
    });

    const health = await app.inject({ method: "GET", url: "/health" });
    const version = await app.inject({ method: "GET", url: "/version" });

    for (const response of [health, version]) {
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("/srv");
      expect(response.body).not.toContain("hunter2");
      expect(response.body).not.toContain("SECRET");
      expect(response.json().commit).toBe(unknownMetadata);
      expect(response.json().build).toBe(unknownMetadata);
    }
    await app.close();
  });

  it("documents every metadata field in the OpenAPI health and version schemas", () => {
    for (const path of ["/health", "/version"] as const) {
      const operation = apiOpenApiSpec.paths[path]?.get as {
        responses: Record<
          string,
          {
            content: Record<
              string,
              { schema: { required: string[]; properties: Record<string, unknown> } }
            >;
          }
        >;
      };
      const schema = operation.responses["200"]!.content["application/json"]!.schema;
      for (const field of metadataFields) {
        expect(schema.required).toContain(field);
        expect(schema.properties[field]).toMatchObject({
          type: "string",
          description: expect.stringContaining("Public and stable")
        });
      }
    }
  });
});
