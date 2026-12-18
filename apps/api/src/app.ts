import { randomUUID } from "node:crypto";

import cors from "@fastify/cors";
import Fastify from "fastify";

import {
  type AppConfig,
  CompiledSchemaCache,
  type SignedCursorCodec,
  getReleaseCommit,
  listConfiguredNetworks,
  loadConfig,
  runWithCorrelationId,
  runWithTraceparent,
  startTraceSpan
} from "@lumenbazaar/shared";
import {
  PaymentSessionService,
  type PaymentSessionStore,
  PaymentVerificationService,
  ReceiptService,
  SettlementService,
  createPaymentPersistence,
  createRuntimePaymentReconciliation,
  createX402StellarAdapter,
  type FacilitatorSignerProvider,
  type SecretProviderStartupReport
} from "@lumenbazaar/stellar-payments";

import { createApiCursorCodec } from "./http/cursors.js";
import { registerErrorHandling } from "./http/errors.js";
import { createRequestContext, runWithRequestContext } from "./http/requestContext.js";
import { registerRateLimitHook } from "./http/rateLimit.js";
import { registerSellerApiKeyAuth } from "./http/sellerApiKeyAuth.js";
import { registerConformanceRoutes } from "./routes/conformance.js";
import { registerDiscoveryRoutes } from "./routes/discovery.js";
import { registerFacilitatorRoutes } from "./routes/facilitator.js";
import { registerMetadataRoutes } from "./routes/metadata.js";
import { registerPaymentSessionRoutes } from "./routes/paymentSessions.js";
import { registerReceiptVerificationRoutes } from "./routes/receiptVerification.js";
import { registerResourceRoutes } from "./routes/resources.js";
import { registerSellerRoutes } from "./routes/sellers.js";
import { registerStreamRoutes } from "./routes/streams.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import {
  ReceiptStatusStreamService,
  type EventStreamTuning
} from "./services/receiptStatusStreams.js";
import { StreamAccessService } from "./services/streamAccess.js";
import { createRuntimeAuditLog, type AuditLogService } from "./services/audit.js";
import { createCatalogPersistence } from "./services/catalogPersistence.js";
import { CatalogService } from "./services/cataloging.js";
import { CatalogValidationService } from "./services/catalogValidation.js";
import { ConformanceRunService, createServiceConformanceRunner } from "./services/conformance.js";
import { DiscoveryService } from "./services/discovery.js";
import { createMetricsService, type MetricsService } from "./services/metrics.js";
import { createOperationalMetricsRefresher } from "./services/operationalMetrics.js";
import { createRuntimeRateLimitService, type RateLimitService } from "./services/rateLimit.js";
import {
  createReadinessService,
  createRuntimeReadinessProbes,
  defaultProbeTimeoutMs,
  type PaymentCapabilities,
  type ReadinessService
} from "./services/readiness.js";
import {
  buildCapabilityRegistry,
  createStaticCapabilityRegistry,
  type CapabilityRegistry
} from "./services/capabilityRegistry.js";
import {
  InMemoryModerationAppealStore,
  ModerationAppealService
} from "./services/moderationAppeals.js";
import { InMemoryResourceStore, ResourceService } from "./services/resources.js";
import { SearchService } from "./services/search.js";
import { SellerApiKeyService } from "./services/sellerApiKeys.js";
import { SellerApiKeyUsageService } from "./services/sellerApiKeyUsage.js";
import { SellerService } from "./services/sellers.js";
import type { WebhookService } from "./services/webhooks.js";
import { WebhookEventService } from "./services/webhookEvents.js";

