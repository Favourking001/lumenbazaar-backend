import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr
} from "@stellar/stellar-sdk";
import { type FacilitatorStellarSigner } from "@x402/stellar";
import { describe, expect, it, vi } from "vitest";

import { loadConfig, runWithCorrelationId } from "@lumenbazaar/shared";
import { testAssetContractId, testPaymentRequirement } from "@lumenbazaar/testkit";

import { EnvironmentFacilitatorSignerProvider } from "./facilitatorSigner.js";
import { parseVerifyPaymentRequest } from "./paymentPayload.js";
import { SettlementService } from "./settlement.js";
import {
  MAX_FACILITATOR_AUTHORIZATION_ENTRIES,
  MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES,
  MAX_FACILITATOR_ENVELOPE_BYTES,
  MAX_FACILITATOR_METADATA_BYTES,
  MAX_FACILITATOR_METADATA_DEPTH,
  MAX_FACILITATOR_METADATA_ENTRIES,
  MAX_FACILITATOR_OPERATIONS,
  MAX_FACILITATOR_SIGNATURES,
  MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES,
  MAX_FACILITATOR_SIGNING_REQUEST_BYTES,
  MAX_FACILITATOR_SIGNING_REQUEST_DEPTH,
  assertAuthorizationEntryWithinLimits,
  assertDecodedEnvelopeWithinLimits,
  assertEnvelopeCollectionCountsWithinLimits,
  assertEnvelopeWithinLimits,
  assertMetadataWithinLimits,
  assertSigningPayloadWithinLimits,
  assertSigningRequestWithinLimits,
  measureSigningInputBytes,
  wrapFacilitatorSignerWithLimits,
  type SigningRequestLimitReason
} from "./signingRequestLimits.js";
import { PaymentVerificationService } from "./verification.js";
import { type X402StellarAdapter } from "./x402Adapter.js";

const config = loadConfig({ STELLAR_TESTNET_USDC_CONTRACT_ID: testAssetContractId });

function expectLimitReason(run: () => unknown, reason: SigningRequestLimitReason) {
  try {
    run();
  } catch (error) {
    expect(error).toMatchObject({
      code: "INVALID_PAYMENT_PAYLOAD",
      details: { component: "facilitator_signer", reason }
    });
    return error;
  }
  throw new Error(`expected signing limit rejection: ${reason}`);
}

async function expectLimitReasonAsync(
  run: () => Promise<unknown>,
  reason: SigningRequestLimitReason
) {
  try {
    await run();
  } catch (error) {
    expect(error).toMatchObject({
      code: "INVALID_PAYMENT_PAYLOAD",
      details: { component: "facilitator_signer", reason }
    });
    return error;
  }
  throw new Error(`expected signing limit rejection: ${reason}`);
}

/** Object whose measured size is exactly `10 + padLength` bytes. */
function paddedObject(padLength: number) {
  return { pad: "x".repeat(padLength) };
}

function nestedArrays(depth: number): unknown {
  return depth <= 1 ? "x" : [nestedArrays(depth - 1)];
}

function nestedMetadata(depth: number): unknown {
  return depth <= 1 ? "x" : { a: nestedMetadata(depth - 1) };
}

function base64OfBytes(bytes: number): string {
  return Buffer.alloc(bytes, 7).toString("base64");
}

describe("signing request size accounting", () => {
  it("measures serialized size including structure", () => {
    expect(measureSigningInputBytes({ a: "xy" })).toBe(10);
    expect(measureSigningInputBytes([1, "x"])).toBe(7);
    expect(measureSigningInputBytes(paddedObject(5))).toBe(15);
  });

  it("fails closed on cyclic and non-JSON inputs", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectLimitReason(() => assertSigningRequestWithinLimits(cyclic), "malformed_signing_request");
    expectLimitReason(
      () => assertMetadataWithinLimits({ callback: () => undefined }),
      "malformed_signing_request"
    );
  });
});

