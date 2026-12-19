import { LumenError, type NetworkId, isEvmNetwork, isStellarNetwork } from "@lumenbazaar/shared";

const stellarPublicKeyPattern = /^G[A-Z2-7]{55}$/;
const evmAddressPattern = /^0x[a-fA-F0-9]{40}$/;

export function assertStellarPublicKey(value: string, fieldName: string) {
  if (!stellarPublicKeyPattern.test(value)) {
    throw new LumenError("INVALID_PAYMENT_PAYLOAD", `${fieldName} must be a Stellar public key.`);
  }
}

/**
 * Validate EVM address (0x prefixed 40 hex characters).
 * EVM addresses must be checksummed or lowercase; we accept both.
 */
export function assertEvmAddress(value: string, fieldName: string) {
  if (!evmAddressPattern.test(value)) {
    throw new LumenError("INVALID_PAYMENT_PAYLOAD", `${fieldName} must be a valid EVM address (0x prefixed 40 hex characters).`);
  }
}

/**
 * Validate address format based on network type.
 * Stellar networks require Stellar public keys.
 * EVM networks require EVM addresses (0x...).
 */
export function assertAddressForNetwork(value: string, network: NetworkId, fieldName: string) {
  if (isStellarNetwork(network)) {
    assertStellarPublicKey(value, fieldName);
  } else if (isEvmNetwork(network)) {
    assertEvmAddress(value, fieldName);
  }
}
