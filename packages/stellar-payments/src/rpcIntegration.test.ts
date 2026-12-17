import { describe, it, expect } from "vitest";

import {
  processGetLatestLedgerResponse,
  processGetTransactionResponse,
  processSendTransactionResponse,
  handleRpcValidationError
} from "./rpcIntegration.js";
import { RpcValidationError, RpcValidationErrorKind } from "./rpcValidation.js";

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

// ─── processGetLatestLedgerResponse ──────────────────────────────────

describe("processGetLatestLedgerResponse", () => {
  it("returns validated response with network and timestamp", () => {
    const result = processGetLatestLedgerResponse(validGetLatestLedgerResponse, "stellar:testnet");

    expect(result).toMatchObject({
      network: "stellar:testnet",
      validatedAt: expect.any(Date),
      data: {
        sequence: 1234567,
        protocolVersion: 20
      }
    });
  });

  it("includes validation timestamp", () => {
    const before = new Date();
    const result = processGetLatestLedgerResponse(validGetLatestLedgerResponse, "stellar:testnet");
    const after = new Date();

    expect(result.validatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(result.validatedAt.getTime()).toBeLessThanOrEqual(after.getTime());
  });

  it("validates network consistency", () => {
    expect(() =>
      processGetLatestLedgerResponse(validGetLatestLedgerResponse, "stellar:invalid" as never)
    ).toThrow(RpcValidationError);
  });

  it("rejects malformed responses", () => {
    const malformed = { invalid: "structure" };

    expect(() =>
      processGetLatestLedgerResponse(malformed, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("checks response size", () => {
    const oversized = {
      ...validGetLatestLedgerResponse,
      data: "x".repeat(11 * 1024 * 1024) // 11 MB
    };

    expect(() =>
      processGetLatestLedgerResponse(oversized, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("validates semantic invariants", () => {
    const invalidSeq = {
      ...validGetLatestLedgerResponse,
      result: {
        ...validGetLatestLedgerResponse.result,
        sequence: 0
      }
    };

    expect(() =>
      processGetLatestLedgerResponse(invalidSeq, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });
});

// ─── processGetTransactionResponse ───────────────────────────────────

describe("processGetTransactionResponse", () => {
  it("returns validated response with network and timestamp", () => {
    const result = processGetTransactionResponse(validGetTransactionResponse, "stellar:pubnet");

    expect(result).toMatchObject({
      network: "stellar:pubnet",
      validatedAt: expect.any(Date),
      data: {
        status: "SUCCESS",
        ledger: 1234567
      }
    });
  });

  it("validates network consistency", () => {
    expect(() =>
      processGetTransactionResponse(validGetTransactionResponse, "stellar:invalid" as never)
    ).toThrow(RpcValidationError);
  });

  it("rejects ledger ordering violations", () => {
    const badOrder = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        oldestLedger: 1234571,
        latestLedger: 1234570
      }
    };

    expect(() =>
      processGetTransactionResponse(badOrder, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("requires envelope for SUCCESS status", () => {
    const noEnvelope = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        envelope: undefined
      }
    };

    expect(() =>
      processGetTransactionResponse(noEnvelope, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("checks response size", () => {
    const oversized = {
      ...validGetTransactionResponse,
      data: "x".repeat(11 * 1024 * 1024)
    };

    expect(() =>
      processGetTransactionResponse(oversized, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });
});

// ─── processSendTransactionResponse ──────────────────────────────────

describe("processSendTransactionResponse", () => {
  it("returns validated response with network and timestamp", () => {
    const result = processSendTransactionResponse(validSendTransactionResponse, "stellar:testnet");

    expect(result).toMatchObject({
      network: "stellar:testnet",
      validatedAt: expect.any(Date),
      data: {
        status: "PENDING",
        hash: expect.stringMatching(/^[a-f0-9]+$/i)
      }
    });
  });

  it("validates network consistency", () => {
    expect(() =>
      processSendTransactionResponse(validSendTransactionResponse, "stellar:invalid" as never)
    ).toThrow(RpcValidationError);
  });

  it("requires errorResultXdr for ERROR status", () => {
    const errorNoXdr = {
      jsonrpc: "2.0",
      result: {
        id: "txid123",
        hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        status: "ERROR"
      },
      id: 1
    };

    expect(() =>
      processSendTransactionResponse(errorNoXdr, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("rejects invalid hash format", () => {
    const badHash = {
      ...validSendTransactionResponse,
      result: {
        ...validSendTransactionResponse.result,
        hash: "not-hex"
      }
    };

    expect(() =>
      processSendTransactionResponse(badHash, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("checks response size", () => {
    const oversized = {
      ...validSendTransactionResponse,
      data: "x".repeat(11 * 1024 * 1024)
    };

    expect(() =>
      processSendTransactionResponse(oversized, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });
});

// ─── handleRpcValidationError ────────────────────────────────────────

describe("handleRpcValidationError", () => {
  it("maps RpcValidationError to fail-closed decision", () => {
    const error = new RpcValidationError(
      RpcValidationErrorKind.MALFORMED,
      "Invalid response"
    );

    const result = handleRpcValidationError(error);

    expect(result).toEqual({
      failClosed: true,
      reason: "Invalid response",
      code: "SETTLEMENT_FAILED"
    });
  });

  it("handles generic Error", () => {
    const error = new Error("Network timeout");

    const result = handleRpcValidationError(error);

    expect(result).toEqual({
      failClosed: true,
      reason: "RPC response validation failed",
      code: "SETTLEMENT_FAILED"
    });
  });

  it("handles unknown error type", () => {
    const result = handleRpcValidationError("some string");

    expect(result).toEqual({
      failClosed: true,
      reason: "Unknown RPC validation error",
      code: "SETTLEMENT_FAILED"
    });
  });

  it("always returns failClosed: true", () => {
    const errors = [
      new RpcValidationError(RpcValidationErrorKind.WRONG_NETWORK, "Wrong network"),
      new Error("Some error"),
      "unknown",
      null,
      undefined
    ];

    for (const error of errors) {
      const result = handleRpcValidationError(error);
      expect(result.failClosed).toBe(true);
      expect(result.code).toBe("SETTLEMENT_FAILED");
    }
  });
});

// ─── Settlement boundary guarantees ──────────────────────────────────

describe("Settlement boundary validation guarantees", () => {
  it("ensures malformed RPC never reaches settlement decisions", () => {
    const malformed = { jsonrpc: "not 2.0" };

    expect(() =>
      processGetLatestLedgerResponse(malformed, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("ensures wrong-network RPC never reaches settlement decisions", () => {
    expect(() =>
      processGetLatestLedgerResponse(validGetLatestLedgerResponse, "stellar:invalid" as never)
    ).toThrow(RpcValidationError);
  });

  it("ensures semantically impossible RPC never reaches settlement decisions", () => {
    const impossible = {
      ...validGetTransactionResponse,
      result: {
        ...validGetTransactionResponse.result,
        ledger: 999999,
        latestLedger: 1234570
      }
    };

    expect(() =>
      processGetTransactionResponse(impossible, "stellar:testnet")
    ).toThrow(RpcValidationError);
  });

  it("validates all integration points with consistent error handling", () => {
    const error = new Error("Test error");
    const handled = handleRpcValidationError(error);

    expect(handled.failClosed).toBe(true);
    expect(handled.code).toBe("SETTLEMENT_FAILED");
  });
});