export type BuildApiAppOptions = {
  config?: AppConfig;
  logger?: boolean;
  paymentSessionService?: PaymentSessionService;
  paymentSessionStore?: PaymentSessionStore;
  verificationService?: PaymentVerificationService;
  settlementService?: SettlementService;
  receiptService?: ReceiptService;
  sellerService?: SellerService;
  sellerApiKeyService?: SellerApiKeyService;
  sellerApiKeyUsageService?: SellerApiKeyUsageService;
  webhookService?: WebhookService;
  webhookEventService?: WebhookEventService;
  resourceService?: ResourceService;
  moderationAppealService?: ModerationAppealService;
  catalogValidationService?: CatalogValidationService;
  catalogService?: CatalogService;
  discoveryService?: DiscoveryService;
  searchService?: SearchService;
  conformanceService?: ConformanceRunService;
  auditLogService?: AuditLogService;
  rateLimitService?: RateLimitService;
  metricsService?: MetricsService;
  /**
   * Static capability overrides injected in tests.
   *
   * May only RESTRICT capabilities (set `exact: false` or `upto: false`),
   * never ADD them.  A scheme set to `false` here will not be registered even
   * if its adapter startup check passes.  This behaviour is tested in
   * `capabilityRegistry.test.ts`.
   *
   * @deprecated as the primary source of truth — use `capabilityRegistry`
   *   or `signerProvider` for live deployments.  This option is retained
   *   solely for test isolation.
   */
  paymentCapabilities?: PaymentCapabilities;
  readinessService?: ReadinessService;
  signerProvider?: FacilitatorSignerProvider;
  /**
   * Startup secret-provider health check report (issue #113), produced in
   * `main.ts` before the app is built. It is forwarded to the readiness
   * service so a failed provider check is visible on `/ready`, and it gates
   * the event-stream signing secret: when the `event_stream_signing` check
   * failed, authenticated receipt streams are disabled (fail closed) even
   * though the secret is configured.
   */
  secretProviderStartupReport?: SecretProviderStartupReport;
  /**
   * Pre-built capability registry.  Injected by tests that need fine-grained
   * control over which schemes are reported as supported without running real
   * adapter startup checks.
   */
  capabilityRegistry?: CapabilityRegistry;
  streamAccessService?: StreamAccessService;
  receiptStatusStreamService?: ReceiptStatusStreamService;
  eventStreamTuning?: EventStreamTuning;
  cursorCodec?: SignedCursorCodec;
};

