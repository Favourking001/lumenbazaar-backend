export const networkIds = [
  "stellar:testnet",
  "stellar:pubnet",
  "eip155:8453" // Base (Ethereum L2 on Base)
] as const;

export type NetworkId = (typeof networkIds)[number];

/**
 * Asset kind identifier: "usdc" for the official Stellar testnet USDC,
 * "lbt" for the custom Lumen Bazaar test-only asset.
 */
export type AssetKind = "usdc" | "lbt";

export type SupportedAsset = {
  code: string;
  issuer: string;
  contractId?: string;
  decimals: number;
  /**
   * Asset kind: "usdc" for official Stellar USDC, "lbt" for custom test-only asset.
   * Used to distinguish between production-ready and test-only assets in output
   * and to enforce asset selection rules (e.g., USDC default for exact testnet, LBT test-only).
   */
  kind?: AssetKind;
  /**
   * True if this asset is a custom test-only asset and should be clearly labeled as such.
   * When true, asset must never be reported as "USDC" or production-ready.
   */
  isTestOnly?: boolean;
};

export type NetworkConfig = {
  id: NetworkId;
  displayName: string;
  passphrase: string;
  rpcUrl: string;
  rpcUrls: string[];
  horizonUrl: string;
  assets: SupportedAsset[];
  uptoSessionContractId?: string;
};

export const stellarPassphrases: Record<Extract<NetworkId, "stellar:testnet" | "stellar:pubnet">, string> = {
  "stellar:testnet": "Test SDF Network ; September 2015",
  "stellar:pubnet": "Public Global Stellar Network ; September 2015"
};

/**
 * EVM chain identifiers: network ID per EIP-155
 */
export const evmChainIds: Record<Extract<NetworkId, "eip155:8453">, number> = {
  "eip155:8453": 8453 // Base Sepolia/Mainnet
};

export const localIssuerPublicKey = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export function isSupportedNetwork(network: string): network is NetworkId {
  return networkIds.includes(network as NetworkId);
}

export function isStellarNetwork(network: NetworkId): boolean {
  return network === "stellar:testnet" || network === "stellar:pubnet";
}

export function isEvmNetwork(network: NetworkId): boolean {
  return network === "eip155:8453";
}

export function normalizeAssetCode(code: string) {
  return code.trim().toUpperCase();
}

export function assetKey(asset: Pick<SupportedAsset, "code" | "issuer">) {
  return `${normalizeAssetCode(asset.code)}:${asset.issuer}`;
}