describe("raw byte limits at their boundaries", () => {
  it("accepts a request at the byte limit and rejects one byte over", () => {
    const atLimit = paddedObject(MAX_FACILITATOR_SIGNING_REQUEST_BYTES - 10);
    expect(() => assertSigningRequestWithinLimits(atLimit)).not.toThrow();
    expectLimitReason(
      () =>
        assertSigningRequestWithinLimits(paddedObject(MAX_FACILITATOR_SIGNING_REQUEST_BYTES - 9)),
      "request_too_large"
    );
  });

  it("accepts a request at the depth limit and rejects one level over", () => {
    expect(() =>
      assertSigningRequestWithinLimits(nestedArrays(MAX_FACILITATOR_SIGNING_REQUEST_DEPTH))
    ).not.toThrow();
    expectLimitReason(
      () =>
        assertSigningRequestWithinLimits(nestedArrays(MAX_FACILITATOR_SIGNING_REQUEST_DEPTH + 1)),
      "request_too_deep"
    );
  });

  it("accepts an envelope at the byte limit and rejects one byte over", () => {
    expect(() =>
      assertEnvelopeWithinLimits(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES))
    ).not.toThrow();
    expectLimitReason(
      () => assertEnvelopeWithinLimits(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1)),
      "envelope_too_large"
    );
    // Encoded length alone is gated before any decoding.
    expectLimitReason(() => assertEnvelopeWithinLimits("A".repeat(100_000)), "envelope_too_large");
  });

  it("accepts an authorization entry at the byte limit and rejects one byte over", () => {
    expect(() =>
      assertAuthorizationEntryWithinLimits(base64OfBytes(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES))
    ).not.toThrow();
    expectLimitReason(
      () =>
        assertAuthorizationEntryWithinLimits(
          base64OfBytes(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES + 1)
        ),
      "authorization_entry_too_large"
    );
  });

  it("accepts a signing payload at the byte limit and rejects one byte over", () => {
    expect(() =>
      assertSigningPayloadWithinLimits(new Uint8Array(MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES))
    ).not.toThrow();
    expectLimitReason(
      () =>
        assertSigningPayloadWithinLimits(new Uint8Array(MAX_FACILITATOR_SIGNING_PAYLOAD_BYTES + 1)),
      "signing_payload_too_large"
    );
    expectLimitReason(
      () => assertSigningPayloadWithinLimits("payload"),
      "malformed_signing_request"
    );
    expectLimitReason(
      () => assertSigningPayloadWithinLimits(undefined),
      "malformed_signing_request"
    );
  });
});

describe("metadata limits at their boundaries", () => {
  it("accepts metadata at the byte limit and rejects one byte over", () => {
    expect(() =>
      assertMetadataWithinLimits(paddedObject(MAX_FACILITATOR_METADATA_BYTES - 10))
    ).not.toThrow();
    expectLimitReason(
      () => assertMetadataWithinLimits(paddedObject(MAX_FACILITATOR_METADATA_BYTES - 9)),
      "metadata_too_large"
    );
  });

  it("accepts metadata at the entry limit and rejects one entry over", () => {
    const entries = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, ""]));
    expect(() =>
      assertMetadataWithinLimits(entries(MAX_FACILITATOR_METADATA_ENTRIES))
    ).not.toThrow();
    expectLimitReason(
      () => assertMetadataWithinLimits(entries(MAX_FACILITATOR_METADATA_ENTRIES + 1)),
      "too_many_metadata_entries"
    );
    // Nested array items count toward the same budget.
    expect(() =>
      assertMetadataWithinLimits({ items: Array.from({ length: 31 }, () => "") })
    ).not.toThrow();
    expectLimitReason(
      () => assertMetadataWithinLimits({ items: Array.from({ length: 32 }, () => "") }),
      "too_many_metadata_entries"
    );
  });

  it("accepts metadata at the depth limit and rejects one level over", () => {
    expect(() =>
      assertMetadataWithinLimits(nestedMetadata(MAX_FACILITATOR_METADATA_DEPTH))
    ).not.toThrow();
    expectLimitReason(
      () => assertMetadataWithinLimits(nestedMetadata(MAX_FACILITATOR_METADATA_DEPTH + 1)),
      "metadata_too_deep"
    );
    expect(() => assertMetadataWithinLimits(undefined)).not.toThrow();
    expect(() => assertMetadataWithinLimits(null)).not.toThrow();
  });
});

