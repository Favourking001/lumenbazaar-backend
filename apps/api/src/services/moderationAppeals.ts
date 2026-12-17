import { randomUUID } from "node:crypto";

import { z } from "zod";

import { LumenError, type Resource } from "@lumenbazaar/shared";

import { type AuditLogService } from "./audit.js";
import { type InMemoryResourceStore } from "./resources.js";

/**
 * Resource moderation appeal lifecycle (issue #149).
 *
 * State machine:
 *
 *   (reviewer quarantines resource)
 *   submitted ──▶ under_review ──▶ accepted   (resource restored to its
 *      │               │                        pre-quarantine status)
 *      │               ├──────────▶ rejected   (resource stays quarantined)
 *      │               └──────────▶ withdrawn  (resource stays quarantined)
 *      ├──────────────▶ accepted / rejected    (reviewer may decide without
 *      └──────────────▶ withdrawn               an explicit review start)
 *
 * `accepted`, `rejected`, and `withdrawn` are terminal: no transition out
 * of them is valid, so a decided appeal can never be re-decided. Submitting,
 * reviewing, rejecting, or withdrawing an appeal never changes the resource
 * status — a quarantined resource stays unavailable until an explicit
 * accepted decision, and acceptance restores only the pre-quarantine
 * status (never more than was published before).
 *
 * Permissions are separated by actor kind: sellers submit and withdraw
 * appeals for their own quarantined resources; reviewers quarantine,
 * start review, and decide. Neither kind can perform the other's actions,
 * and a reviewer whose id equals the owning seller id is rejected.
 *
 * Every transition is appended to an immutable history (see
 * ResourceModerationAppealTransition): stores expose no way to update or
 * delete a recorded transition, and the database rejects such writes with
 * a trigger.
 */

export const APPEAL_STATUSES = [
  "submitted",
  "under_review",
  "accepted",
  "rejected",
  "withdrawn"
] as const;
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

export const OPEN_APPEAL_STATUSES: readonly AppealStatus[] = ["submitted", "under_review"];

/** Valid transitions; terminal states map to no outgoing transitions. */
export const APPEAL_TRANSITIONS: Record<AppealStatus, readonly AppealStatus[]> = {
  submitted: ["under_review", "accepted", "rejected", "withdrawn"],
  under_review: ["accepted", "rejected", "withdrawn"],
  accepted: [],
  rejected: [],
  withdrawn: []
};

export function isValidAppealTransition(from: AppealStatus, to: AppealStatus): boolean {
  return APPEAL_TRANSITIONS[from].includes(to);
}

export const QUARANTINE_REASON_CODES = [
  "policy_violation",
  "duplicate_content",
  "unsafe_target",
  "suspected_fraud",
  "other"
] as const;
export type QuarantineReasonCode = (typeof QUARANTINE_REASON_CODES)[number];

export const APPEAL_REASON_CODES = [
  "factual_error",
  "policy_misapplied",
  "remediated",
  "ownership_verified",
  "other"
] as const;
export type AppealReasonCode = (typeof APPEAL_REASON_CODES)[number];

export const DECISION_REASON_CODES = [
  "appeal_upheld",
  "remediation_verified",
  "policy_violation_confirmed",
  "insufficient_evidence",
  "duplicate_appeal",
  "other"
] as const;
export type DecisionReasonCode = (typeof DECISION_REASON_CODES)[number];

/** Seller actor: may submit/withdraw appeals for its own resources only. */
export type SellerActor = { kind: "seller"; sellerId: string };
/** Reviewer actor: may quarantine resources and review/decide appeals. */
export type ReviewerActor = { kind: "reviewer"; reviewerId: string };
export type ModerationActor = SellerActor | ReviewerActor;

