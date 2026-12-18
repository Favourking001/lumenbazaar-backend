import { type Queue } from "bullmq";
import { type Redis } from "ioredis";

import { redactSensitiveText } from "@lumenbazaar/shared";

import { type QueueName, queueNames } from "./queues.js";

export const DEFAULT_LINEAGE_RETRY_BUDGET = 12;
export const MAX_LINEAGE_RETRY_BUDGET = 1000;
export const DEFAULT_LINEAGE_BUDGET_TTL_SECONDS = 7 * 24 * 60 * 60;

export type BudgetConsumptionKind = "initial" | "child" | "retry" | "recovery";

export type LineageBudgetStatus = "active" | "exhausted";

export type ExhaustedWorkflowState = "dead_letter" | "reconciliation_needs_review";

export type LineageJobConsumption = {
  queue: string;
  kind: BudgetConsumptionKind;
  consumed: number;
};

export type LineageBudgetState = {
  lineageId: string;
  limit: number;
  consumed: number;
  remaining: number;
  status: LineageBudgetStatus;
  exhaustedAt?: string;
  exhaustedByJobId?: string;
  exhaustedQueue?: QueueName;
  routedState?: ExhaustedWorkflowState;
  updatedAt: string;
  jobs: Record<string, LineageJobConsumption>;
};

export type BudgetConsumeRequest = {
  lineageId: string;
  jobId: string;
  queueName: QueueName;
  kind: BudgetConsumptionKind;
  /**
   * 1-based attempt number for this job. Combined with `(jobId, kind)` to make
   * duplicate replay of the exact same job attempt idempotent.
   */
  attemptNumber?: number;
  /** Units of budget to consume for this step (default: 1). */
  cost?: number;
  /** Override workflow-level limit when initializing a new lineage record. */
  limit?: number;
};

export type BudgetConsumeResult = {
  allowed: boolean;
  state: LineageBudgetState;
  idempotentReplay: boolean;
};

export type LineageRetryBudgetStore = {
  consume(request: BudgetConsumeRequest): Promise<BudgetConsumeResult>;
  get(lineageId: string): Promise<LineageBudgetState | undefined>;
  markRouted(
    lineageId: string,
    routedState: ExhaustedWorkflowState
  ): Promise<LineageBudgetState | undefined>;
};

export class RetryBudgetExhaustedError extends Error {
  readonly lineageId: string;
  readonly limit: number;
  readonly consumed: number;
  readonly routedState: ExhaustedWorkflowState;
  readonly settlementAmbiguityPreserved: boolean;

  constructor(params: {
    lineageId: string;
    limit: number;
    consumed: number;
    routedState: ExhaustedWorkflowState;
    settlementAmbiguityPreserved: boolean;
  }) {
    super(
      `Workflow retry budget exhausted for lineage ${params.lineageId} (${params.consumed}/${params.limit}); routed to ${params.routedState}.`
    );
    this.name = "RetryBudgetExhaustedError";
    this.lineageId = params.lineageId;
    this.limit = params.limit;
    this.consumed = params.consumed;
    this.routedState = params.routedState;
    this.settlementAmbiguityPreserved = params.settlementAmbiguityPreserved;
  }
}

export function normalizeLineageRetryBudget(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LINEAGE_RETRY_BUDGET;
  }
  const truncated = Math.trunc(limit);
  if (truncated < 1 || truncated > MAX_LINEAGE_RETRY_BUDGET) {
    throw new Error(
      `Lineage retry budget must be between 1 and ${MAX_LINEAGE_RETRY_BUDGET}. Got: ${limit}`
    );
  }
  return truncated;
}

type StoredLineageRecord = {
  state: LineageBudgetState;
  seenStepKeys: Set<string>;
};

function stepIdempotencyKey(request: BudgetConsumeRequest): string {
  const attempt = Math.max(1, Math.trunc(request.attemptNumber ?? 1));
  return `${request.queueName}:${request.jobId}:${request.kind}:${attempt}`;
}

function normalizeCost(cost: number | undefined): number {
  if (cost === undefined) {
    return 1;
  }
  if (!Number.isInteger(cost) || cost < 1) {
    throw new Error(`Retry budget cost must be a positive integer. Got: ${cost}`);
  }
  return cost;
}

