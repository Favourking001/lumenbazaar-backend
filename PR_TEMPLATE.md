# PR Title
Support Base/USDC x402 Resources with Challenge Verification (Closes #67)

# PR Description

## Summary
Implements Path B from #67: adds Base network (eip155:8453) with USDC support to the discovery API, including live x402 v2 challenge verification to prevent fraud and ensure payment terms match what sellers' APIs actually return.

## Changes
- **Network Support**: Expanded `networkIds` enum to include `eip155:8453` (Base)
- **Address Validation**: Added EVM address (0x...) validation alongside Stellar public keys
- **Configuration**: Added Base/USDC to app config with environment variables
- **Challenge Verifier**: New service to fetch and validate live 402 challenges from seller endpoints
- **Discovery API**: Now accepts Base/USDC resource submissions
- **Tests**: Comprehensive test coverage for challenge verification (valid, wrong network, wrong asset, mismatched payTo, HTTP errors, SSRF protection)

## Technical Details

### Network Enum Expansion
```typescript
export const networkIds = [
  "stellar:testnet",
  "stellar:pubnet",
  "eip155:8453"  // Base
] as const;
```

### Address Validation
- Stellar networks: Stellar public keys (G...)
- EVM networks: Ethereum addresses (0x...)

### Configuration
New environment variables:
- `BASE_USDC_CONTRACT_ADDRESS`: USDC contract on Base (default: official mainnet USDC)
- `BASE_RPC_URL`: Base RPC endpoint (default: https://mainnet.base.org)

### Challenge Verification
Live validation ensures:
- HTTP 402 response from seller endpoint
- Correct x402 v2 challenge encoding
- Network, asset, payTo, and amount match submission
- SSRF protection (HTTPS only, blocks private IPs)
- Response size limits and timeouts

## Deferred (Roadmap)
- Full EVM x402 adapter (requires @x402/evm library)
- EVM payment settlement (Stellar settlement is current focus)
- Auto-discovery from /openapi.json or /llms.txt

## Testing
- ✅ Valid Stellar challenges
- ✅ Wrong network/asset/payTo rejection
- ✅ HTTP errors and unreachable hosts
- ✅ SSRF protection (private IPs, non-HTTPS)
- ✅ EVM basic validation (deferred full verification)

## For Reviewer
1. Review network enum expansion and helpers (packages/shared/src/networks.ts)
2. Review address validation logic (packages/stellar-payments/src/addresses.ts)
3. Review challenge verifier logic and SSRF protection (apps/api/src/services/x402ChallengeVerifier.ts)
4. Verify config changes (packages/shared/src/config.ts)
5. Verify catalog validation uses network-aware validation (apps/api/src/services/catalogValidation.ts)

## Blockers
- [ ] Merge approval from code owners
- [ ] ENV var deployment (BASE_USDC_CONTRACT_ADDRESS, BASE_RPC_URL)
- [ ] Grey Ridge seller verification and manual domain setup

## Related Issue
Closes #67: "Index Grey Ridge x402 resources (Base) in LumenBazaar discovery?"
