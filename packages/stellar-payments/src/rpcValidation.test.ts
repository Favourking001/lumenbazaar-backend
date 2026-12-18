import { describe, it, expect } from "vitest";

import {
  validateGetLatestLedgerResponse,
  validateGetTransactionResponse,
  validateSendTransactionResponse,
  validateNetworkConsistency,
  validateResponseSize,
  RpcValidationError,
  RpcValidationErrorKind
} from "./rpcValidation.js";

// ─── Fixtures ───────────────────────────────────────────────────────────

const validGetLatestLedgerResponse = {
  jsonrpc: "2.0",
  result: {
    id: "aabbccdd",
    protocolVersion: 20,
    sequence: 1234567,
    closedAt: "2025-01-15T10:30:45Z"
  },
  id: 1
};

const validGetTransactionResponse = {
  jsonrpc: "2.0",
  result: {
    status: "SUCCESS",
    latestLedger: 1234570,
    latestLedgerCloseTime: 1705318800,
    oldestLedger: 1234500,
    oldestLedgerCloseTime: 1705316000,
    id: "txid123",
    ledger: 1234567,
    createdAt: 1705318200,
    applicationOrder: 0,
    feeBump: false,
    envelope: "AAAAAgAA...",
    result: {
      txResultCode: "txSUCCESS",
      results: []
    },
    returnValue: "AAAADwAAAAE..."
  },
  id: 1
};

const validSendTransactionResponse = {
  jsonrpc: "2.0",
  result: {
    id: "txid123",
    hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    status: "PENDING"
  },
  id: 1
};

// ─── validateGetLatestLedgerResponse ──────────────────────────────────

describe("validateGetLatestLedgerResponse", () => {
  it("accepts valid response", () => {
    const result = validateGetLatestLedgerResponse(validGetLatestLedgerResponse);
    expect(result.sequence).toBe(1234567);
    expect(result.protocolVersion).toBe(20);
  });

  it("rejects response with missing jsonrpc field", () => {
    const invalid = { ...validGetLatestLedgerResponse };
    delete (invalid as Partial<typeof invalid>).jsonrpc;

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects response with missing result field", () => {
    const invalid = { ...validGetLatestLedgerResponse };
    delete (invalid as Partial<typeof invalid>).result;

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects response with missing sequence", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result
      }
    };
    delete (invalid.result as Partial<typeof invalid.result>).sequence;

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects sequence of zero", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        sequence: 0
      }
    };

    const err = expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE
    });
  });

  it("rejects negative sequence", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        sequence: -1
      }
    };

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects negative protocol version", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        protocolVersion: -1
      }
    };

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects closedAt far in the future", () => {
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 10);

    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        closedAt: futureDate.toISOString()
      }
    };

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("rejects invalid ISO 8601 timestamp", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        closedAt: "not-a-valid-timestamp"
      }
    };

    expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(RpcValidationError);
  });

  it("includes validation details in error", () => {
    const invalid = {
      jsonrpc: "2.0",
      result: {
        id: "aabbccdd",
        protocolVersion: "not a number",
        sequence: 1234567,
        closedAt: "2025-01-15T10:30:45Z"
      },
      id: 1
    };

    const err = expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MALFORMED
    });
  });

  it("fixtures: missing, extra, malformed fields", () => {
    // Missing fields covered above. Test extra fields (should be allowed by zod)
    const withExtra = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        extraField: "allowed"
      }
    };
    expect(() => validateGetLatestLedgerResponse(withExtra)).not.toThrow();

    // Malformed closedAt
    const malformedClosed = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        closedAt: 123456 // number instead of string
      }
    };
    expect(() => validateGetLatestLedgerResponse(malformedClosed)).toThrow(
      RpcValidationError
    );
  });
});

// ─── validateGetTransactionResponse ───────────────────────────────────