describe("decoded collection limits at their boundaries", () => {
  const atLimits = {
    operations: MAX_FACILITATOR_OPERATIONS,
    authorizationEntries: MAX_FACILITATOR_AUTHORIZATION_ENTRIES,
    signatures: MAX_FACILITATOR_SIGNATURES,
    largestAuthorizationEntryBytes: MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES
  };

  it("accepts every collection at its limit", () => {
    expect(() => assertEnvelopeCollectionCountsWithinLimits(atLimits)).not.toThrow();
  });

  it.each([
    ["operations", "too_many_operations"],
    ["authorizationEntries", "too_many_authorization_entries"],
    ["signatures", "too_many_signatures"],
    ["largestAuthorizationEntryBytes", "authorization_entry_too_large"]
  ] as const)("rejects %s one over its limit", (field, reason) => {
    expectLimitReason(
      () =>
        assertEnvelopeCollectionCountsWithinLimits({
          ...atLimits,
          [field]: atLimits[field] + 1
        }),
      reason
    );
  });
});

const payer = Keypair.random();
const recipient = Keypair.random();

function authorizationEntry(nonce: number, argBytes = 0) {
  const credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: Address.fromString(payer.publicKey()).toScAddress(),
      nonce: xdr.Int64.fromString(String(nonce)),
      signatureExpirationLedger: 1000,
      signature: xdr.ScVal.scvVoid()
    })
  );
  const args =
    argBytes > 0
      ? [nativeToScVal(Buffer.alloc(argBytes, 3), { type: "bytes" })]
      : [
          nativeToScVal(payer.publicKey(), { type: "address" }),
          nativeToScVal(recipient.publicKey(), { type: "address" }),
          nativeToScVal(500000n, { type: "i128" })
        ];
  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(testAssetContractId).toScAddress(),
        functionName: "transfer",
        args
      })
    ),
    subInvocations: []
  });
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation });
}

function transferTransactionXdr(authCount: number, argBytes = 0): string {
  return new TransactionBuilder(new Account(payer.publicKey(), "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: testAssetContractId,
        function: "transfer",
        args: [
          nativeToScVal(payer.publicKey(), { type: "address" }),
          nativeToScVal(recipient.publicKey(), { type: "address" }),
          nativeToScVal(500000n, { type: "i128" })
        ],
        auth: Array.from({ length: authCount }, (_, index) =>
          authorizationEntry(index + 1, index === 0 ? argBytes : 0)
        )
      })
    )
    .setTimeout(60)
    .build()
    .toXDR();
}

function paymentTransactionXdr(operationCount: number): string {
  let builder = new TransactionBuilder(new Account(payer.publicKey(), "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET
  });
  for (let index = 0; index < operationCount; index += 1) {
    builder = builder.addOperation(
      Operation.payment({
        destination: recipient.publicKey(),
        asset: Asset.native(),
        amount: "1"
      })
    );
  }
  return builder.setTimeout(60).build().toXDR();
}

function paymentRequest(
  transaction: string,
  extra: Record<string, unknown> = testPaymentRequirement.extra
) {
  const paymentRequirements = { ...testPaymentRequirement, extra };
  return {
    x402Version: 2 as const,
    paymentPayload: {
      x402Version: 2 as const,
      accepted: paymentRequirements,
      payload: { transaction }
    },
    paymentRequirements
  };
}