function cloneState(state: LineageBudgetState): LineageBudgetState {
  return {
    ...state,
    jobs: Object.fromEntries(
      Object.entries(state.jobs).map(([jobId, entry]) => [jobId, { ...entry }])
    )
  };
}

/**
 * In-memory lineage retry budget store for unit tests and local in-memory
 * workers. Supports snapshot/restore for deterministic restart testing.
 */
export class InMemoryLineageRetryBudgetStore implements LineageRetryBudgetStore {
  private readonly records = new Map<string, StoredLineageRecord>();
  private readonly defaultLimit: number;
  private readonly now: () => Date;

  constructor(options: { defaultLimit?: number; now?: () => Date } = {}) {
    this.defaultLimit = normalizeLineageRetryBudget(options.defaultLimit);
    this.now = options.now ?? (() => new Date());
  }

  async consume(request: BudgetConsumeRequest): Promise<BudgetConsumeResult> {
    const cost = normalizeCost(request.cost);
    const nowIso = this.now().toISOString();
    const stepKey = stepIdempotencyKey(request);

    let record = this.records.get(request.lineageId);
    if (record === undefined) {
      const limit = normalizeLineageRetryBudget(request.limit ?? this.defaultLimit);
      record = {
        state: {
          lineageId: request.lineageId,
          limit,
          consumed: 0,
          remaining: limit,
          status: "active",
          updatedAt: nowIso,
          jobs: {}
        },
        seenStepKeys: new Set<string>()
      };
      this.records.set(request.lineageId, record);
    }

    if (record.seenStepKeys.has(stepKey)) {
      return {
        allowed: record.state.status === "active",
        state: cloneState(record.state),
        idempotentReplay: true
      };
    }

    if (record.state.status === "exhausted" || record.state.consumed + cost > record.state.limit) {
      record.state.status = "exhausted";
      record.state.remaining = Math.max(0, record.state.limit - record.state.consumed);
      record.state.exhaustedAt ??= nowIso;
      record.state.exhaustedByJobId ??= request.jobId;
      record.state.exhaustedQueue ??= request.queueName;
      record.state.updatedAt = nowIso;
      return {
        allowed: false,
        state: cloneState(record.state),
        idempotentReplay: false
      };
    }

    record.seenStepKeys.add(stepKey);
    record.state.consumed += cost;
    record.state.remaining = Math.max(0, record.state.limit - record.state.consumed);
    record.state.updatedAt = nowIso;
    const existingJob = record.state.jobs[request.jobId];
    record.state.jobs[request.jobId] = {
      queue: request.queueName,
      kind: request.kind,
      consumed: (existingJob?.consumed ?? 0) + cost
    };

    return {
      allowed: true,
      state: cloneState(record.state),
      idempotentReplay: false
    };
  }

  async get(lineageId: string): Promise<LineageBudgetState | undefined> {
    const record = this.records.get(lineageId);
    return record === undefined ? undefined : cloneState(record.state);
  }

  async markRouted(
    lineageId: string,
    routedState: ExhaustedWorkflowState
  ): Promise<LineageBudgetState | undefined> {
    const record = this.records.get(lineageId);
    if (record === undefined) {
      return undefined;
    }
    record.state.status = "exhausted";
    record.state.routedState = routedState;
    record.state.updatedAt = this.now().toISOString();
    return cloneState(record.state);
  }
}

export type MinimalRedisHashClient = Pick<
  Redis,
  "hgetall" | "hset" | "sismember" | "sadd" | "expire" | "hincrby"
>;

/**
 * Redis-backed lineage retry budget store. Persists workflow budget counters,
 * idempotency step keys, and routed terminal states in Redis so retry budgets
 * survive worker restarts and horizontal scaling.
 */
export class RedisLineageRetryBudgetStore implements LineageRetryBudgetStore {
  private readonly defaultLimit: number;
  private readonly ttlSeconds: number;
  private readonly keyPrefix: string;
  private readonly now: () => Date;

  constructor(
    private readonly redis: MinimalRedisHashClient,
    options: {
      defaultLimit?: number;
      ttlSeconds?: number;
      keyPrefix?: string;
      now?: () => Date;
    } = {}
  ) {
    this.defaultLimit = normalizeLineageRetryBudget(options.defaultLimit);
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_LINEAGE_BUDGET_TTL_SECONDS;
    this.keyPrefix = options.keyPrefix ?? "lumenbazaar:retry-budget";
    this.now = options.now ?? (() => new Date());
  }

