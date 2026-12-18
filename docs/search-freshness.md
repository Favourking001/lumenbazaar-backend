# Search Result Freshness Enforcement

## Overview

This document describes the search result freshness policy that enforces maximum search index staleness. Search responses now explicitly track and report the age and freshness status of indexed data, ensuring clients can make informed decisions about result reliability.

## Problem Statement

Previously, search results could become arbitrarily stale without explicit indication. This created risk:

- Clients might rely on outdated resource information
- Changes to resources could take minutes or hours to surface
- Rebuilding or indexing failures could leave results unnoticed

## Solution

The freshness policy tracks:

1. **Source revision**: The catalog revision (resource version) that produced each indexed document
2. **Completion time**: Server timestamp when indexing was completed
3. **Maximum age threshold**: Configuration-driven policy (default: 5 minutes)

Search responses include a `freshness` field with:

```typescript
{
  status: "fresh" | "stale" | "rebuilding" | "unknown",
  ageMs?: number,        // Age in milliseconds (for fresh/stale)
  reason?: string        // Explanation if not fresh
}
```

## Freshness States

### Fresh
- Index completion time is within the configured maximum age
- Results are current and reliable
- Included in `freshness.ageMs`: actual age of index in milliseconds

**Example:**
```json
{
  "status": "fresh",
  "ageMs": 45000
}
```

### Stale
- Index completion time exceeds maximum age threshold
- Results may be outdated; use with caution
- Clients should consider forcing a rebuild or accepting degraded results

**Example:**
```json
{
  "status": "stale",
  "ageMs": 450000,
  "reason": "Index age (450000ms) exceeds maximum (300000ms)"
}
```

### Rebuilding
- Completion time is in the future (clock skew or in-progress indexing)
- Index is currently being rebuilt
- Results should be treated as transient

**Example:**
```json
{
  "status": "rebuilding",
  "ageMs": 0,
  "reason": "Index completion time is in the future (indexing in progress or clock skew)"
}
```

### Unknown
- No completion time recorded (e.g., legacy index without freshness metadata)
- Cannot determine age or reliability
- Treat results conservatively

**Example:**
```json
{
  "status": "unknown",
  "reason": "Index completion time not recorded"
}
```

## Configuration

### SEARCH_INDEX_MAX_AGE_MS

Environment variable controlling maximum acceptable index age.

**Type:** Integer (milliseconds)  
**Default:** `300000` (5 minutes)  
**Owner:** api, worker

**Example:**
```bash
# 10 minute threshold
SEARCH_INDEX_MAX_AGE_MS=600000

# 30 second threshold (strict freshness)
SEARCH_INDEX_MAX_AGE_MS=30000
```

Configuration is validated at startup:
- Must be a positive integer
- If provided, overrides default

## Implementation Details

### Database Schema

The `SearchDocument` model now includes:

```prisma
model SearchDocument {
  // ... existing fields ...
  
  sourceRevision    String?       // Resource version that produced this index
  completionTime    DateTime?     // Server time when indexing completed
  
  @@index([completionTime])       // For staleness queries
}
```

### Search Service Updates

The `SearchService` now:

1. **Tracks completion time** when indexing resources:
   ```typescript
   const document: SearchDocument = {
     // ...
     sourceRevision: resource.version.toString(),
     completionTime: new Date().toISOString(),
   };
   ```

2. **Checks freshness** on every search query:
   ```typescript
   const freshnessMetadatas = documents.map((doc) =>
     freshnessChecker.checkFreshness(
       doc?.completionTime ?? null,
       config.features.searchIndexMaxAgeMs
     )
   );
   ```

3. **Reports freshness** in search results:
   ```typescript
   {
     resources: [...],
     freshness: {
       status: "fresh",
       ageMs: 45000
     },
     // ...
   }
   ```

### Search Sync Worker Updates

The search sync worker (`searchSync.ts`) now records completion time and source revision when rebuilding:

```typescript
await db.searchDocument.upsert({
  // ...
  sourceRevision: resource.version.toString(),
  completionTime: new Date(),
  // ...
});
```

## Integration Tests

Comprehensive test coverage includes:

