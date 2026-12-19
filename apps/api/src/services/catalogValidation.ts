import { ZodError } from "zod";

import {
  type AppConfig,
  CompiledSchemaCache,
  type ErrorCode,
  type JsonObject,
  LumenError,
  validateRouteTemplate
} from "@lumenbazaar/shared";
import {
  assertStellarPublicKey,
  normalizeExactAmount,
  requireSupportedAsset,
  assertAddressForNetwork
} from "@lumenbazaar/stellar-payments";

import { parseDiscoveryMetadata } from "./discoveryMetadata.js";
import { assertCatalogJsonSafe, assertSafeResourceTarget } from "./resources.js";
import { type SellerService } from "./sellers.js";

export type CatalogValidationIssue = {
  code: ErrorCode;
  message: string;
  path?: string[];
};

export type CatalogValidationResult = {
  ok: boolean;
  warnings: CatalogValidationIssue[];
  errors: CatalogValidationIssue[];
};

export type CatalogValidationServiceOptions = {
  /** Shared compiled-schema cache; defaults to one bounded by config. */
  schemaCache?: CompiledSchemaCache;
};

export class CatalogValidationService {
  private readonly schemaCache: CompiledSchemaCache;

  constructor(
    private readonly config: AppConfig,
    private readonly sellerService: SellerService,
    options: CatalogValidationServiceOptions = {}
  ) {
    this.schemaCache =
      options.schemaCache ?? new CompiledSchemaCache(config?.catalog?.schemaCache ?? {});
  }

  /** Bounded hit/miss/rejection metrics for the compiled-schema cache. */
  schemaCacheMetrics() {
    return this.schemaCache.metrics();
  }

  async validate(input: unknown): Promise<CatalogValidationResult> {
    const warnings: CatalogValidationIssue[] = [];
    const errors: CatalogValidationIssue[] = [];
    const metadata = parseMetadata(input, errors);

    if (metadata === undefined) {
      return result(warnings, errors);
    }

    const seller = await this.findSeller(metadata.sellerId, errors);

    if (seller !== undefined) {
      try {
        assertSafeResourceTarget(
          metadata.resource.url,
          metadata.resource.type,
          metadata.resource.routeTemplate,
          seller.domain
        );
      } catch (error) {
        pushLumenError(error, errors, ["resource", "url"]);
      }

      if (!this.sellerService.isDomainVerificationCurrent(seller)) {
        errors.push(
          issue(
            "SELLER_DOMAIN_UNVERIFIED",
            "Catalog publication requires current (unexpired) verified seller domain ownership.",
            ["sellerId"]
          )
        );
      }
    }

    this.validateRoute(
      metadata.resource.type,
      metadata.resource.routeTemplate,
      metadata.resource.inputSchema as JsonObject,
      errors
    );
    this.validatePayment(metadata.resource, errors);
    this.validateSchemas(
      metadata.resource.inputSchema as JsonObject,
      metadata.resource.outputSchema as JsonObject,
      metadata.resource.extensions as JsonObject,
      errors,
      warnings
    );

    return result(warnings, errors);
  }

  private async findSeller(sellerId: string, errors: CatalogValidationIssue[]) {
    try {
      return await this.sellerService.getSeller(sellerId);
    } catch (error) {
      if (error instanceof LumenError) {
        errors.push(issue(error.code, error.message, ["sellerId"]));
        return undefined;
      }

      throw error;
    }
  }

  private validateRoute(
    type: "http" | "mcp",
    routeTemplate: string,
    inputSchema: JsonObject,
    errors: CatalogValidationIssue[]
  ) {
    try {
      if (type === "mcp") {
        if (!/^mcp:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_-]+$/u.test(routeTemplate)) {
          throw new LumenError(
            "ROUTE_TEMPLATE_INVALID",
            "MCP route template must use mcp://server/tool format."
          );
        }
      } else {
        validateRouteTemplate(routeTemplate, inputSchema);
      }
    } catch (error) {
      pushLumenError(error, errors, ["resource", "routeTemplate"]);
    }
  }

  private validatePayment(
    resource: {
      network: "stellar:testnet" | "stellar:pubnet" | "eip155:8453";
      payTo: string;
      assetCode: string;
      assetIssuer: string;
      amount: string;
    },
    errors: CatalogValidationIssue[]
  ) {
    try {
      assertAddressForNetwork(resource.payTo, resource.network, "payTo");
      normalizeExactAmount(resource.amount);
      requireSupportedAsset(
        this.config,
        resource.network,
        resource.assetCode.toUpperCase(),
        resource.assetIssuer
      );
    } catch (error) {
      pushLumenError(error, errors, ["resource", "payment"]);
    }
  }

  private validateSchemas(
    inputSchema: JsonObject,
    outputSchema: JsonObject,
    extensions: JsonObject,
    errors: CatalogValidationIssue[],
    warnings: CatalogValidationIssue[]
  ) {
    // Input/output schemas go through the bounded compiled-schema cache:
    // validated before caching, reused only for the identical canonical
    // revision. Extensions are not schemas and keep the plain safety walk.
    for (const [value, label, path] of [
      [inputSchema, "Input schema", ["resource", "inputSchema"]],
      [outputSchema, "Output schema", ["resource", "outputSchema"]]
    ] as const) {
      try {
        this.schemaCache.compile(value, label);
      } catch (error) {
        pushLumenError(error, errors, [...path]);
      }
    }
    try {
      assertCatalogJsonSafe(extensions, "Resource extensions", 32 * 1024);
    } catch (error) {
      pushLumenError(error, errors, ["resource", "extensions"]);
    }

    if (inputSchema.type !== "object") {
      warnings.push(issue("CATALOG_VALIDATION_FAILED", "Input schema should describe an object."));
    }

    if (outputSchema.type !== "object") {
      warnings.push(issue("CATALOG_VALIDATION_FAILED", "Output schema should describe an object."));
    }
  }
}

function parseMetadata(input: unknown, errors: CatalogValidationIssue[]) {
  try {
    return parseDiscoveryMetadata(input);
  } catch (error) {
    if (error instanceof ZodError) {
      errors.push(
        issue("CATALOG_VALIDATION_FAILED", "Discovery metadata shape is invalid.", ["metadata"])
      );
      return undefined;
    }

    throw error;
  }
}

function pushLumenError(error: unknown, errors: CatalogValidationIssue[], path: string[]) {
  if (error instanceof LumenError) {
    errors.push(issue(error.code, error.message, path));
    return;
  }

  throw error;
}

function result(warnings: CatalogValidationIssue[], errors: CatalogValidationIssue[]) {
  return {
    ok: errors.length === 0,
    warnings,
    errors
  };
}

function issue(code: ErrorCode, message: string, path?: string[]): CatalogValidationIssue {
  return {
    code,
    message,
    ...(path === undefined ? {} : { path })
  };
}