export type ModerationAppeal = {
  id: string;
  resourceId: string;
  sellerId: string;
  status: AppealStatus;
  reasonCode: AppealReasonCode;
  statement: string;
  idempotencyKey: string;
  reviewerId: string | null;
  decisionReasonCode: DecisionReasonCode | null;
  decisionNote: string | null;
  decidedAt: string | null;
  withdrawnAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ModerationAppealTransition = {
  id: string;
  appealId: string;
  fromStatus: AppealStatus | null;
  toStatus: AppealStatus;
  actorType: "seller" | "reviewer";
  actorId: string;
  reasonCode: string;
  note: string | null;
  idempotencyKey: string | null;
  createdAt: string;
};

export type AppealWithHistory = {
  appeal: ModerationAppeal;
  transitions: ModerationAppealTransition[];
};

export type SubmitAppealInput = {
  reasonCode: AppealReasonCode;
  statement: string;
  idempotencyKey: string;
};

export type TransitionAppealInput = {
  toStatus: AppealStatus;
  actorType: "seller" | "reviewer";
  actorId: string;
  reasonCode: string;
  note?: string | undefined;
  idempotencyKey?: string | undefined;
};

/**
 * Persistence for appeals. Implementations must make each operation atomic:
 * the state check and the mutation happen together, so concurrent
 * submissions/decisions cannot both win, and a transition plus its history
 * row (plus the resource release on acceptance) commit or fail together.
 * `replayed: true` means an idempotency key matched an earlier identical
 * request and nothing was changed.
 */
export type ModerationAppealStore = {
  quarantineResource: (resourceId: string, reasonCode: QuarantineReasonCode) => Promise<Resource>;
  submitAppeal: (
    resourceId: string,
    sellerId: string,
    input: SubmitAppealInput
  ) => Promise<{ appeal: ModerationAppeal; replayed: boolean }>;
  transitionAppeal: (
    appealId: string,
    input: TransitionAppealInput
  ) => Promise<{ appeal: ModerationAppeal; replayed: boolean }>;
  getAppeal: (appealId: string) => Promise<ModerationAppeal | undefined>;
  listAppealsForResource: (resourceId: string) => Promise<ModerationAppeal[]>;
  listTransitions: (appealId: string) => Promise<ModerationAppealTransition[]>;
  /** Owning seller of a resource, for seller-scoped reads. */
  resourceSellerId: (resourceId: string) => Promise<string | undefined>;
};

const idempotencyKeySchema = z.string().trim().min(8).max(128);

export const quarantineResourceSchema = z.object({
  reasonCode: z.enum(QUARANTINE_REASON_CODES)
});

export const submitAppealSchema = z.object({
  reasonCode: z.enum(APPEAL_REASON_CODES),
  statement: z.string().trim().min(1).max(4000),
  idempotencyKey: idempotencyKeySchema
});

export const withdrawAppealSchema = z.object({
  reasonCode: z.enum(APPEAL_REASON_CODES).optional(),
  note: z.string().trim().max(2000).optional(),
  idempotencyKey: idempotencyKeySchema.optional()
});

export const startReviewSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  idempotencyKey: idempotencyKeySchema.optional()
});

export const decideAppealSchema = z.object({
  decision: z.enum(["accepted", "rejected"]),
  reasonCode: z.enum(DECISION_REASON_CODES),
  note: z.string().trim().max(2000).optional(),
  idempotencyKey: idempotencyKeySchema.optional()
});

export class ModerationAppealService {
  constructor(
    private readonly store: ModerationAppealStore,
    private readonly auditLogService?: AuditLogService
  ) {}

  /** Reviewer-only: move a resource into quarantine (unavailable). */
  async quarantineResource(resourceId: string, actor: ModerationActor, input: unknown) {
    const reviewer = requireReviewer(actor, "quarantine a resource");
    const { reasonCode } = quarantineResourceSchema.parse(input);
    const resource = await this.store.quarantineResource(resourceId, reasonCode);
    await this.auditLogService?.record({
      action: "resource.quarantined",
      actorType: "reviewer",
      actorId: reviewer.reviewerId,
      targetType: "resource",
      targetId: resource.id,
      metadata: { reasonCode, statusBeforeQuarantine: resource.statusBeforeQuarantine ?? null }
    });
    return resource;
  }

  /**
   * Seller-only: appeal a quarantined resource the seller owns. The
   * resource stays quarantined; submission never republishes it. Replaying
   * the same idempotency key with the same payload returns the original
   * appeal; the same key with a different payload is a conflict.
   */
  async submitAppeal(resourceId: string, actor: ModerationActor, input: unknown) {
    const seller = requireSeller(actor, "submit an appeal");
    const parsed = submitAppealSchema.parse(input);
    const { appeal, replayed } = await this.store.submitAppeal(resourceId, seller.sellerId, parsed);
    if (!replayed) {
      await this.auditLogService?.record({
        action: "resource.appeal.submitted",
        actorType: "seller",
        actorId: seller.sellerId,
        targetType: "resource_moderation_appeal",
        targetId: appeal.id,
        metadata: { resourceId, reasonCode: appeal.reasonCode }
      });
    }
    return appeal;
  }