export function buildApiApp(options: BuildApiAppOptions = {}) {
  const config = options.config ?? loadConfig();
  const app = Fastify({
    genReqId: () => randomUUID(),
    logger: options.logger ?? config.nodeEnv !== "test",
    trustProxy: false
  });
  const paymentPersistence = createPaymentPersistence(config);
  app.addHook("onClose", async () => paymentPersistence.close());
  const paymentReconciliation = createRuntimePaymentReconciliation(config);
  app.addHook("onClose", async () => paymentReconciliation.close());
  const catalogPersistence = createCatalogPersistence(config);
  app.addHook("onClose", async () => catalogPersistence.close());
  const runtimeAdapter =
    options.signerProvider === undefined
      ? undefined
      : createX402StellarAdapter({ config, signerProvider: options.signerProvider });
  const paymentCapabilities = options.paymentCapabilities ?? {
    exact:
      runtimeAdapter !== undefined &&
      listConfiguredNetworks(config).every((network) =>
        network.assets.some((asset) => asset.contractId !== undefined)
      ),
    upto: false
  };
  const readinessService =
    options.readinessService ??
    createReadinessService(
      config,
      paymentCapabilities,
      createRuntimeReadinessProbes(config, options.signerProvider),
      defaultProbeTimeoutMs,
      options.secretProviderStartupReport
    );

  void app.register(cors, {
    origin: config.api.corsAllowedOrigins
  });

  registerErrorHandling(app);

  const requestSpans = new WeakMap<object, ReturnType<typeof startTraceSpan>>();
  const requestContexts = new WeakMap<object, ReturnType<typeof createRequestContext>>();

  app.addHook("onRequest", (request, reply, done) => {
    const context = createRequestContext(request);
    requestContexts.set(request, context);

    const incomingTraceparent =
      typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
    runWithTraceparent(incomingTraceparent, () => {
      runWithRequestContext(context, () => {
        const span = startTraceSpan("http.server.request", {
          "http.request.method": request.method
        });
        requestSpans.set(request, span);
        runWithCorrelationId(request.id, () => {
          span.run(() => {
            if (span.traceparent !== undefined) reply.header("traceparent", span.traceparent);
            reply.header("x-request-id", request.id);
            reply.header("x-correlation-id", request.id);
            done();
          });
        });
      });
    });
  });
  app.addHook("onResponse", (request, reply, done) => {
    requestSpans.get(request)?.end({
      "http.response.status_code": reply.statusCode,
      "http.route": request.routeOptions.url ?? "unmatched"
    });
    done();
  });

  const runtimeAuditLog =
    options.auditLogService === undefined ? createRuntimeAuditLog(config) : undefined;
  const auditLogService = options.auditLogService ?? runtimeAuditLog!.service;
  if (runtimeAuditLog !== undefined) {
    app.addHook("onClose", async () => runtimeAuditLog.close());
  }
  const runtimeRateLimit =
    options.rateLimitService === undefined ? createRuntimeRateLimitService(config) : undefined;
  const rateLimitService = options.rateLimitService ?? runtimeRateLimit!.service;
  if (runtimeRateLimit !== undefined) {
    app.addHook("onClose", async () => runtimeRateLimit.close());
  }
  const sellerService =
    options.sellerService ?? new SellerService(catalogPersistence.sellerStore, auditLogService);
  const metricsService = options.metricsService ?? createMetricsService();
  // One bounded compiled-schema cache shared by catalog validation and
  // resource writes, so a schema compiled on either path is reused on both.
  const schemaCache = new CompiledSchemaCache({
    ...(config.catalog?.schemaCache ?? {}),
    onEvent: (event, snapshot) => metricsService.recordSchemaCacheEvent?.(event, snapshot)
  });
  const resourceService =
    options.resourceService ??
    new ResourceService(
      config,
      sellerService,
      catalogPersistence.resourceStore,
      catalogPersistence.indexingQueue,
      auditLogService,
      undefined,
      schemaCache
    );
  const sellerApiKeyService =
    options.sellerApiKeyService ??
    new SellerApiKeyService(
      catalogPersistence.sellerApiKeyStore,
      auditLogService,
      undefined,
      (sellerId) => sellerService.getSellerStatus(sellerId)
    );
  const sellerApiKeyUsageService =
    options.sellerApiKeyUsageService ??
    new SellerApiKeyUsageService(catalogPersistence.sellerApiKeyUsageStore, {
      retentionDays: config.sellerApiKeyUsage.retentionDays,
      // Key the source fingerprint with the configured signing secret when
      // present so fingerprints are stable across restarts; otherwise the
      // service generates an ephemeral per-process secret.
      ...(config.eventStreams.signingSecret === undefined
        ? {}
        : { fingerprintSecret: config.eventStreams.signingSecret })
    });
  // Retention cleanup for usage audit records: run once at startup and then
  // periodically. The timer is unref'd and cleared on close so it never
  // keeps the process (or a test) alive.
  const runUsageRetentionCleanup = () => {
    void sellerApiKeyUsageService.cleanupExpired().catch((error: unknown) => {
      app.log.warn({ err: error }, "seller API key usage retention cleanup failed");
    });
  };
  runUsageRetentionCleanup();
  const usageRetentionTimer = setInterval(runUsageRetentionCleanup, 6 * 60 * 60 * 1000);
  usageRetentionTimer.unref();
  app.addHook("onClose", async () => clearInterval(usageRetentionTimer));
  registerSellerApiKeyAuth(app, {
    sellerApiKeyService,
    sellerApiKeyUsageService,
    resolveResourceSeller: async (resourceId) => {
      const resource = await resourceService.getResource(resourceId).catch(() => undefined);
      return resource?.sellerId;
    }
  });
  registerRateLimitHook(app, { rateLimitService });
  const operationalMetrics = createOperationalMetricsRefresher(config, metricsService);
  app.addHook("onClose", async () => operationalMetrics.close());
  const receiptService =
    options.receiptService ?? new ReceiptService({ receiptStore: paymentPersistence.receiptStore });

  // Declared before the metadata routes so health responses can report the
  // runtime capability revision; populated below (injected registry, or
  // built in onReady). Until then the revision is reported as "unknown".
  let capRegistry: CapabilityRegistry | undefined = options.capabilityRegistry;

  registerMetadataRoutes(app, {
    config,
    metrics: metricsService,
    readiness: readinessService,
    operationalMetrics,
    capabilities: () => capRegistry?.getSupportedSchemes()
  });
  const verificationService =
    options.verificationService ??
    new PaymentVerificationService(config, {
      auditLogService,
      attemptStore: paymentPersistence.attemptStore,
      ...(runtimeAdapter === undefined ? {} : { adapter: runtimeAdapter })
    });
  const settlementService =
    options.settlementService ??
    new SettlementService(config, {
      auditLogService,
      attemptStore: verificationService.getAttemptStore(),
      settlementStore: paymentPersistence.settlementStore,
      receiptService,
      ...(paymentReconciliation.scheduler === undefined
        ? {}
        : { reconciliationScheduler: paymentReconciliation.scheduler }),
      ...(options.verificationService === undefined &&
      paymentPersistence.statePersistence !== undefined
        ? { statePersistence: paymentPersistence.statePersistence }
        : {}),
      ...(runtimeAdapter === undefined ? {} : { adapter: runtimeAdapter })
    });
  const routeReceiptService = options.receiptService ?? settlementService.getReceiptService();
  const paymentSessionService =
    options.paymentSessionService ??
    new PaymentSessionService(config, {
      auditLogService,
      store: options.paymentSessionStore ?? paymentPersistence.paymentSessionStore
    });
  const catalogValidationService =
    options.catalogValidationService ??
    new CatalogValidationService(config, sellerService, { schemaCache });
  const catalogService =
    options.catalogService ??
    new CatalogService(catalogValidationService, resourceService, {
      auditLogService,
      eventStore: catalogPersistence.eventStore,
      indexingQueue: catalogPersistence.indexingQueue,
      metrics: metricsService
    });
  const discoveryService =
    options.discoveryService ??
    new DiscoveryService(
      resourceService,
      (sellerId) => sellerService.getSellerStatus(sellerId),
      // Versioned discovery cache (issue #152), enabled only when both
      // services come from catalog persistence: then resource mutations and
      // seller status changes advance the same catalog version the cache
      // keys embed. With injected services that sharing is not guaranteed,
      // so browse stays uncached rather than risk serving stale results.
      options.resourceService === undefined && options.sellerService === undefined
        ? { cacheStore: catalogPersistence.discoveryCacheStore }
        : undefined
    );
  const searchService =
    options.searchService ??
    new SearchService(
      resourceService,
      metricsService,
      catalogPersistence.searchDocumentStore,
      (sellerId) => sellerService.getSellerStatus(sellerId)
    );
  // ── Capability registry ──────────────────────────────────────────────────────
  // Built asynchronously in onReady so adapter startup checks complete before
  // traffic is accepted. Tests may inject a pre-built registry via options
  // (assigned to capRegistry above, before the metadata routes).

  // When no pre-built registry is provided, construct one in onReady.
  if (capRegistry === undefined) {
    app.addHook("onReady", async () => {
      capRegistry = await buildCapabilityRegistry({
        exactAdapter: runtimeAdapter,
        uptoService:
          options.paymentSessionService === undefined ? paymentSessionService : undefined,
        networks: listConfiguredNetworks(config).map((n) => n.id),
        allowedCapabilities: options.paymentCapabilities,
        checkOptions: { timeoutMs: 5_000 },
        logger: {
          info: (msg, data) => app.log.info({ ...data, event: msg }),
          warn: (msg, data) => app.log.warn({ ...data, event: msg })
        }
      });
    });
  }

  // Accessor used by routes: always resolves after onReady has run.
  function getCapabilityRegistry(): CapabilityRegistry {
    if (capRegistry === undefined) {
      // This can only happen if a route fires before onReady, which Fastify
      // prevents. Return an empty registry as a safe fallback.
      return createStaticCapabilityRegistry({});
    }
    return capRegistry;
  }

  const conformanceService =
    options.conformanceService ??
    new ConformanceRunService(
      createServiceConformanceRunner(
        config,
        verificationService,
        settlementService,
        paymentSessionService
      ),
      undefined,
      {
        // Capability options are forwarded from the registry once initialized.
        // These are overridden at runtime via getCapabilityRegistry() in the
        // conformance service when a registry is wired in.
        exactEnabled: options.paymentCapabilities?.exact,
        uptoEnabled:
          options.paymentCapabilities?.upto !== undefined
            ? config.features.uptoScheme && options.paymentCapabilities.upto
            : undefined,
        capabilityRegistry: () => getCapabilityRegistry(),
        isLive: config.lumenEnv !== "local" && config.lumenEnv !== "test",
        commit: getReleaseCommit(),
        x402PackageVersion: "2.28.0"
      }
    );

  // A failed event-stream signing secret startup check disables authenticated
  // receipt streams (fail closed) even though the secret is configured.
  // The failure stays visible on `/ready` via the `secretProviders` check.
  const eventStreamSigningBlocked =
    options.secretProviderStartupReport?.blockedCapabilities.includes("event_stream_signing") ??
    false;
  const streamAccessService =
    options.streamAccessService ??
    new StreamAccessService({
      signingSecret: eventStreamSigningBlocked ? undefined : config.eventStreams.signingSecret
    });
  const receiptStatusStreams =
    options.receiptStatusStreamService ??
    new ReceiptStatusStreamService({
      receiptService: routeReceiptService,
      streamAccess: streamAccessService,
      ...(options.eventStreamTuning ?? {})
    });
  app.addHook("onClose", async () => receiptStatusStreams.close());
  const unsubscribeReceiptStatusChanges =
    paymentPersistence.statePersistence?.subscribeToReceiptStatusChanges((change) =>
      receiptStatusStreams.publish(change)
    );
  if (unsubscribeReceiptStatusChanges !== undefined) {
    app.addHook("onClose", async () => unsubscribeReceiptStatusChanges());
  }

  const webhookEventService = options.webhookEventService ?? new WebhookEventService();
  void webhookEventService;

  registerFacilitatorRoutes(app, {
    config,
    verificationService,
    settlementService,
    receiptService: routeReceiptService,
    metrics: metricsService,
    readiness: readinessService,
    receiptStreams: receiptStatusStreams,
    capabilityRegistry: () => getCapabilityRegistry(),
    resolveSellerStatus: (sellerId) => sellerService.getSellerStatus(sellerId),
    resolveSellerStatusByWallet: async (walletAddress) => {
      const seller = await sellerService
        .getStore()
        .findSellerByWallet(walletAddress)
        .catch(() => undefined);
      return seller?.id ?? null;
    }
  });
  registerPaymentSessionRoutes(app, {
    paymentSessionService,
    resolveSellerStatus: (sellerId) => sellerService.getSellerStatus(sellerId),
    resolveResourceSeller: async (resourceId) => {
      const resource = await resourceService.getResource(resourceId).catch(() => undefined);
      return resource?.sellerId;
    }
  });
  const cursorCodec = options.cursorCodec ?? createApiCursorCodec();

  registerSellerRoutes(app, {
    sellerService,
    sellerApiKeyService,
    sellerApiKeyUsageService,
    cursorCodec
  });
  registerWebhookRoutes(app, {
    ...(options.webhookService === undefined ? {} : { webhookService: options.webhookService }),
    resolveSellerStatus: (sellerId) => sellerService.getSellerStatus(sellerId)
  });
  const moderationAppealService =
    options.moderationAppealService ??
    new ModerationAppealService(
      // When a resource service with an in-memory store is injected (tests),
      // appeals must act on that same store, not a disconnected one.
      options.resourceService !== undefined &&
        resourceService.getStore() instanceof InMemoryResourceStore
        ? new InMemoryModerationAppealStore(resourceService.getStore() as InMemoryResourceStore)
        : catalogPersistence.moderationAppealStore,
      auditLogService
    );
  registerResourceRoutes(app, {
    resourceService,
    moderationAppealService,
    reviewerToken: config.moderation.reviewerToken,
    cursorCodec
  });
  registerDiscoveryRoutes(app, {
    catalogValidationService,
    catalogService,
    discoveryService,
    searchService,
    cursorCodec
  });
  registerConformanceRoutes(app, {
    conformanceService
  });
  registerStreamRoutes(app, {
    receiptService: routeReceiptService,
    sellerService,
    streamAccess: receiptStatusStreams.streamAccess,
    streams: receiptStatusStreams
  });
  registerReceiptVerificationRoutes(app, {
    receiptService: routeReceiptService,
    attemptStore: verificationService.getAttemptStore(),
    settlementStore: paymentPersistence.settlementStore
  });

  return app;
}