describe("limits at the payment request boundary", () => {
  it("accepts an envelope at the byte limit and rejects one byte over before decoding", () => {
    expect(
      parseVerifyPaymentRequest(
        paymentRequest(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES)),
        config
      )
    ).toMatchObject({ network: "stellar:testnet" });
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          paymentRequest(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1)),
          config
        ),
      "envelope_too_large"
    );
  });

  it("accepts operations at the limit and rejects one operation over", () => {
    expect(
      parseVerifyPaymentRequest(
        paymentRequest(paymentTransactionXdr(MAX_FACILITATOR_OPERATIONS)),
        config
      )
    ).toMatchObject({ network: "stellar:testnet" });
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          paymentRequest(paymentTransactionXdr(MAX_FACILITATOR_OPERATIONS + 1)),
          config
        ),
      "too_many_operations"
    );
  });

  it("accepts authorization entries at the limit and rejects one entry over", () => {
    expect(
      parseVerifyPaymentRequest(
        paymentRequest(transferTransactionXdr(MAX_FACILITATOR_AUTHORIZATION_ENTRIES)),
        config
      )
    ).toMatchObject({ network: "stellar:testnet" });
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          paymentRequest(transferTransactionXdr(MAX_FACILITATOR_AUTHORIZATION_ENTRIES + 1)),
          config
        ),
      "too_many_authorization_entries"
    );
  });

  it("rejects an oversize authorization entry inside a bounded envelope", () => {
    expectLimitReason(
      () => parseVerifyPaymentRequest(paymentRequest(transferTransactionXdr(1, 9_000)), config),
      "authorization_entry_too_large"
    );
  });

  it("counts authorization entries inside fee-bump envelopes", () => {
    const inner = TransactionBuilder.fromXDR(
      transferTransactionXdr(MAX_FACILITATOR_AUTHORIZATION_ENTRIES + 1),
      Networks.TESTNET
    );
    if ("innerTransaction" in inner) {
      throw new Error("expected a plain transaction");
    }
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.random(),
      "200",
      inner,
      Networks.TESTNET
    );
    expectLimitReason(
      () => assertDecodedEnvelopeWithinLimits(feeBump.toXDR(), Networks.TESTNET),
      "too_many_authorization_entries"
    );
  });

  it("accepts signatures at the limit", () => {
    const transaction = TransactionBuilder.fromXDR(paymentTransactionXdr(1), Networks.TESTNET);
    if ("innerTransaction" in transaction) {
      throw new Error("expected a plain transaction");
    }
    for (let index = 0; index < MAX_FACILITATOR_SIGNATURES; index += 1) {
      transaction.sign(Keypair.random());
    }
    expect(() =>
      assertDecodedEnvelopeWithinLimits(transaction.toXDR(), Networks.TESTNET)
    ).not.toThrow();
  });

  it("accepts metadata at the byte and entry limits and rejects one over each", () => {
    const atByteLimit = paddedObject(MAX_FACILITATOR_METADATA_BYTES - 10);
    expect(
      parseVerifyPaymentRequest(paymentRequest(transferTransactionXdr(1), atByteLimit), config)
    ).toMatchObject({ network: "stellar:testnet" });
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          paymentRequest(
            transferTransactionXdr(1),
            paddedObject(MAX_FACILITATOR_METADATA_BYTES - 9)
          ),
          config
        ),
      "metadata_too_large"
    );

    const atEntryLimit = Object.fromEntries(
      Array.from({ length: MAX_FACILITATOR_METADATA_ENTRIES }, (_, index) => [`k${index}`, ""])
    );
    expect(
      parseVerifyPaymentRequest(paymentRequest(transferTransactionXdr(1), atEntryLimit), config)
    ).toMatchObject({ network: "stellar:testnet" });
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          paymentRequest(transferTransactionXdr(1), { ...atEntryLimit, oneMore: "" }),
          config
        ),
      "too_many_metadata_entries"
    );
  });

  it("rejects oversize extensions metadata and oversize total requests", () => {
    const request = paymentRequest(transferTransactionXdr(1));
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          {
            ...request,
            paymentPayload: {
              ...request.paymentPayload,
              extensions: paddedObject(MAX_FACILITATOR_METADATA_BYTES - 9)
            }
          },
          config
        ),
      "metadata_too_large"
    );
    expectLimitReason(
      () =>
        parseVerifyPaymentRequest(
          {
            ...request,
            paymentPayload: {
              ...request.paymentPayload,
              resource: {
                url: "https://example.test/resource",
                description: "x".repeat(MAX_FACILITATOR_SIGNING_REQUEST_BYTES)
              }
            }
          },
          config
        ),
      "request_too_large"
    );
  });
});