  /** Reviewer-only: mark an open appeal as under review. */
  async startReview(appealId: string, actor: ModerationActor, input: unknown = {}) {
    const reviewer = requireReviewer(actor, "review an appeal");
    const parsed = startReviewSchema.parse(input ?? {});
    await this.requireAppealNotOwnedByReviewer(appealId, reviewer);
    const { appeal, replayed } = await this.store.transitionAppeal(appealId, {
      toStatus: "under_review",
      actorType: "reviewer",
      actorId: reviewer.reviewerId,
      reasonCode: "review_started",
      note: parsed.note,
      idempotencyKey: parsed.idempotencyKey
    });
    if (!replayed) {
      await this.audit("resource.appeal.review_started", reviewer.reviewerId, appeal, {
        reasonCode: "review_started"
      });
    }
    return appeal;
  }

  /**
   * Reviewer-only decision. `accepted` restores the pre-quarantine status;
   * `rejected` leaves the resource quarantined. Concurrent decisions are
   * resolved by the store: exactly one wins, the other gets a conflict
   * (or the original result when it replays the same idempotency key).
   */
  async decideAppeal(appealId: string, actor: ModerationActor, input: unknown) {
    const reviewer = requireReviewer(actor, "decide an appeal");
    const parsed = decideAppealSchema.parse(input);
    await this.requireAppealNotOwnedByReviewer(appealId, reviewer);
    const { appeal, replayed } = await this.store.transitionAppeal(appealId, {
      toStatus: parsed.decision,
      actorType: "reviewer",
      actorId: reviewer.reviewerId,
      reasonCode: parsed.reasonCode,
      note: parsed.note,
      idempotencyKey: parsed.idempotencyKey
    });
    if (!replayed) {
      await this.audit(`resource.appeal.${parsed.decision}`, reviewer.reviewerId, appeal, {
        reasonCode: parsed.reasonCode
      });
    }
    return appeal;
  }

  /** Seller-only: withdraw the seller's own open appeal. Resource stays quarantined. */
  async withdrawAppeal(appealId: string, actor: ModerationActor, input: unknown = {}) {
    const seller = requireSeller(actor, "withdraw an appeal");
    const parsed = withdrawAppealSchema.parse(input ?? {});
    const existing = await this.requireAppeal(appealId);
    if (existing.sellerId !== seller.sellerId) {
      throw new LumenError("FORBIDDEN", "Seller does not own this appeal.");
    }
    const { appeal, replayed } = await this.store.transitionAppeal(appealId, {
      toStatus: "withdrawn",
      actorType: "seller",
      actorId: seller.sellerId,
      reasonCode: parsed.reasonCode ?? "other",
      note: parsed.note,
      idempotencyKey: parsed.idempotencyKey
    });
    if (!replayed) {
      await this.auditLogService?.record({
        action: "resource.appeal.withdrawn",
        actorType: "seller",
        actorId: seller.sellerId,
        targetType: "resource_moderation_appeal",
        targetId: appeal.id,
        metadata: { resourceId: appeal.resourceId, reasonCode: parsed.reasonCode ?? "other" }
      });
    }
    return appeal;
  }

  /** Owning seller or any reviewer may read an appeal and its history. */
  async getAppeal(appealId: string, actor: ModerationActor): Promise<AppealWithHistory> {
    const appeal = await this.requireAppeal(appealId);
    if (actor.kind === "seller" && appeal.sellerId !== actor.sellerId) {
      throw new LumenError("FORBIDDEN", "Seller does not own this appeal.");
    }
    return { appeal, transitions: await this.store.listTransitions(appealId) };
  }

  /** Owning seller or any reviewer may list a resource's appeals. */
  async listAppealsForResource(resourceId: string, actor: ModerationActor) {
    if (actor.kind === "seller") {
      const owner = await this.store.resourceSellerId(resourceId);
      if (owner === undefined) {
        throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
      }
      if (owner !== actor.sellerId) {
        throw new LumenError("FORBIDDEN", "Seller does not own this resource.");
      }
    }
    return this.store.listAppealsForResource(resourceId);
  }