  private stateKey(lineageId: string): string {
    return `${this.keyPrefix}:state:${lineageId}`;
  }

  private stepsKey(lineageId: string): string {
    return `${this.keyPrefix}:steps:${lineageId}`;
  }

  private jobsKey(lineageId: string): string {
    return `${this.keyPrefix}:jobs:${lineageId}`;
  }

  async consume(request: BudgetConsumeRequest): Promise<BudgetConsumeResult> {
    const cost = normalizeCost(request.cost);
    const nowIso = this.now().toISOString();
    const stateKey = this.stateKey(request.lineageId);
    const stepsKey = this.stepsKey(request.lineageId);
    const jobsKey = this.jobsKey(request.lineageId);
    const stepKey = stepIdempotencyKey(request);

    const existing = await this.redis.hgetall(stateKey);
    const limit =
      existing.limit !== undefined
        ? normalizeLineageRetryBudget(Number(existing.limit))
        : normalizeLineageRetryBudget(request.limit ?? this.defaultLimit);

    if (existing.limit === undefined) {
      await this.redis.hset(stateKey, {
        lineageId: request.lineageId,
        limit: String(limit),
        consumed: "0",
        status: "active",
        updatedAt: nowIso
      });
      await this.redis.expire(stateKey, this.ttlSeconds);
    }

    const alreadyRecorded = (await this.redis.sismember(stepsKey, stepKey)) === 1;
    if (alreadyRecorded) {
      const state = (await this.get(request.lineageId))!;
      return {
        allowed: state.status === "active",
        state,
        idempotentReplay: true
      };
    }

    const currentStatus = (existing.status as LineageBudgetStatus | undefined) ?? "active";
    const currentConsumed = Number(existing.consumed ?? 0);

    if (currentStatus === "exhausted" || currentConsumed + cost > limit) {
      await this.redis.hset(stateKey, {
        status: "exhausted",
        exhaustedAt: existing.exhaustedAt ?? nowIso,
        exhaustedByJobId: existing.exhaustedByJobId ?? request.jobId,
        exhaustedQueue: existing.exhaustedQueue ?? request.queueName,
        updatedAt: nowIso
      });
      await this.redis.expire(stateKey, this.ttlSeconds);
      const state = (await this.get(request.lineageId))!;
      return {
        allowed: false,
        state,
        idempotentReplay: false
      };
    }

    // Atomically increment consumed budget and verify bound under concurrency
    const newConsumed = await this.redis.hincrby(stateKey, "consumed", cost);
    if (newConsumed > limit) {
      await this.redis.hincrby(stateKey, "consumed", -cost);
      await this.redis.hset(stateKey, {
        status: "exhausted",
        exhaustedAt: existing.exhaustedAt ?? nowIso,
        exhaustedByJobId: existing.exhaustedByJobId ?? request.jobId,
        exhaustedQueue: existing.exhaustedQueue ?? request.queueName,
        updatedAt: nowIso
      });
      await this.redis.expire(stateKey, this.ttlSeconds);
      const state = (await this.get(request.lineageId))!;
      return {
        allowed: false,
        state,
        idempotentReplay: false
      };
    }

    await this.redis.sadd(stepsKey, stepKey);
    await this.redis.expire(stepsKey, this.ttlSeconds);

    const existingJobs = await this.redis.hgetall(jobsKey);
    const prevJob = existingJobs[request.jobId]
      ? (JSON.parse(existingJobs[request.jobId]!) as LineageJobConsumption)
      : undefined;
    const nextJob: LineageJobConsumption = {
      queue: request.queueName,
      kind: request.kind,
      consumed: (prevJob?.consumed ?? 0) + cost
    };
    await this.redis.hset(jobsKey, { [request.jobId]: JSON.stringify(nextJob) });
    await this.redis.expire(jobsKey, this.ttlSeconds);
    await this.redis.hset(stateKey, { updatedAt: nowIso });
    await this.redis.expire(stateKey, this.ttlSeconds);

    const state = (await this.get(request.lineageId))!;
    return {
      allowed: true,
      state,
      idempotentReplay: false
    };
  }