describe("validateGetTransactionResponse", () => {
  it("accepts valid SUCCESS response", () => {
    const result = validateGetTransactionResponse(validGetTransactionResponse);
    expect(result.status).toBe("SUCCESS");
    expect(result.ledger).toBe(1234567);
  });

  it("accepts valid FAILED response", () => {
    const failedResponse = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        status: "FAILED" as const
      }
    };
    const result = validateGetTransactionResponse(failedResponse);
    expect(result.status).toBe("FAILED");
  });

  it("accepts valid NOT_FOUND response without envelope/ledger", () => {
    const notFoundResponse = {
      jsonrpc: "2.0",
      result: {
        status: "NOT_FOUND" as const,
        latestLedger: 1234570,
        latestLedgerCloseTime: 1705318800,
        oldestLedger: 1234500,
        oldestLedgerCloseTime: 1705316000
      },
      id: 1
    };
    const result = validateGetTransactionResponse(notFoundResponse);
    expect(result.status).toBe("NOT_FOUND");
  });

  it("rejects when oldestLedger > latestLedger", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        oldestLedger: 1234571,
        latestLedger: 1234570
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.CONFLICT
    });
  });

  it("rejects when oldestLedgerCloseTime > latestLedgerCloseTime", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        oldestLedgerCloseTime: 1705318801,
        latestLedgerCloseTime: 1705318800
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.CONFLICT
    });
  });

  it("rejects SUCCESS without envelope", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        envelope: undefined
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MISSING_FIELD
    });
  });

  it("rejects SUCCESS without ledger", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        ledger: undefined
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MISSING_FIELD
    });
  });

  it("rejects SUCCESS without createdAt", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        createdAt: undefined
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MISSING_FIELD
    });
  });

  it("rejects when transaction ledger is outside known range", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        ledger: 1234499 // Below oldestLedger
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.CONFLICT
    });
  });

  it("fixtures: missing, extra, malformed fields", () => {
    // Extra fields allowed
    const withExtra = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        extraField: "ignored"
      }
    };
    expect(() => validateGetTransactionResponse(withExtra)).not.toThrow();

    // Missing status
    const noStatus = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result
      }
    };
    delete (noStatus.result as Partial<typeof noStatus.result>).status;
    expect(() => validateGetTransactionResponse(noStatus)).toThrow(RpcValidationError);

    // Invalid status
    const invalidStatus = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        status: "UNKNOWN"
      }
    };
    expect(() => validateGetTransactionResponse(invalidStatus)).toThrow(RpcValidationError);
  });
});

// ─── validateSendTransactionResponse ──────────────────────────────────

describe("validateSendTransactionResponse", () => {
  it("accepts valid PENDING response", () => {
    const result = validateSendTransactionResponse(validSendTransactionResponse);
    expect(result.status).toBe("PENDING");
    expect(result.hash.length).toBeGreaterThan(0);
  });

  it("accepts DUPLICATE status", () => {
    const duplicateResponse = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        status: "DUPLICATE" as const
      }
    };
    const result = validateSendTransactionResponse(duplicateResponse);
    expect(result.status).toBe("DUPLICATE");
  });

  it("requires errorResultXdr for ERROR status", () => {
    const errorNoXdr = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        status: "ERROR" as const,
        errorResultXdr: undefined
      }
    };

    const err = expect(() => validateSendTransactionResponse(errorNoXdr)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MISSING_FIELD
    });
  });

  it("accepts ERROR with errorResultXdr", () => {
    const errorWithXdr = {
      jsonrpc: "2.0",
      result: {
        id: "txid123",
        hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        status: "ERROR" as const,
        errorResultXdr: "AAAACgAAAAAAAAAA..."
      },
      id: 1
    };
    expect(() => validateSendTransactionResponse(errorWithXdr)).not.toThrow();
  });

  it("rejects invalid hash (non-hex)", () => {
    const invalidHash = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        hash: "not-hex-at-all!"
      }
    };

    const err = expect(() => validateSendTransactionResponse(invalidHash)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE
    });
  });

  it("rejects response missing hash", () => {
    const noHash = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result
      }
    };
    delete (noHash.result as Partial<typeof noHash.result>).hash;

    expect(() => validateSendTransactionResponse(noHash)).toThrow(RpcValidationError);
  });

  it("fixtures: missing, extra, malformed fields", () => {
    // Extra fields
    const withExtra = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        extraField: "ignored"
      }
    };
    expect(() => validateSendTransactionResponse(withExtra)).not.toThrow();

    // Malformed status
    const malformedStatus = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        status: "INVALID_STATUS"
      }
    };
    expect(() => validateSendTransactionResponse(malformedStatus)).toThrow(
      RpcValidationError
    );
  });
});

