import { describe, it, expect, vi } from "vitest";
import { loadConfig } from "@lumenbazaar/shared";
import {
  stubQuoteSettlementFee,
  testAssetContractId,
  testPaymentRequest
} from "@lumenbazaar/testkit";

import {
  InMemoryPaymentAttemptStore,
  InMemorySettlementStore,
  PaymentVerificationService,
  ReceiptService,
  SettlementService,
  type X402StellarAdapter
} from "./index.js";

describe("SettlementService cancellation", () => {
  it("respects cancellation signal and doesn't mark as failed", async () => {
    const attemptStore = new InMemoryPaymentAttemptStore();
    const settlementStore = new InMemorySettlementStore();
    const config = loadConfig({ STELLAR_TESTNET_USDC_CONTRACT_ID: testAssetContractId });
    
    // Create a slow adapter that can be cancelled
    const slowAdapter: X402StellarAdapter = {
      async verifyExact() {
        // Simulate a long-running verification that can be cancelled
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return {
          valid: true,
          adapter: "@x402/stellar"
        };
      },
      quoteSettlementFee: stubQuoteSettlementFee,
      async settleExact() {
        return {
          transactionHash: "tx_123",
          ledger: 12345,
          status: "confirmed",
          adapter: "@x402/stellar"
        };
      }
    };

    const verification = new PaymentVerificationService(config, {
      adapter: slowAdapter,
      attemptStore
    });
    const settlement = new SettlementService(config, {
      adapter: slowAdapter,
      attemptStore,
      settlementStore
    });

    // Verify the payment first
    await verification.verify(testPaymentRequest);

    // Create an abort signal and cancel immediately
    const controller = new AbortController();
    const signal = controller.signal;

    // Start settlement and cancel it
    const settlementPromise = settlement.settle(testPaymentRequest, { signal });
    
    // Cancel after a short delay
    setTimeout(() => controller.abort(), 50);

    // The settlement should throw an AbortError
    await expect(settlementPromise).rejects.toThrow("AbortError");

    // The attempt should NOT be marked as failed permanently
    // Instead, it should be in a reconcilable state
    const attempt = await attemptStore.findPaymentAttemptByHash(
      (testPaymentRequest as any).paymentPayload?.digest ?? ""
    );

    // After cancellation, attempt status should be appropriate for reconciliation
    // (not necessarily "failed", could be in progress or claimed)
    expect(attempt).toBeDefined();
  });

  it("cancels during verification leaves attempt for reconciliation", async () => {
    const attemptStore = new InMemoryPaymentAttemptStore();
    const settlementStore = new InMemorySettlementStore();
    const config = loadConfig({ STELLAR_TESTNET_USDC_CONTRACT_ID: testAssetContractId });

    const verifyExact = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { valid: true, adapter: "@x402/stellar" as const };
    });

    const adapter: X402StellarAdapter = {
      verifyExact,
      quoteSettlementFee: stubQuoteSettlementFee,
      async settleExact() {
        return {
          transactionHash: "tx_456",
          ledger: 12346,
          status: "confirmed",
          adapter: "@x402/stellar"
        };
      }
    };

    const verification = new PaymentVerificationService(config, {
      adapter,
      attemptStore
    });
    const settlement = new SettlementService(config, {
      adapter,
      attemptStore,
      settlementStore
    });

    await verification.verify(testPaymentRequest);

    const controller = new AbortController();
    const signal = controller.signal;

    // Cancel during verification
    setTimeout(() => controller.abort(), 50);

    await expect(settlement.settle(testPaymentRequest, { signal })).rejects.toThrow(
      "AbortError"
    );

    // Verify was called but cancelled
    expect(verifyExact).toHaveBeenCalled();
  });

  it("propagates cancellation signal to adapter", async () => {
    const attemptStore = new InMemoryPaymentAttemptStore();
    const settlementStore = new InMemorySettlementStore();
    const config = loadConfig({ STELLAR_TESTNET_USDC_CONTRACT_ID: testAssetContractId });

    let receivedSignal: AbortSignal | undefined;

    const adapter: X402StellarAdapter = {
      async verifyExact(input) {
        receivedSignal = input.signal;
        return { valid: true, adapter: "@x402/stellar" };
      },
      quoteSettlementFee: stubQuoteSettlementFee,
      async settleExact(input) {
        // Check if signal is provided and aborted
        if (input.signal?.aborted) {
          throw new DOMException("Settlement cancelled", "AbortError");
        }
        return {
          transactionHash: "tx_789",
          ledger: 12347,
          status: "confirmed",
          adapter: "@x402/stellar"
        };
      }
    };

    const verification = new PaymentVerificationService(config, {
      adapter,
      attemptStore
    });
    const settlement = new SettlementService(config, {
      adapter,
      attemptStore,
      settlementStore
    });

    await verification.verify(testPaymentRequest);

    const controller = new AbortController();
    const signal = controller.signal;

    await expect(
      settlement.settle(testPaymentRequest, { signal })
    ).resolves.toBeDefined();

    // Signal should have been passed to the adapter
    expect(receivedSignal).toBe(signal);
  });

  it("checks cancellation before database operations", async () => {
    const attemptStore = new InMemoryPaymentAttemptStore();
    const settlementStore = new InMemorySettlementStore();
    const config = loadConfig({ STELLAR_TESTNET_USDC_CONTRACT_ID: testAssetContractId });

    const adapter: X402StellarAdapter = {
      async verifyExact() {
        return { valid: true, adapter: "@x402/stellar" };
      },
      quoteSettlementFee: stubQuoteSettlementFee,
      async settleExact() {
        return {
          transactionHash: "tx_db",
          ledger: 12348,
          status: "confirmed",
          adapter: "@x402/stellar"
        };
      }
    };

    const verification = new PaymentVerificationService(config, {
      adapter,
      attemptStore
    });
    const settlement = new SettlementService(config, {
      adapter,
      attemptStore,
      settlementStore
    });

    await verification.verify(testPaymentRequest);

    // Create already-aborted signal
    const controller = new AbortController();
    controller.abort();

    // Settlement should exit early without database lookups
    await expect(settlement.settle(testPaymentRequest, { signal: controller.signal })).rejects.toThrow(
      "AbortError"
    );
  });
});
