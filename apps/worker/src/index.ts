/**
 * Public entry point for the worker package.
 *
 * The worker is an application, not a library, but its job-payload schemas
 * are re-exported by `@lumenbazaar/shared` so API code can validate job
 * envelopes without depending on the worker package directly. This entry
 * point exposes exactly those schemas and the envelope validation helpers
 * that `@lumenbazaar/shared` re-exports.
 */
export * from "./schemas.js";
export {
  parseVersion,
  isVersionCompatible,
  validateEnvelope,
  validatePayload,
  validateJobEnvelope,
  createJobEnvelope,
  createQuarantineJob,
  validateBatch,
  type PayloadValidationError,
  type ValidationResult
} from "./validation.js";