describe("rejected requests never reach signing providers", () => {
  it("rejects oversize verification and settlement before the adapter", async () => {
    const adapter: X402StellarAdapter = {
      verifyExact: vi.fn(async () => ({ valid: true, adapter: "@x402/stellar" as const })),
      settleExact: vi.fn(async () => ({
        status: "confirmed" as const,
        adapter: "@x402/stellar" as const
      }))
    };
    const oversize = paymentRequest(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1));

    await expectLimitReasonAsync(
      () => new PaymentVerificationService(config, { adapter }).verify(oversize),
      "envelope_too_large"
    );
    await expectLimitReasonAsync(
      () => new SettlementService(config, { adapter }).settle(oversize),
      "envelope_too_large"
    );
    expect(adapter.verifyExact).not.toHaveBeenCalled();
    expect(adapter.settleExact).not.toHaveBeenCalled();
  });

  it("rejects oversize signer inputs before the underlying signer", async () => {
    const signer: FacilitatorStellarSigner = {
      address: payer.publicKey(),
      signTransaction: vi.fn(async () => ({ signedTxXdr: "signed" })),
      signAuthEntry: vi.fn(async () => ({ signedAuthEntry: "signed" }))
    };
    const wrapped = wrapFacilitatorSignerWithLimits(signer);

    await expectLimitReasonAsync(
      () => wrapped.signTransaction(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1)),
      "envelope_too_large"
    );
    await expectLimitReasonAsync(
      () => wrapped.signAuthEntry(base64OfBytes(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES + 1)),
      "authorization_entry_too_large"
    );
    await expectLimitReasonAsync(() => wrapped.signTransaction(""), "malformed_signing_request");
    expect(signer.signTransaction).not.toHaveBeenCalled();
    expect(signer.signAuthEntry).not.toHaveBeenCalled();

    await expect(
      wrapped.signTransaction(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES))
    ).resolves.toEqual({ signedTxXdr: "signed" });
    await expect(
      wrapped.signAuthEntry(base64OfBytes(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES))
    ).resolves.toEqual({ signedAuthEntry: "signed" });
    expect(signer.signTransaction).toHaveBeenCalledTimes(1);
    expect(signer.signAuthEntry).toHaveBeenCalledTimes(1);
  });

  it("fails closed when wrapping a signer without signing methods", () => {
    expectLimitReason(
      () =>
        wrapFacilitatorSignerWithLimits({
          address: payer.publicKey()
        } as FacilitatorStellarSigner),
      "malformed_signing_request"
    );
  });

  it("guards the environment provider signer without exposing the secret", async () => {
    const keypair = Keypair.random();
    const provider = new EnvironmentFacilitatorSignerProvider({
      expectedAddress: keypair.publicKey(),
      network: "stellar:testnet",
      readSecret: () => ({ secret: keypair.secret(), version: "key-v1" })
    });
    const signer = await provider.getSigner();

    await expect(signer.signTransaction(paymentTransactionXdr(1))).resolves.toMatchObject({
      signerAddress: keypair.publicKey()
    });
    const error = await expectLimitReasonAsync(
      () => signer.signTransaction(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1)),
      "envelope_too_large"
    );
    expect(JSON.stringify(error)).not.toContain(keypair.secret());
    await expectLimitReasonAsync(
      () => signer.signAuthEntry(base64OfBytes(MAX_FACILITATOR_AUTHORIZATION_ENTRY_BYTES + 1)),
      "authorization_entry_too_large"
    );
  });
});

describe("rejection errors reveal no payload or configuration", () => {
  it("records only the bounded reason and correlation metadata", () => {
    const marker = "payload-marker-must-not-leak";
    const request = paymentRequest(transferTransactionXdr(1), {
      pad: `${marker}${"x".repeat(MAX_FACILITATOR_METADATA_BYTES)}`
    });
    const error = runWithCorrelationId("corr_test123", () =>
      expectLimitReason(() => parseVerifyPaymentRequest(request, config), "metadata_too_large")
    ) as { message: string; details: Record<string, unknown> };

    expect(Object.keys(error.details).sort()).toEqual(["component", "correlationId", "reason"]);
    expect(error.details.correlationId).toBe("corr_test123");
    expect(error.message).not.toContain(marker);
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(JSON.stringify(error)).not.toContain(testAssetContractId);
  });

  it("omits malformed correlation ids instead of recording them", () => {
    const error = runWithCorrelationId("not a correlation id; payload", () =>
      expectLimitReason(
        () => assertEnvelopeWithinLimits(base64OfBytes(MAX_FACILITATOR_ENVELOPE_BYTES + 1)),
        "envelope_too_large"
      )
    ) as { details: Record<string, unknown> };
    expect(Object.keys(error.details).sort()).toEqual(["component", "reason"]);
  });
});