  async get(lineageId: string): Promise<LineageBudgetState | undefined> {
    const raw = await this.redis.hgetall(this.stateKey(lineageId));
    if (raw.limit === undefined) {
      return undefined;
    }
    const limit = Number(raw.limit);
    const consumed = Number(raw.consumed ?? 0);
    const rawJobs = await this.redis.hgetall(this.jobsKey(lineageId));
    const jobs: Record<string, LineageJobConsumption> = {};
    for (const [jobId, serialized] of Object.entries(rawJobs)) {
      jobs[jobId] = JSON.parse(serialized) as LineageJobConsumption;
    }

    return {
      lineageId,
      limit,
      consumed,
      remaining: Math.max(0, limit - consumed),
      status: (raw.status as LineageBudgetStatus | undefined) ?? "active",
      ...(raw.exhaustedAt === undefined ? {} : { exhaustedAt: raw.exhaustedAt }),
      ...(raw.exhaustedByJobId === undefined ? {} : { exhaustedByJobId: raw.exhaustedByJobId }),
      ...(raw.exhaustedQueue === undefined
        ? {}
        : { exhaustedQueue: raw.exhaustedQueue as QueueName }),
      ...(raw.routedState === undefined
        ? {}
        : { routedState: raw.routedState as ExhaustedWorkflowState }),
      updatedAt: raw.updatedAt ?? this.now().toISOString(),
      jobs
    };
  }

  async markRouted(
    lineageId: string,
    routedState: ExhaustedWorkflowState
  ): Promise<LineageBudgetState | undefined> {
    const stateKey = this.stateKey(lineageId);
    const existing = await this.redis.hgetall(stateKey);
    if (existing.limit === undefined) {
      return undefined;
    }
    await this.redis.hset(stateKey, {
      status: "exhausted",
      routedState,
      updatedAt: this.now().toISOString()
    });
    await this.redis.expire(stateKey, this.ttlSeconds);
    return this.get(lineageId);
  }
}

export function isSettlementWorkflow(
  queueName: QueueName,
  payload: Record<string, unknown>
): boolean {
  if (
    queueName === queueNames.settlementConfirmation ||
    queueName === queueNames.receiptFinalizer
  ) {
    return true;
  }
  return typeof payload.paymentAttemptId === "string" || typeof payload.settlementId === "string";
}

export type RouteExhaustedWorkflowParams = {
  store: LineageRetryBudgetStore;
  deadLetterQueue?: Pick<Queue, "add">;
  lineageId: string;
  parentJobId?: string;
  sourceJobId: string;
  sourceQueue: QueueName;
  jobName: string;
  payload: Record<string, unknown>;
  state: LineageBudgetState;
  traceparent?: string;
  onMarkSettlementReconciliation?: (params: {
    paymentAttemptId: string;
    settlementId?: string;
    reason: string;
  }) => Promise<void>;
};

export type RouteExhaustedWorkflowResult = {
  routedState: ExhaustedWorkflowState;
  settlementAmbiguityPreserved: boolean;
  deadLetterJobId: string;
};

/**
 * Route an exhausted workflow deterministically to either a settlement
 * reconciliation review state (preserving on-chain settlement ambiguity) or
 * the dead-letter queue for non-settlement workflows.
 */
