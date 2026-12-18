# Background Job Lineage IDs Implementation

## Overview

This document describes the implementation of stable lineage IDs for tracking payment and catalog workflows across chained background jobs.

## Feature Summary

Operators can now follow a complete workflow across parent, child, retry, and recovery jobs using a stable opaque lineage identifier. The feature enables operators to correlate all related jobs in a workflow without exposing customer or payment data.

## Design

### Lineage ID (lineageId)
- **Format**: UUID v4 (opaque, 36 characters)
- **Generation**: Created once at workflow entry point
- **Propagation**: Same across all parent, child, retry, and recovery jobs
- **Purpose**: Identifies a complete workflow (e.g., all jobs related to a single payment settlement or catalog indexing operation)
- **Redaction**: Safe to log/expose in traces - no customer data

### Parent Job ID (parentJobId)
- **Format**: String, max 128 characters (BullMQ jobId limit)
- **Recording**: Set only for child and retry jobs
- **Purpose**: Tracks immediate parent only (prevents unbounded chains)
- **Bounds**: Chains are always limited to: root → child or retry (parentJobId limited to immediate parent)

### Location in Job Envelope
```typescript
{
  schemaVersion: "1.1.0",          // Updated from 1.0.0 (non-breaking MINOR)
  schemaId: "settlement-confirmation",
  payload: {...},
  traceparent?: string,             // Existing W3C trace context
  lineageId?: string,               // NEW: UUID, same across workflow
  parentJobId?: string              // NEW: Immediate parent jobId only
}
```

## Implementation Details

### Schema Changes

#### File: `apps/worker/src/schemas.ts`
- Updated `JOB_SCHEMA_VERSION` from "1.0.0" to "1.1.0" (non-breaking MINOR change)
- Updated `jobEnvelopeSchema` to include optional `lineageId` and `parentJobId` fields
- Updated `quarantineJobDataSchema` to preserve lineage context in dead-letter queue

#### File: `apps/worker/src/validation.ts`
- Updated `createJobEnvelope()` function signature to accept optional `lineageId` and `parentJobId`
- Updated `createQuarantineJob()` function signature to preserve lineage IDs

### Lineage Utilities

#### File: `packages/shared/src/lineage.ts` (NEW)
Core utilities for lineage tracking:

**Generation & Context Propagation**:
- `generateLineageId()`: Generates new UUID v4
- `runWithLineageContext(lineageId, callback)`: Runs callback with lineage context in async scope
- `runWithNewLineageContext(callback)`: Runs callback with auto-generated lineage context
- `getLineageContext()`: Retrieves current lineage context (for automatic inheritance)
- `getLineageId()`: Gets lineageId from current context

**Validation**:
- `isValidLineageId(value)`: Validates UUID v4 format
- `validateLineageIds(lineageId, parentJobId)`: Returns array of validation errors
- `createChildLineageContext()`: Creates context for child job with parent lineageId
- `extractLineageIds()`: Safely extracts lineageId/parentJobId from job data

### Job Enqueueing

#### File: `apps/worker/src/jobQueue.ts`
Updated all enqueue functions to support lineage propagation:

```typescript
export async function enqueueSettlementConfirmation(
  queue: Queue,
  data: SettlementConfirmationJobData,
  {
    delayMs = 5000,
    maxAttempts = 8,
    lineageId?,      // NEW: Optional explicit lineageId
    parentJobId?     // NEW: Optional parent jobId
  } = {}
)
```

**Automatic Context Inheritance**:
- Updated `createEnvelopeWithTraceparent()` helper to:
  1. Check async context for lineageId if not explicitly provided (`getLineageId()`)
  2. Pass lineageId/parentJobId to `createJobEnvelope()`
  3. Enable implicit propagation without explicit parameter passing

**Enqueue functions updated**:
- `enqueueSettlementConfirmation()`
- `enqueueResourceIndexing()`
- `enqueueSearchSync()`
- `enqueueSearchDriftScan()`
- `enqueueNetworkHealth()`
- `enqueueReceiptFinalizer()`
- `enqueueStalePaymentCleanup()`
- `enqueueWebhookDelivery()`

