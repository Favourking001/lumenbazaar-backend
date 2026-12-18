import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  generateLineageId,
  getLineageId,
  runWithLineageContext,
  runWithNewLineageContext,
  isValidLineageId,
  validateLineageIds,
  createChildLineageContext,
  extractLineageIds
} from "@lumenbazaar/shared";

describe("Lineage ID utilities", () => {
  describe("generateLineageId", () => {
    it("should generate valid UUID v4 format", () => {
      const id = generateLineageId();
      expect(isValidLineageId(id)).toBe(true);
      // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
      expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)).toBe(true);
    });

    it("should generate unique IDs on successive calls", () => {
      const id1 = generateLineageId();
      const id2 = generateLineageId();
      expect(id1).not.toBe(id2);
    });
  });

  describe("runWithLineageContext", () => {
    it("should set lineage context in async scope", async () => {
      const lineageId = generateLineageId();
      
      let contextLineageId: string | undefined;
      await runWithLineageContext(lineageId, async () => {
        contextLineageId = getLineageId();
      });

      expect(contextLineageId).toBe(lineageId);
    });

    it("should return callback result", async () => {
      const result = await runWithLineageContext(generateLineageId(), async () => {
        return "test-result";
      });

      expect(result).toBe("test-result");
    });

    it("should propagate lineage context through nested async calls", async () => {
      const lineageId = generateLineageId();
      const results: Array<string | undefined> = [];

      await runWithLineageContext(lineageId, async () => {
        results.push(getLineageId());

        await Promise.resolve();
        results.push(getLineageId());

        await new Promise(resolve => setTimeout(resolve, 10));
        results.push(getLineageId());
      });

      expect(results).toEqual([lineageId, lineageId, lineageId]);
    });

    it("should isolate contexts across separate calls", async () => {
      const lineageId1 = generateLineageId();
      const lineageId2 = generateLineageId();
      const results: Array<string | undefined> = [];

      await Promise.all([
        runWithLineageContext(lineageId1, async () => {
          results.push(getLineageId());
        }),
        runWithLineageContext(lineageId2, async () => {
          results.push(getLineageId());
        })
      ]);

      expect(results.sort()).toEqual([lineageId1, lineageId2].sort());
    });
  });

  describe("runWithNewLineageContext", () => {
    it("should generate and set new lineage context", async () => {
      let contextLineageId: string | undefined;

      await runWithNewLineageContext(async () => {
        contextLineageId = getLineageId();
      });

      expect(contextLineageId).toBeDefined();
      expect(isValidLineageId(contextLineageId)).toBe(true);
    });
  });

  describe("isValidLineageId", () => {
    it("should accept valid UUID v4", () => {
      const id = generateLineageId();
      expect(isValidLineageId(id)).toBe(true);
    });

    it("should reject invalid formats", () => {
      expect(isValidLineageId("not-a-uuid")).toBe(false);
      expect(isValidLineageId("00000000-0000-0000-0000-000000000000")).toBe(false); // Not v4
      expect(isValidLineageId("00000000-0000-1000-8000-000000000000")).toBe(false); // Not v4
      expect(isValidLineageId("")).toBe(false);
      expect(isValidLineageId(123)).toBe(false);
      expect(isValidLineageId(null)).toBe(false);
      expect(isValidLineageId(undefined)).toBe(false);
    });
  });

  describe("validateLineageIds", () => {
    it("should accept valid lineageId and parentJobId", () => {
      const lineageId = generateLineageId();
      const parentJobId = "parent-job-123";

      const errors = validateLineageIds(lineageId, parentJobId);
      expect(errors).toHaveLength(0);
    });

    it("should accept undefined values", () => {
      const errors = validateLineageIds(undefined, undefined);
      expect(errors).toHaveLength(0);
    });

    it("should accept null values", () => {
      const errors = validateLineageIds(null, null);
      expect(errors).toHaveLength(0);
    });

    it("should reject invalid lineageId format", () => {
      const errors = validateLineageIds("not-a-uuid", "parent-job");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toMatch(/lineageId must be a valid UUID v4/);
    });

    it("should reject empty parentJobId", () => {
      const lineageId = generateLineageId();
      const errors = validateLineageIds(lineageId, "");
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toMatch(/must be non-empty/);
    });

    it("should reject parentJobId exceeding max length", () => {
      const lineageId = generateLineageId();
      const longJobId = "x".repeat(129); // Max is 128
      const errors = validateLineageIds(lineageId, longJobId);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toMatch(/exceeds max length/);
    });

    it("should reject non-string parentJobId", () => {
      const lineageId = generateLineageId();
      const errors = validateLineageIds(lineageId, 123);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toMatch(/must be a string/);
    });
  });

  describe("createChildLineageContext", () => {
    it("should create child context with parent lineageId", () => {
      const parentLineageId = generateLineageId();
      const parentJobId = "parent-job-123";

      const context = createChildLineageContext(parentLineageId, parentJobId);

      expect(context.lineageId).toBe(parentLineageId);
      expect(context.parentJobId).toBe(parentJobId);
    });
  });

  describe("extractLineageIds", () => {
    it("should extract lineageId and parentJobId from job data", () => {
      const lineageId = generateLineageId();
      const parentJobId = "parent-job-123";
      const jobData = {
        lineageId,
        parentJobId,
        someOtherField: "value"
      };

      const result = extractLineageIds(jobData);

      expect(result.lineageId).toBe(lineageId);
      expect(result.parentJobId).toBe(parentJobId);
    });

    it("should return undefined for missing fields", () => {
      const jobData = {
        someOtherField: "value"
      };

      const result = extractLineageIds(jobData);

      expect(result.lineageId).toBeUndefined();
      expect(result.parentJobId).toBeUndefined();
    });

    it("should ignore non-string values", () => {
      const jobData = {
        lineageId: 123,
        parentJobId: { nested: "object" },
        someOtherField: "value"
      };

      const result = extractLineageIds(jobData);

      expect(result.lineageId).toBeUndefined();
      expect(result.parentJobId).toBeUndefined();
    });
  });

  describe("Context isolation", () => {
    it("should not leak context outside of runWithLineageContext", async () => {
      const outsideContext = getLineageId();
      const lineageId = generateLineageId();

      await runWithLineageContext(lineageId, async () => {
        expect(getLineageId()).toBe(lineageId);
      });

      const afterContext = getLineageId();
      expect(afterContext).toBe(outsideContext);
    });
  });
});