export async function routeExhaustedWorkflow(
  params: RouteExhaustedWorkflowParams
): Promise<RouteExhaustedWorkflowResult> {
  const settlement = isSettlementWorkflow(params.sourceQueue, params.payload);
  const routedState: ExhaustedWorkflowState = settlement
    ? "reconciliation_needs_review"
    : "dead_letter";

  const reason = redactSensitiveText(
    settlement
      ? `Workflow retry budget exhausted (${params.state.consumed}/${params.state.limit}) for lineage ${params.lineageId}; settlement ambiguity preserved for manual reconciliation.`
      : `Workflow retry budget exhausted (${params.state.consumed}/${params.state.limit}) for lineage ${params.lineageId}.`
  );

  const deadLetterJobId = `budget-exhausted-${params.lineageId}`;

  if (params.deadLetterQueue !== undefined) {
    await params.deadLetterQueue.add(
      settlement ? "settlement-reconciliation-budget-exhausted" : "workflow-retry-budget-exhausted",
      {
        lineageId: params.lineageId,
        ...(params.parentJobId === undefined ? {} : { parentJobId: params.parentJobId }),
        ...(params.traceparent === undefined ? {} : { traceparent: params.traceparent }),
        sourceJobId: params.sourceJobId,
        sourceQueue: params.sourceQueue,
        sourceJobName: params.jobName,
        routedState,
        settlementAmbiguityPreserved: settlement,
        reconciliationRequired: settlement,
        ...(typeof params.payload.paymentAttemptId === "string"
          ? { paymentAttemptId: params.payload.paymentAttemptId }
          : {}),
        ...(typeof params.payload.settlementId === "string"
          ? { settlementId: params.payload.settlementId }
          : {}),
        budgetConsumed: params.state.consumed,
        budgetLimit: params.state.limit,
        reason,
        routedAt: new Date().toISOString()
      },
      {
        jobId: deadLetterJobId,
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false
      }
    );
  }

  if (
    settlement &&
    params.onMarkSettlementReconciliation !== undefined &&
    typeof params.payload.paymentAttemptId === "string"
  ) {
    await params.onMarkSettlementReconciliation({
      paymentAttemptId: params.payload.paymentAttemptId,
      ...(typeof params.payload.settlementId === "string"
        ? { settlementId: params.payload.settlementId }
        : {}),
      reason
    });
  }

  await params.store.markRouted(params.lineageId, routedState);

  return {
    routedState,
    settlementAmbiguityPreserved: settlement,
    deadLetterJobId
  };
}

export type WorkerRetryBudgetJobLike = {
  id?: string | number | undefined;
  name: string;
  data: Record<string, unknown>;
  attemptsMade?: number | undefined;
  log: (row: string) => Promise<unknown>;
};

/**
 * Enforce workflow-level retry budget at worker execution time. Returns `true`
 * when the job is allowed to execute, or `false` after deterministically
 * routing the exhausted lineage to dead-letter / settlement reconciliation.
 */
export async function enforceWorkerRetryBudget(params: {
  job: WorkerRetryBudgetJobLike;
  queueName: QueueName;
  payload: Record<string, unknown>;
  budgetStore: LineageRetryBudgetStore;
  deadLetterQueue: Pick<Queue, "add">;
  budgetLimit?: number;
  onMarkSettlementReconciliation?: (params: {
    paymentAttemptId: string;
    settlementId?: string;
    reason: string;
  }) => Promise<void>;
}): Promise<boolean> {
  const lineageId =
    typeof params.job.data.lineageId === "string" ? params.job.data.lineageId : undefined;
  if (lineageId === undefined) {
    return true;
  }

  const parentJobId =
    typeof params.job.data.parentJobId === "string" ? params.job.data.parentJobId : undefined;
  const traceparent =
    typeof params.job.data.traceparent === "string" ? params.job.data.traceparent : undefined;
  const attemptsMade = Math.max(0, params.job.attemptsMade ?? 0);
  const kind: BudgetConsumptionKind =
    attemptsMade > 0
      ? "retry"
      : params.queueName === queueNames.settlementConfirmation ||
          params.queueName === queueNames.receiptFinalizer
        ? "recovery"
        : parentJobId !== undefined
          ? "child"
          : "initial";

  const result = await params.budgetStore.consume({
    lineageId,
    jobId: String(params.job.id ?? params.job.name),
    queueName: params.queueName,
    kind,
    attemptNumber: attemptsMade + 1,
    ...(params.budgetLimit === undefined ? {} : { limit: params.budgetLimit })
  });

  if (result.allowed) {
    return true;
  }

  const routed = await routeExhaustedWorkflow({
    store: params.budgetStore,
    deadLetterQueue: params.deadLetterQueue,
    lineageId,
    ...(parentJobId === undefined ? {} : { parentJobId }),
    sourceJobId: String(params.job.id ?? params.job.name),
    sourceQueue: params.queueName,
    jobName: params.job.name,
    payload: params.payload,
    state: result.state,
    ...(traceparent === undefined ? {} : { traceparent }),
    ...(params.onMarkSettlementReconciliation === undefined
      ? {}
      : { onMarkSettlementReconciliation: params.onMarkSettlementReconciliation })
  });

  await params.job.log(
    `Workflow retry budget exhausted for lineage ${lineageId} (${result.state.consumed}/${result.state.limit}); routed to ${routed.routedState}.`
  );
  return false;
}
