import { type FastifyInstance } from "fastify";
import type { AuditLogService } from "../services/audit.js";

/**
 * Audit verification endpoints for tamper-evident chain validation.
 * These endpoints support compliance, forensics, and incident response.
 */
export async function registerAuditVerificationRoutes(
  app: FastifyInstance,
  auditService: AuditLogService
) {
  /**
   * GET /audit/checkpoints
   * Returns checkpoint records for hash chain verification.
   * Excludes sensitive actor and metadata information.
   *
   * Query parameters:
   *  - fromSequence: (optional) Start from specific sequence number
   *
   * Response: Array of checkpoint records with hashes for verification.
   * Does not expose actor details, metadata content, or correlation IDs.
   */
  app.get("/audit/checkpoints", async (request, reply) => {
    const fromSequence = request.query.fromSequence ? Number(request.query.fromSequence) : undefined;

    try {
      const checkpoints = await auditService.getCheckpoint(fromSequence);
      return reply.send({
        success: true,
        checkpoints,
        count: checkpoints.length
      });
    } catch (error) {
      return reply.code(500).send({
        success: false,
        error: "Failed to retrieve checkpoints"
      });
    }
  });

  /**
   * POST /audit/verify
   * Verify the integrity of the entire audit chain.
   * Detects tampering, deletion, insertion, or reordering of records.
   *
   * Response: Verification result indicating chain integrity status.
   * If broken, returns details about where the chain breaks.
   */
  app.post("/audit/verify", async (request, reply) => {
    try {
      const verification = await auditService.verifyChain();

      return reply.send({
        success: true,
        verification,
        isValid: verification.isValid
      });
    } catch (error) {
      return reply.code(500).send({
        success: false,
        error: "Failed to verify audit chain"
      });
    }
  });

  /**
   * GET /audit/chain/status
   * Get quick status of audit chain integrity.
   * Lightweight check for monitoring and alerting.
   *
   * Response: Boolean indicating if chain is valid.
   */
  app.get("/audit/chain/status", async (request, reply) => {
    try {
      const verification = await auditService.verifyChain();

      return reply.send({
        success: true,
        chainValid: verification.isValid,
        hasIssues: !verification.isValid
      });
    } catch (error) {
      return reply.code(500).send({
        success: false,
        chainValid: false,
        error: "Unable to determine chain status"
      });
    }
  });
}