// ─── validateNetworkConsistency ──────────────────────────────────────

describe("validateNetworkConsistency", () => {
  it("accepts supported stellar:testnet", () => {
    expect(() => validateNetworkConsistency("stellar:testnet", 1)).not.toThrow();
  });

  it("accepts supported stellar:pubnet", () => {
    expect(() => validateNetworkConsistency("stellar:pubnet", 1)).not.toThrow();
  });

  it("rejects unsupported network", () => {
    const err = expect(() => validateNetworkConsistency("stellar:futurenet" as never, 1)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.WRONG_NETWORK
    });
  });

  it("rejects invalid network string", () => {
    expect(() => validateNetworkConsistency("not-stellar" as never, 1)).toThrow(
      RpcValidationError
    );
  });
});

// ─── validateResponseSize ───────────────────────────────────────────

describe("validateResponseSize", () => {
  it("accepts response within default limit", () => {
    const response = { data: "x".repeat(1000) };
    expect(() => validateResponseSize(response)).not.toThrow();
  });

  it("accepts response within custom limit", () => {
    const response = { data: "x".repeat(100) };
    expect(() => validateResponseSize(response, 1000)).not.toThrow();
  });

  it("rejects response exceeding default limit", () => {
    const largeData = "x".repeat(11 * 1024 * 1024); // 11 MB
    const response = { data: largeData };

    const err = expect(() => validateResponseSize(response)).toThrow(RpcValidationError);
    err.toMatchObject({
      kind: RpcValidationErrorKind.OVERSIZED
    });
  });

  it("rejects response exceeding custom limit", () => {
    const response = { data: "x".repeat(1001) };

    const err = expect(() => validateResponseSize(response, 1000)).toThrow(RpcValidationError);
    err.toMatchObject({
      kind: RpcValidationErrorKind.OVERSIZED
    });
  });

  it("includes size information in error details", () => {
    const response = { data: "x".repeat(1001) };

    try {
      validateResponseSize(response, 1000);
      expect.fail("Should have thrown");
    } catch (err) {
      if (err instanceof RpcValidationError) {
        expect(err.details).toMatchObject({
          sizeBytes: expect.any(Number),
          maxSizeBytes: 1000
        });
      } else {
        throw err;
      }
    }
  });

  it("handles non-serializable objects gracefully", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular; // Create circular reference

    const err = expect(() => validateResponseSize(circular)).toThrow(RpcValidationError);
    err.toMatchObject({
      kind: RpcValidationErrorKind.MALFORMED
    });
  });
});

// ─── Error classification ───────────────────────────────────────────

describe("RpcValidationError classification", () => {
  it("MALFORMED kind for schema violations", () => {
    const invalid = { jsonrpc: "2.0", result: null, id: 1 };
    const err = expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MALFORMED,
      code: "SETTLEMENT_FAILED"
    });
  });

  it("WRONG_NETWORK kind for unsupported networks", () => {
    const err = expect(() => validateNetworkConsistency("stellar:invalid" as never, 1)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.WRONG_NETWORK
    });
  });

  it("SEMANTIC_IMPOSSIBLE kind for invariant violations", () => {
    const invalid = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        sequence: 0
      }
    };

    const err = expect(() => validateGetLatestLedgerResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.SEMANTIC_IMPOSSIBLE
    });
  });

  it("CONFLICT kind for inconsistent fields", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        oldestLedger: 1234571,
        latestLedger: 1234570
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.CONFLICT
    });
  });

  it("MISSING_FIELD kind for absent required fields", () => {
    const invalid = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        envelope: undefined
      }
    };

    const err = expect(() => validateGetTransactionResponse(invalid)).toThrow(
      RpcValidationError
    );
    err.toMatchObject({
      kind: RpcValidationErrorKind.MISSING_FIELD
    });
  });
});