### Freshness Status Tests
- ✅ Fresh: within acceptable age
- ✅ Stale: exceeds maximum age
- ✅ Rebuilding: completion time in future
- ✅ Unknown: no completion time recorded

### Policy Enforcement Tests
- ✅ Configuration validation
- ✅ Different threshold values
- ✅ Boundary conditions (exactly at max age)
- ✅ Clock skew handling

### Integration Tests
- ✅ Search includes freshness metadata
- ✅ Freshness tracked across index rebuilds
- ✅ Source revision correlates with resource version
- ✅ Results degrade gracefully when stale

## Client Usage

### Checking Freshness

```typescript
const result = await searchService.search({ q: "weather" });

if (result.freshness.status === "fresh") {
  console.log(`Using fresh results (${result.freshness.ageMs}ms old)`);
} else if (result.freshness.status === "stale") {
  console.warn(`Results are stale (${result.freshness.ageMs}ms old)`);
  // Consider forcing rebuild or showing warning to user
} else if (result.freshness.status === "rebuilding") {
  console.info("Index is being rebuilt, results may be incomplete");
} else {
  console.warn("Index age unknown, treat results conservatively");
}

// Use results with appropriate caution based on freshness status
return result.resources;
```

### Handling Stale Results

```typescript
// Option 1: Wait and retry after configured threshold
if (result.freshness.status === "stale") {
  await new Promise(resolve => 
    setTimeout(resolve, SEARCH_INDEX_MAX_AGE_MS + 10000)
  );
  return searchService.search(query); // Retry
}

// Option 2: Show warning to user
if (result.freshness.status !== "fresh") {
  showWarning(`Search results may be outdated. Last updated: ${result.freshness.ageMs}ms ago`);
}

// Option 3: Trigger rebuild
if (result.freshness.status === "stale" || result.freshness.status === "unknown") {
  await triggerSearchRebuild();
}
```

## Monitoring and Alerting

### Metrics to Track

1. **Freshness distribution**: Histogram of `freshness.ageMs`
2. **Stale search rate**: Percentage of queries returning stale results
3. **Rebuild frequency**: How often staleness triggers rebuild
4. **Completion time accuracy**: Clock skew detection (rebuilding status)

### Alert Conditions

- Persistent stale results (> threshold for extended period)
- Rebuilding status (possible clock issues)
- Unknown freshness status (indexing issues)

## Security & Constraints

### Fail-Closed Behavior

- Unknown freshness is reported, not hidden
- Stale results are explicitly marked (never labeled as fresh)
- Clients are responsible for acting on freshness status

### Clock Skew Protection

The system detects and reports clock skew:
- Future completion times trigger "rebuilding" status
- Allows operator discovery of timing issues
- Does not fail search operations

### Data Integrity

- Source revision and completion time are immutable once set
- Freshness checks use server time only (not client time)
- No secrets or sensitive data in freshness metadata

## Migration Guide

### For Existing Deployments

1. Apply migration `34_add_search_freshness_tracking`
2. Existing search documents will have `completionTime = null` initially
3. These will report `status: "unknown"` until rebuilt
4. After rebuild, new documents will have completion times

### For New Deployments

- Schema includes freshness fields by default
- First index rebuild populates freshness metadata
- All subsequent searches report accurate freshness

## Performance Impact

### Query Impact

- Freshness check adds ~1ms per search (timestamp parsing + comparison)
- Index on `completionTime` enables efficient staleness queries
- Overall search latency impact: negligible

### Storage Impact

- Two new nullable fields per search document
- `sourceRevision`: string (typically 1-5 bytes)
- `completionTime`: datetime (8 bytes)
- Expected per-document overhead: < 50 bytes

## Backward Compatibility

- Existing search results without freshness metadata are handled gracefully
- Clients expecting old schema (without `freshness` field) will receive it
- No breaking changes to `SearchResult` structure

## Related Issues

- #236: Enforce maximum search result staleness

## References

- Configuration: `packages/shared/src/config.ts`
- Freshness policy: `packages/shared/src/freshness.ts`
- Search service: `apps/api/src/services/search.ts`
- Search worker: `apps/worker/src/workers/searchSync.ts`
- Migrations: `prisma/migrations/34_add_search_freshness_tracking/`