  private async requireAppeal(appealId: string) {
    const appeal = await this.store.getAppeal(appealId);
    if (appeal === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Moderation appeal was not found.", {
        details: { appealId }
      });
    }
    return appeal;
  }

  private async requireAppealNotOwnedByReviewer(appealId: string, reviewer: ReviewerActor) {
    const appeal = await this.requireAppeal(appealId);
    if (appeal.sellerId === reviewer.reviewerId) {
      throw new LumenError(
        "FORBIDDEN",
        "A reviewer cannot review an appeal for their own resource."
      );
    }
    return appeal;
  }

  private async audit(
    action: string,
    reviewerId: string,
    appeal: ModerationAppeal,
    metadata: Record<string, unknown>
  ) {
    await this.auditLogService?.record({
      action,
      actorType: "reviewer",
      actorId: reviewerId,
      targetType: "resource_moderation_appeal",
      targetId: appeal.id,
      metadata: { resourceId: appeal.resourceId, ...metadata }
    });
  }
}

function requireSeller(actor: ModerationActor, action: string): SellerActor {
  if (actor.kind !== "seller") {
    throw new LumenError("FORBIDDEN", `Reviewers cannot ${action}; that is a seller action.`);
  }
  return actor;
}

function requireReviewer(actor: ModerationActor, action: string): ReviewerActor {
  if (actor.kind !== "reviewer") {
    throw new LumenError("FORBIDDEN", `Sellers cannot ${action}; that is a reviewer action.`);
  }
  return actor;
}

/** Error for an invalid state transition; unsupported states fail closed. */
export function invalidAppealTransition(from: string, to: AppealStatus): LumenError {
  return new LumenError("CONFLICT", `Appeal cannot move from ${from} to ${to}.`, {
    details: { fromStatus: from, toStatus: to }
  });
}

export function assertValidAppealTransition(from: string, to: AppealStatus): AppealStatus {
  if (!(APPEAL_STATUSES as readonly string[]).includes(from)) {
    throw invalidAppealTransition(from, to);
  }
  const current = from as AppealStatus;
  if (!isValidAppealTransition(current, to)) {
    throw invalidAppealTransition(from, to);
  }
  return current;
}

/**
 * In-memory appeal store. Each method body is synchronous once entered (no
 * awaits between check and mutation), so concurrent calls cannot interleave
 * and exactly one of two competing transitions wins — the same rule the
 * Prisma store enforces with conditional updates in a transaction.
 * Transition history is append-only and handed out as frozen copies.
 */
export class InMemoryModerationAppealStore implements ModerationAppealStore {
  private readonly appeals = new Map<string, ModerationAppeal>();
  private readonly transitions: ModerationAppealTransition[] = [];

  constructor(private readonly resourceStore: InMemoryResourceStore) {}

  async quarantineResource(resourceId: string, reasonCode: QuarantineReasonCode) {
    return this.resourceStore.quarantineResourceSync(resourceId, reasonCode);
  }