### Job Handlers

#### File: `apps/worker/src/workers/searchDrift.ts`
Implements lineage propagation for fan-out repairs and continuation jobs:

- `handleSearchDrift()`:
  - Extracts `lineageId` and `parentJobId` from parent job
  - Passes to `scanCatalogBatch()` and `scanIndexBatch()`

- `scanCatalogBatch()` and `scanIndexBatch()`:
  - Enqueues child repairs with parent's lineageId
  - Sets `parentJobId` to current job ID
  - Enqueues continuation jobs with same lineageId

#### File: `apps/worker/src/workers/settlementConfirmation.ts`
Implements lineage recovery on worker restart:

- `resumePendingSettlements()`:
  - Reuses settlement's `correlationId` as `lineageId`
  - Maintains workflow continuity after restart
  - Ensures pending settlements resume in same lineage chain

### Job Validation & Logging

#### File: `apps/worker/src/worker.ts`

**Lineage Validation** in `validateJobPayload()`:
- Calls `validateLineageIds()` to check format
- Logs validation warnings (non-blocking) for operator visibility
- Fail-open for lineage (logs warning), fail-closed for envelope (quarantine)

**Lineage in Traces** in `traceWorkerJob()`:
- Extracts `lineageId` and `parentJobId` from job data
- Includes as span attributes: `app.lineage.id`, `app.parent_job.id`
- Enables correlation in distributed tracing systems

#### File: `apps/worker/src/workers/searchDrift.ts`
Enhanced logging:
- Includes `[lineageId: ...]` in job log messages
- Enables operators to correlate logs during investigation

### Quarantine Route

#### File: `apps/worker/src/quarantine.ts`
Updated `quarantineInvalidJob()` to preserve lineage context:
- Accepts `lineageId` and `parentJobId` parameters
- Stores in `quarantineJobDataSchema`
- Enables correlation during dead-letter queue investigation

## Workflow Patterns

### Root Job (Initial Enqueue)
```
API request handler
  → runWithLineageContext(newLineageId, async () => {
      await enqueueSettlementConfirmation(...)  // Inherits lineageId from context
    })
  → Job envelope: { lineageId: UUID, parentJobId: undefined }
```

### Child Job (Fan-out Repairs)
```
searchDrift handler (parent job)
  → Extract parent.lineageId and parent.id
  → for each repair:
      await enqueueResourceIndexing(queue, data, {
        lineageId: parent.lineageId,      // Inherit from parent
        parentJobId: parent.id            // Set to parent's jobId
      })
  → Child envelope: { lineageId: UUID (same), parentJobId: "parent-job-123" }
```

### Continuation Job (Cursor-based)
```
searchDrift batch complete, more data exists
  → Extract parent.lineageId and parent.id
  → await enqueueSearchSync(queue, nextBatch, {
      lineageId: parent.lineageId,      // Same as parent
      parentJobId: parent.id            // Set to parent
    })
  → Continuation envelope: { lineageId: UUID (same), parentJobId: "parent-drift-scan" }
```

### Recovery Job (Restart)
```
Worker startup: resumePendingSettlements()
  → For each pending settlement:
      lineageId = settlement.correlationId (from original API request)
      await enqueueSettlementConfirmation(..., { lineageId })
  → Recovered envelope: { lineageId: UUID (from db), parentJobId: undefined }
```

## Backward Compatibility

### Non-Breaking MINOR Version Change
- Schema version: 1.0.0 → 1.1.0
- Both `lineageId` and `parentJobId` are optional fields
- Old jobs (1.0.0 without lineageId) continue to process normally
- Version compatibility check: same MAJOR version = compatible

### Handling Old Jobs
- Pre-feature jobs have no `lineageId` - appears as `undefined` in validation
- Validation treats `undefined` as valid (no lineage tracking)
- Job processing continues without breaking
- Operators see warning logs only if lineageId present but invalid

