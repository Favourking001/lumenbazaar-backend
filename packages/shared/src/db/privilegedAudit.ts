import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { getCorrelationId } from "../correlation.js";
import {
  validatePrivilegedReason,
  type PrivilegedOperation,
  type PrivilegedReasonInput
} from "../privilegedReason.js";

export type MutationActor = {
  actorId: string;
  actorType: "seller" | "system";
  /**
   * Caller-supplied reason for the mutation. Validated against the
   * operation's allowlist here, at the persistence boundary, so an invalid
   * or missing reason aborts the enclosing transaction (fail closed).
   */
  reason: PrivilegedReasonInput;
};

export async function appendPrivilegedAudit(
  tx: Prisma.TransactionClient,
  action: PrivilegedOperation,
  targetId: string,
  actor: MutationActor,
  targetType: "resource" | "seller" = "resource"
) {
  // Validate before touching the chain: a missing or invalid reason code, or
  // an over-long note, rejects the mutation with no state change.
  const { reasonCode, reasonNote } = validatePrivilegedReason(action, actor.reason);
  // Serialize chain extension and hold the lock until the business transaction commits.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(728194107)`;
  const previous = await tx.privilegedMutationAudit.findFirst({ orderBy: { sequence: "desc" } });
  const data = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    actorId: actor.actorId,
    actorType: actor.actorType,
    action,
    targetId,
    targetType,
    // Store the stable reason code and the bounded, redacted note; never
    // arbitrary mutation input or credentials.
    reason: reasonCode,
    reasonNote,
    correlationId: getCorrelationId() ?? randomUUID(),
    outcome: "success",
    previousHash: previous?.recordHash ?? "GENESIS"
  };
  const recordHash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return tx.privilegedMutationAudit.create({ data: { ...data, recordHash } });
}