  async submitAppeal(resourceId: string, sellerId: string, input: SubmitAppealInput) {
    const replay = [...this.appeals.values()].find(
      (appeal) => appeal.sellerId === sellerId && appeal.idempotencyKey === input.idempotencyKey
    );
    if (replay !== undefined) {
      if (
        replay.resourceId !== resourceId ||
        replay.reasonCode !== input.reasonCode ||
        replay.statement !== input.statement
      ) {
        throw new LumenError(
          "CONFLICT",
          "Idempotency key was already used for a different appeal submission."
        );
      }
      return { appeal: { ...replay }, replayed: true };
    }

    const resource = this.resourceStore.peekResource(resourceId);
    if (resource === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Resource was not found.");
    }
    if (resource.sellerId !== sellerId) {
      throw new LumenError("FORBIDDEN", "Seller does not own this resource.");
    }
    if (resource.status !== "quarantined") {
      throw new LumenError("CONFLICT", "Only a quarantined resource can be appealed.", {
        details: { resourceId, status: resource.status }
      });
    }
    const open = [...this.appeals.values()].some(
      (appeal) => appeal.resourceId === resourceId && OPEN_APPEAL_STATUSES.includes(appeal.status)
    );
    if (open) {
      throw new LumenError("CONFLICT", "An open appeal already exists for this resource.", {
        details: { resourceId }
      });
    }

    const now = new Date().toISOString();
    const appeal: ModerationAppeal = {
      id: `appeal_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      resourceId,
      sellerId,
      status: "submitted",
      reasonCode: input.reasonCode,
      statement: input.statement,
      idempotencyKey: input.idempotencyKey,
      reviewerId: null,
      decisionReasonCode: null,
      decisionNote: null,
      decidedAt: null,
      withdrawnAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now
    };
    this.appeals.set(appeal.id, appeal);
    this.appendTransition({
      appealId: appeal.id,
      fromStatus: null,
      toStatus: "submitted",
      actorType: "seller",
      actorId: sellerId,
      reasonCode: input.reasonCode,
      note: null,
      idempotencyKey: input.idempotencyKey
    });
    // Deliberately no resource mutation: submission never republishes.
    return { appeal: { ...appeal }, replayed: false };
  }

  async transitionAppeal(appealId: string, input: TransitionAppealInput) {
    const appeal = this.appeals.get(appealId);
    if (appeal === undefined) {
      throw new LumenError("RESOURCE_NOT_FOUND", "Moderation appeal was not found.", {
        details: { appealId }
      });
    }
    if (input.idempotencyKey !== undefined) {
      const replay = this.transitions.find(
        (transition) =>
          transition.appealId === appealId && transition.idempotencyKey === input.idempotencyKey
      );
      if (replay !== undefined) {
        if (replay.toStatus !== input.toStatus || replay.actorId !== input.actorId) {
          throw new LumenError(
            "CONFLICT",
            "Idempotency key was already used for a different appeal transition."
          );
        }
        return { appeal: { ...appeal }, replayed: true };
      }
    }

    const fromStatus = assertValidAppealTransition(appeal.status, input.toStatus);
    // Validate the resource effect before mutating anything, so acceptance
    // and release commit together or not at all.
    if (input.toStatus === "accepted") {
      const resource = this.resourceStore.peekResource(appeal.resourceId);
      if (resource === undefined || resource.status !== "quarantined") {
        throw new LumenError("CONFLICT", "Resource is no longer quarantined.", {
          details: { resourceId: appeal.resourceId, status: resource?.status ?? null }
        });
      }
    }

    const now = new Date().toISOString();
    const updated: ModerationAppeal = {
      ...appeal,
      status: input.toStatus,
      version: appeal.version + 1,
      updatedAt: now,
      ...(input.actorType === "reviewer" ? { reviewerId: input.actorId } : {}),
      ...(input.toStatus === "accepted" || input.toStatus === "rejected"
        ? {
            decisionReasonCode: input.reasonCode as DecisionReasonCode,
            decisionNote: input.note ?? null,
            decidedAt: now
          }
        : {}),
      ...(input.toStatus === "withdrawn" ? { withdrawnAt: now } : {})
    };
    this.appeals.set(appealId, updated);
    this.appendTransition({
      appealId,
      fromStatus,
      toStatus: input.toStatus,
      actorType: input.actorType,
      actorId: input.actorId,
      reasonCode: input.reasonCode,
      note: input.note ?? null,
      idempotencyKey: input.idempotencyKey ?? null
    });
    if (input.toStatus === "accepted") {
      this.resourceStore.releaseResourceQuarantineSync(appeal.resourceId);
    }
    return { appeal: { ...updated }, replayed: false };
  }

  async getAppeal(appealId: string) {
    const appeal = this.appeals.get(appealId);
    return appeal === undefined ? undefined : { ...appeal };
  }

  async listAppealsForResource(resourceId: string) {
    return [...this.appeals.values()]
      .filter((appeal) => appeal.resourceId === resourceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((appeal) => ({ ...appeal }));
  }

  async listTransitions(appealId: string) {
    return this.transitions
      .filter((transition) => transition.appealId === appealId)
      .map((transition) => Object.freeze({ ...transition }));
  }

  async resourceSellerId(resourceId: string) {
    return this.resourceStore.peekResource(resourceId)?.sellerId;
  }

  private appendTransition(
    input: Omit<ModerationAppealTransition, "id" | "createdAt">
  ): ModerationAppealTransition {
    const transition: ModerationAppealTransition = Object.freeze({
      id: `appeal_transition_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      ...input,
      createdAt: new Date().toISOString()
    });
    this.transitions.push(transition);
    return transition;
  }
}
