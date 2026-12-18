import { type Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { generateLineageId } from "@lumenbazaar/shared";

import {
  enqueueResourceIndexing,
  enqueueSearchSync,
  enqueueSettlementConfirmation
} from "./jobQueue.js";
import { queueNames } from "./queues.js";
import {
  InMemoryLineageRetryBudgetStore,
  type MinimalRedisHashClient,
  RedisLineageRetryBudgetStore,
  RetryBudgetExhaustedError,
  enforceWorkerRetryBudget
} from "./retryBudget.js";

/**
 * Minimal persistent Redis hash + set simulator that outlives individual
 * store instances to verify worker-restart durability cleanly offline.
 */
function createFakeRedisCluster(): MinimalRedisHashClient {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();

  return {
    async hgetall(key: string) {
      const map = hashes.get(key);
      if (map === undefined) {
        return {};
      }
      return Object.fromEntries(map.entries());
    },
    async hset(key: string, value: Record<string, string>) {
      let map = hashes.get(key);
      if (map === undefined) {
        map = new Map<string, string>();
        hashes.set(key, map);
      }
      let added = 0;
      for (const [field, fieldValue] of Object.entries(value)) {
        if (!map.has(field)) {
          added += 1;
        }
        map.set(field, String(fieldValue));
      }
      return added;
    },
    async hincrby(key: string, field: string, increment: number) {
      let map = hashes.get(key);
      if (map === undefined) {
        map = new Map<string, string>();
        hashes.set(key, map);
      }
      const next = Number(map.get(field) ?? 0) + increment;
      map.set(field, String(next));
      return next;
    },
    async sismember(key: string, member: string) {
      return sets.get(key)?.has(member) ? 1 : 0;
    },
    async sadd(key: string, ...members: string[]) {
      let set = sets.get(key);
      if (set === undefined) {
        set = new Set<string>();
        sets.set(key, set);
      }
      let added = 0;
      for (const member of members) {
        if (!set.has(member)) {
          set.add(member);
          added += 1;
        }
      }
      return added;
    },
    async expire() {
      return 1;
    }
  } as unknown as MinimalRedisHashClient;
}

function createMockQueue() {
  const added: Array<{
    name: string;
    data: Record<string, unknown>;
    opts?: Record<string, unknown> | undefined;
  }> = [];
  const queue = {
    add: vi.fn(
      async (name: string, data: Record<string, unknown>, opts?: Record<string, unknown>) => {
        added.push({ name, data, opts });
        return { id: opts?.jobId ?? `job_${added.length}`, name, data };
      }
    )
  } as unknown as Queue;
  return { queue, added };
}

describe("chained job lineage retry budgets", () => {
  it("enforces aggregate retry budget across branching child and retry jobs", async () => {
    const lineageId = generateLineageId();
    const store = new InMemoryLineageRetryBudgetStore({ defaultLimit: 4 });
    const deadLetter = createMockQueue();
    const indexQueue = createMockQueue();
    const searchQueue = createMockQueue();

    // 1. Root job consumes 1
    await enqueueResourceIndexing(
      indexQueue.queue,
      { resourceId: "res_1", versionId: "ver_1" },
      {
        jobId: "root-index-1",
        lineageId,
        retryBudget: { store, deadLetterQueue: deadLetter.queue, kind: "initial" }
      }
    );

    // 2. Branch A child job consumes 1 (total 2/4)
    await enqueueSearchSync(
      searchQueue.queue,
      { action: "mark_stale", resourceIds: ["res_1"] },
      {
        jobId: "branch-a-sync",
        lineageId,
        parentJobId: "root-index-1",
        retryBudget: { store, deadLetterQueue: deadLetter.queue, kind: "child" }
      }
    );

    // 3. Branch B child job consumes 1 (total 3/4)
    await enqueueSearchSync(
      searchQueue.queue,
      { action: "mark_stale", resourceIds: ["res_2"] },
      {
        jobId: "branch-b-sync",
        lineageId,
        parentJobId: "root-index-1",
        retryBudget: { store, deadLetterQueue: deadLetter.queue, kind: "child" }
      }
    );

    // 4. Branch A retries once (total 4/4)
    await enqueueSearchSync(
      searchQueue.queue,
      { action: "mark_stale", resourceIds: ["res_1"] },
      {
        jobId: "branch-a-sync",
        lineageId,
        parentJobId: "root-index-1",
        retryBudget: {
          store,
          deadLetterQueue: deadLetter.queue,
          kind: "retry",
          attemptNumber: 2
        }
      }
    );

    // 5. Branch B attempts to retry -> exceeds aggregate budget 4/4 -> dead-lettered!
    await expect(
      enqueueSearchSync(
        searchQueue.queue,
        { action: "mark_stale", resourceIds: ["res_2"] },
        {
          jobId: "branch-b-sync",
          lineageId,
          parentJobId: "root-index-1",
          retryBudget: {
            store,
            deadLetterQueue: deadLetter.queue,
            kind: "retry",
            attemptNumber: 2
          }
        }
      )
    ).rejects.toBeInstanceOf(RetryBudgetExhaustedError);

    expect(searchQueue.added).toHaveLength(3);
    expect(deadLetter.added).toHaveLength(1);
    expect(deadLetter.added[0]).toMatchObject({
      name: "workflow-retry-budget-exhausted",
      data: {
        lineageId,
        routedState: "dead_letter",
        settlementAmbiguityPreserved: false,
        budgetConsumed: 4,
        budgetLimit: 4
      }
    });

    const finalState = await store.get(lineageId);
    expect(finalState?.status).toBe("exhausted");
    expect(finalState?.routedState).toBe("dead_letter");
    expect(finalState?.consumed).toBe(4);
  });

  it("treats duplicate replay of the same job attempt as idempotent without double-charging", async () => {
    const lineageId = generateLineageId();
    const store = new InMemoryLineageRetryBudgetStore({ defaultLimit: 3 });

    const first = await store.consume({
      lineageId,
      jobId: "job-1",
      queueName: queueNames.resourceIndexing,
      kind: "initial",
      attemptNumber: 1
    });
    expect(first.allowed).toBe(true);
    expect(first.idempotentReplay).toBe(false);
    expect(first.state.consumed).toBe(1);

    // Exact replay of (job-1, initial, attempt 1) -> idempotent, still 1/3
    const replay = await store.consume({
      lineageId,
      jobId: "job-1",
      queueName: queueNames.resourceIndexing,
      kind: "initial",
      attemptNumber: 1
    });
    expect(replay.allowed).toBe(true);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.state.consumed).toBe(1);

    // Distinct retry attempt 2 -> consumes budget (2/3)
    const retryAttempt = await store.consume({
      lineageId,
      jobId: "job-1",
      queueName: queueNames.resourceIndexing,
      kind: "retry",
      attemptNumber: 2
    });
    expect(retryAttempt.allowed).toBe(true);
    expect(retryAttempt.idempotentReplay).toBe(false);
    expect(retryAttempt.state.consumed).toBe(2);
  });

  it("preserves budget state and exhausted status across worker restarts via Redis store", async () => {
    const redis = createFakeRedisCluster();
    const lineageId = generateLineageId();
    const deadLetter = createMockQueue();

    // Worker process 1 consumes 2 of 3 budget units before crashing/restarting
    const storeBeforeRestart = new RedisLineageRetryBudgetStore(redis, { defaultLimit: 3 });
    expect(
      (
        await storeBeforeRestart.consume({
          lineageId,
          jobId: "step-1",
          queueName: queueNames.resourceIndexing,
          kind: "initial",
          attemptNumber: 1
        })
      ).state.consumed
    ).toBe(1);
    expect(
      (
        await storeBeforeRestart.consume({
          lineageId,
          jobId: "step-2",
          queueName: queueNames.searchSync,
          kind: "child",
          attemptNumber: 1
        })
      ).state.consumed
    ).toBe(2);

    // Worker process 2 boots with a brand-new RedisLineageRetryBudgetStore instance
    const storeAfterRestart = new RedisLineageRetryBudgetStore(redis, { defaultLimit: 3 });
    const recoveredState = await storeAfterRestart.get(lineageId);
    expect(recoveredState?.consumed).toBe(2);
    expect(recoveredState?.remaining).toBe(1);

    // Replay of step-2 attempt 1 after restart is idempotent (still 2/3)
    const replayAfterRestart = await storeAfterRestart.consume({
      lineageId,
      jobId: "step-2",
      queueName: queueNames.searchSync,
      kind: "child",
      attemptNumber: 1
    });
    expect(replayAfterRestart.allowed).toBe(true);
    expect(replayAfterRestart.idempotentReplay).toBe(true);
    expect(replayAfterRestart.state.consumed).toBe(2);

    // Step-3 consumes the final unit (3/3)
    const allowedFinal = await enforceWorkerRetryBudget({
      job: {
        id: "step-3",
        name: "search-sync",
        data: { lineageId, parentJobId: "step-2" },
        attemptsMade: 0,
        log: vi.fn(async () => undefined)
      },
      queueName: queueNames.searchSync,
      payload: { resourceId: "res_1" },
      budgetStore: storeAfterRestart,
      deadLetterQueue: deadLetter.queue,
      budgetLimit: 3
    });
    expect(allowedFinal).toBe(true);

    // Step-3 retry attempt 2 exceeds budget (3/3) -> blocked and routed to dead_letter
    const exhausted = await enforceWorkerRetryBudget({
      job: {
        id: "step-3",
        name: "search-sync",
        data: { lineageId, parentJobId: "step-2" },
        attemptsMade: 1,
        log: vi.fn(async () => undefined)
      },
      queueName: queueNames.searchSync,
      payload: { resourceId: "res_1" },
      budgetStore: storeAfterRestart,
      deadLetterQueue: deadLetter.queue,
      budgetLimit: 3
    });
    expect(exhausted).toBe(false);
    expect(deadLetter.added).toHaveLength(1);
    expect((await storeAfterRestart.get(lineageId))?.routedState).toBe("dead_letter");
  });

  it("preserves settlement ambiguity for reconciliation when a payment workflow exhausts its budget", async () => {
    const lineageId = generateLineageId();
    const store = new InMemoryLineageRetryBudgetStore({ defaultLimit: 2 });
    const settlementQueue = createMockQueue();
    const deadLetter = createMockQueue();
    const markReconciliation = vi.fn(async () => undefined);

    // Attempt 1 & 2 consume budget (2/2)
    await enqueueSettlementConfirmation(
      settlementQueue.queue,
      {
        paymentAttemptId: "attempt_ambiguous_1",
        settlementId: "settlement_ambiguous_1",
        network: "stellar:testnet"
      },
      {
        lineageId,
        retryBudget: {
          store,
          deadLetterQueue: deadLetter.queue,
          kind: "recovery",
          attemptNumber: 1
        }
      }
    );

    const retryAllowed = await enforceWorkerRetryBudget({
      job: {
        id: "reconcile-attempt_ambiguous_1",
        name: "settlement-confirmation",
        data: { lineageId },
        attemptsMade: 1,
        log: vi.fn(async () => undefined)
      },
      queueName: queueNames.settlementConfirmation,
      payload: {
        paymentAttemptId: "attempt_ambiguous_1",
        settlementId: "settlement_ambiguous_1",
        network: "stellar:testnet"
      },
      budgetStore: store,
      deadLetterQueue: deadLetter.queue,
      budgetLimit: 2,
      onMarkSettlementReconciliation: markReconciliation
    });
    expect(retryAllowed).toBe(true);
    expect(markReconciliation).not.toHaveBeenCalled();

    // Attempt 3 exhausts budget -> routed to reconciliation_needs_review, preserving ambiguity
    const allowedAfterExhaustion = await enforceWorkerRetryBudget({
      job: {
        id: "reconcile-attempt_ambiguous_1",
        name: "settlement-confirmation",
        data: { lineageId },
        attemptsMade: 2,
        log: vi.fn(async () => undefined)
      },
      queueName: queueNames.settlementConfirmation,
      payload: {
        paymentAttemptId: "attempt_ambiguous_1",
        settlementId: "settlement_ambiguous_1",
        network: "stellar:testnet"
      },
      budgetStore: store,
      deadLetterQueue: deadLetter.queue,
      budgetLimit: 2,
      onMarkSettlementReconciliation: markReconciliation
    });

    expect(allowedAfterExhaustion).toBe(false);
    expect(markReconciliation).toHaveBeenCalledTimes(1);
    expect(markReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentAttemptId: "attempt_ambiguous_1",
        settlementId: "settlement_ambiguous_1"
      })
    );
    expect(deadLetter.added).toHaveLength(1);
    expect(deadLetter.added[0]).toMatchObject({
      name: "settlement-reconciliation-budget-exhausted",
      data: {
        lineageId,
        paymentAttemptId: "attempt_ambiguous_1",
        settlementId: "settlement_ambiguous_1",
        routedState: "reconciliation_needs_review",
        settlementAmbiguityPreserved: true,
        reconciliationRequired: true,
        budgetConsumed: 2,
        budgetLimit: 2
      }
    });

    const state = await store.get(lineageId);
    expect(state?.routedState).toBe("reconciliation_needs_review");
  });
});
