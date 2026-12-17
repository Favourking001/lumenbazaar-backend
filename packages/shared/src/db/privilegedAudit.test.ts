import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { appendPrivilegedAudit } from "./privilegedAudit.js";

function fakeTx(create: ReturnType<typeof vi.fn>) {
  const lock = vi.fn(async () => 1);
  const tx = {
    $executeRaw: lock,
    privilegedMutationAudit: { findFirst: async () => ({ recordHash: "prior" }), create }
  } as unknown as Prisma.TransactionClient;
  return { tx, lock };
}

it("locks chain extension and hashes only explicit audit evidence", async () => {
  const create = vi.fn(async (input: { data: Record<string, unknown> }) => input.data);
  const { tx, lock } = fakeTx(create);
  await appendPrivilegedAudit(tx, "resource.update", "resource-1", {
    actorId: "seller-1",
    actorType: "seller",
    reason: { reasonCode: "moderation_action", reasonNote: "token=supersecretvalue" }
  });
  expect(lock).toHaveBeenCalledOnce();
  const data = create.mock.calls[0]![0].data;
  const { recordHash, ...evidence } = data;
  expect(recordHash).toBe(createHash("sha256").update(JSON.stringify(evidence)).digest("hex"));
  expect(data).toMatchObject({
    previousHash: "prior",
    actorId: "seller-1",
    action: "resource.update",
    targetType: "resource",
    reason: "moderation_action",
    outcome: "success"
  });
  // The note is persisted bounded and redacted.
  expect(data.reasonNote).not.toContain("supersecretvalue");
  expect(data.reasonNote).toContain("[redacted]");
  expect(Object.keys(data)).not.toContain("metadata");
});

it("persists seller operations against the seller target", async () => {
  const create = vi.fn(async (input: { data: Record<string, unknown> }) => input.data);
  const { tx } = fakeTx(create);
  await appendPrivilegedAudit(
    tx,
    "seller.suspend",
    "seller-1",
    {
      actorId: "internal",
      actorType: "system",
      reason: { reasonCode: "policy_violation" }
    },
    "seller"
  );
  expect(create.mock.calls[0]![0].data).toMatchObject({
    action: "seller.suspend",
    targetId: "seller-1",
    targetType: "seller",
    reason: "policy_violation",
    reasonNote: null
  });
});

it("rejects a missing or invalid reason before locking or writing", async () => {
  const create = vi.fn(async (input: { data: Record<string, unknown> }) => input.data);
  const { tx, lock } = fakeTx(create);
  await expect(
    appendPrivilegedAudit(tx, "resource.rollback", "r", {
      actorId: "internal",
      actorType: "system",
      reason: {}
    })
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(
    appendPrivilegedAudit(tx, "resource.rollback", "r", {
      actorId: "internal",
      actorType: "system",
      reason: { reasonCode: "policy_violation" }
    })
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(
    appendPrivilegedAudit(tx, "resource.rollback", "r", {
      actorId: "internal",
      actorType: "system",
      reason: { reasonCode: "defective_update", reasonNote: "x".repeat(501) }
    })
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  expect(lock).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("propagates failed audit writes to abort the enclosing transaction", async () => {
  const tx = {
    $executeRaw: async () => 1,
    privilegedMutationAudit: {
      findFirst: async () => null,
      create: async () => {
        throw new Error("audit unavailable");
      }
    }
  } as unknown as Prisma.TransactionClient;
  await expect(
    appendPrivilegedAudit(tx, "resource.rollback", "r", {
      actorId: "internal",
      actorType: "system",
      reason: { reasonCode: "defective_update" }
    })
  ).rejects.toThrow("audit unavailable");
});