## Testing

### Unit Tests: `apps/worker/src/lineage.test.ts`
- Lineage ID generation and UUID validation
- Async context propagation and isolation
- Context inheritance in nested async calls
- Lineage ID and parent job ID validation
- Extraction from job data

### Integration Tests: `apps/worker/src/jobLineageIntegration.test.ts`
- Root job enqueueing with implicit lineage context
- Root job enqueueing with explicit lineageId (override context)
- Child job enqueueing with propagation
- Continuation jobs maintaining lineageId
- Fan-out repairs maintaining lineage through multiple children
- Envelope structure with and without lineage
- Backward compatibility with pre-feature jobs

## Logging & Observability

### Job Logs
- Lineage ID included in job log messages for investigation
- Format: `[lineageId: UUID]` appended to log entries
- Redacted lineageId if validation issues detected

### Trace Spans
- `app.lineage.id`: UUID of the workflow
- `app.parent_job.id`: Parent job ID (if set)
- Correlates entire workflow in distributed tracing systems

### Metrics (Future)
- Optional: Track jobs per lineageId for correlation metrics
- Not implemented in initial release (avoid high cardinality)
- Recommendation: Use trace context instead for lineage metrics

## Security & Data Privacy

### No Customer Data in Lineage IDs
- UUIDs are opaque (no PII encoding)
- Safe to log in full (no redaction needed)
- Cannot be reverse-engineered to customer info

### Quarantine Preservation
- Dead-letter queue captures `lineageId` for investigation
- No customer-facing data exposed in quarantine records
- Operators can correlate failures across job chains

## Files Modified

### Core Implementation
- `apps/worker/src/schemas.ts`: Updated schema version and envelope definition
- `apps/worker/src/validation.ts`: Updated envelope and quarantine creation
- `apps/worker/src/jobQueue.ts`: Updated all enqueue functions
- `apps/worker/src/worker.ts`: Added validation and tracing
- `apps/worker/src/quarantine.ts`: Updated quarantine routing
- `packages/shared/src/lineage.ts`: NEW - lineage utilities (non-code module)
- `packages/shared/src/index.ts`: Added lineage export

### Job Handlers
- `apps/worker/src/workers/searchDrift.ts`: Updated for lineage propagation
- `apps/worker/src/workers/settlementConfirmation.ts`: Updated recovery

### Tests
- `apps/worker/src/lineage.test.ts`: NEW - unit tests
- `apps/worker/src/jobLineageIntegration.test.ts`: NEW - integration tests

## Verification

### No Database Migrations Required
- Lineage IDs are stored in job envelopes (BullMQ queue), not database
- Job data is ephemeral (removed after completion by default)
- No schema changes needed

### No API Changes Required
- Lineage tracking is internal to job system
- No API endpoints expose lineageId
- No OpenAPI specification updates needed

### No Infrastructure Changes Required
- Uses existing BullMQ queue infrastructure
- Uses existing Redis backend
- No new services or storage required

## Future Enhancements

1. **Lineage Dashboard**: Web UI to visualize workflow chains by lineageId
2. **Lineage Metrics**: Prometheus metrics tracking job lineage correlation
3. **Lineage API**: Endpoint to query job chain by lineageId (operator use)
4. **Lineage TTL**: Prune old lineage data from queue logs after retention period
5. **Multi-Level Parents**: Track full ancestry chain (optional, adds overhead)

## References

- **Job Queue System**: `apps/worker/src/jobQueue.ts`
- **Worker Backend**: `apps/worker/src/worker.ts`
- **Job Schemas**: `apps/worker/src/schemas.ts`
- **Lineage Utilities**: `packages/shared/src/lineage.ts`
- **Search Drift Handler**: `apps/worker/src/workers/searchDrift.ts`
- **Settlement Recovery**: `apps/worker/src/workers/settlementConfirmation.ts`
