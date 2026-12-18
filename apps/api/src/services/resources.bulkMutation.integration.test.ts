import { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadConfig, localIssuerPublicKey } from "@lumenbazaar/shared";

import {
  PrismaResourceStore,
  PrismaSearchDocumentStore,
  PrismaSellerStore
} from "./catalogPersistence.js";
import { InMemoryResourceIndexingQueue } from "./cataloging.js";
import { ResourceService } from "./resources.js";
import { SearchService } from "./search.js";
import { SellerService } from "./sellers.js";

const databaseUrl = process.env.CATALOG_PERSISTENCE_TEST_DATABASE_URL;
const describePostgres = databaseUrl === undefined ? describe.skip : describe;

/**
 * Transactional bulk mutations against real Postgres: a rejected batch must
 * roll back every item (including version rows, stale flags, and outbox
 * events), and two concurrent batches pinning the same versions must have
 * exactly one winner.
 */
describePostgres("transactional bulk resource mutations", () => {
  let client: PrismaClient;

  beforeEach(async () => {
    client = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await client.outboxEvent.deleteMany();
    await client.privilegedMutationAudit.deleteMany();
    await client.searchDocument.deleteMany();
    await client.paymentRequirement.deleteMany();
    await client.resourceSchema.deleteMany();
    await client.resourceVersion.deleteMany();
    await client.resource.deleteMany();
    await client.sellerDomain.deleteMany();
    await client.seller.deleteMany();
  });

  afterEach(async () => {
    await client.$disconnect();
  });

  function services() {
    const indexingQueue = new InMemoryResourceIndexingQueue();
    const sellerService = new SellerService(new PrismaSellerStore(client));
    const resourceService = new ResourceService(
      loadConfig({ STELLAR_TESTNET_USDC_ISSUER: localIssuerPublicKey }),
      sellerService,
      new PrismaResourceStore(client),
      indexingQueue
    );
    return { indexingQueue, sellerService, resourceService };
  }

  it("commits status, version, stale flag, and outbox event together", async () => {
    const { indexingQueue, sellerService, resourceService } = services();
    const seller = await sellerService.createSeller({
      displayName: "Bulk Tools",
      walletAddress: localIssuerPublicKey,
      domain: "tools.example"
    });
    const first = await resourceService.createResource(resourceInput(seller.id, "One"));
    const second = await resourceService.createResource(resourceInput(seller.id, "Two"));
    const searchService = new SearchService(
      resourceService,
      undefined,
      new PrismaSearchDocumentStore(client)
    );
    await searchService.indexResource(first);
    indexingQueue.jobs.length = 0;

    const result = await resourceService.bulkMutateResources(
      {
        resourceIds: [second.id, first.id, first.id],
        mutation: { type: "set_status", status: "inactive" },
        expectedVersions: { [first.id]: 1, [second.id]: 1 }
      },
      { sellerId: seller.id, auditable: true }
    );

    expect(result.duplicatesRemoved).toBe(1);
    expect(result.results).toHaveLength(2);
    await expect(
      client.resource.findMany({ orderBy: { id: "asc" }, select: { status: true, version: true } })
    ).resolves.toEqual([
      { status: "inactive", version: 2 },
      { status: "inactive", version: 2 }
    ]);
    await expect(client.resourceVersion.count()).resolves.toBe(4);
    await expect(
      client.searchDocument.findUniqueOrThrow({ where: { resourceId: first.id } })
    ).resolves.toMatchObject({ stale: true });
    const outbox = await client.outboxEvent.findMany({
      where: { aggregateType: "resource", eventType: "resource.indexed" }
    });
    expect(outbox.map((event) => event.aggregateId).sort()).toEqual([first.id, second.id].sort());
    expect(indexingQueue.jobs.map((job) => job.resourceId).sort()).toEqual(
      [first.id, second.id].sort()
    );
  });

  it("rolls back every item when the batch mixes in another seller's resource", async () => {
    const { sellerService, resourceService } = services();
    const seller = await sellerService.createSeller({
      displayName: "Bulk Tools",
      walletAddress: localIssuerPublicKey,
      domain: "tools.example"
    });
    const other = await sellerService.createSeller({
      displayName: "Other Tools",
      walletAddress: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      domain: "other.example"
    });
    const own = await resourceService.createResource(resourceInput(seller.id, "Own"));
    const foreign = await resourceService.createResource({
      ...resourceInput(other.id, "Foreign"),
      url: "https://api.other.example/v1/examples/text-statistics/sample"
    });

    await expect(
      resourceService.bulkMutateResources(
        {
          resourceIds: [own.id, foreign.id],
          mutation: { type: "set_status", status: "inactive" }
        },
        { sellerId: seller.id, auditable: true }
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { conflicts: [{ resourceId: foreign.id, reason: "not_found" }] }
    });

    await expect(
      client.resource.findUniqueOrThrow({ where: { id: own.id } })
    ).resolves.toMatchObject({ status: "active", version: 1 });
    await expect(client.resourceVersion.count({ where: { resourceId: own.id } })).resolves.toBe(1);
    await expect(client.outboxEvent.count()).resolves.toBe(0);
  });

  it("lets exactly one concurrent batch with the same pinned versions commit", async () => {
    const { sellerService, resourceService } = services();
    const seller = await sellerService.createSeller({
      displayName: "Bulk Tools",
      walletAddress: localIssuerPublicKey,
      domain: "tools.example"
    });
    const first = await resourceService.createResource(resourceInput(seller.id, "One"));
    const second = await resourceService.createResource(resourceInput(seller.id, "Two"));
    const request = {
      resourceIds: [first.id, second.id],
      mutation: { type: "set_status", status: "inactive" },
      expectedVersions: { [first.id]: 1, [second.id]: 1 }
    };
    const context = { sellerId: seller.id, auditable: true };

    const outcomes = await Promise.allSettled([
      resourceService.bulkMutateResources(request, context),
      resourceService.bulkMutateResources(request, context)
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected).toMatchObject({ reason: { code: "CONFLICT", statusCode: 409 } });
    // The loser rolled back in full: each resource moved exactly once.
    await expect(
      client.resource.findMany({ select: { status: true, version: true } })
    ).resolves.toEqual([
      { status: "inactive", version: 2 },
      { status: "inactive", version: 2 }
    ]);
    await expect(client.resourceVersion.count()).resolves.toBe(4);
    await expect(client.outboxEvent.count()).resolves.toBe(2);
  });
});

function resourceInput(sellerId: string, name: string) {
  return {
    sellerId,
    type: "http",
    name,
    description: "Counts words and characters in supplied text.",
    url: "https://api.tools.example/v1/examples/text-statistics/sample",
    routeTemplate: "/v1/examples/text-statistics/{text}",
    network: "stellar:testnet",
    payTo: localIssuerPublicKey,
    assetCode: "USDC",
    assetIssuer: localIssuerPublicKey,
    amount: "0.05",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    outputSchema: { type: "object" },
    extensions: {},
    status: "active"
  };
}
