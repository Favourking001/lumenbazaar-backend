# Commit and Push Instructions for Issue #67

## Quick Start (Copy & Paste)

Run these commands in the `lumenbazaar-backend/` directory:

```bash
# 1. Create feature branch
git checkout -b support/base-usdc-x402

# 2. Stage the implementation files
git add \
  packages/shared/src/networks.ts \
  packages/stellar-payments/src/addresses.ts \
  apps/api/src/services/discoveryMetadata.ts \
  apps/api/src/services/catalogValidation.ts \
  apps/api/src/services/x402ChallengeVerifier.ts \
  apps/api/src/services/x402ChallengeVerifier.test.ts \
  packages/shared/src/config.ts

# 3. Commit with message
git commit -m "Support Base/USDC x402 Resources with Challenge Verification

- Expand network enum to include eip155:8453 (Base)
- Add EVM address validation (0x-prefixed) alongside Stellar keys
- Add x402ChallengeVerifier service with SSRF protection
- Update discovery metadata schema to accept Base/USDC
- Update catalog validation to validate addresses per network type
- Add Base network configuration with USDC support
- Comprehensive test coverage for challenge verification

Closes #67"

# 4. Push to remote
git push -u origin support/base-usdc-x402

# 5. Create PR (open in browser or use GitHub CLI)
# https://github.com/LumenRoute/lumenbazaar-backend/compare/support/base-usdc-x402
```

## Alternative: Windows (PowerShell)

```powershell
# 1. Create branch
git checkout -b support/base-usdc-x402

# 2. Stage files
git add `
  packages/shared/src/networks.ts, `
  packages/stellar-payments/src/addresses.ts, `
  apps/api/src/services/discoveryMetadata.ts, `
  apps/api/src/services/catalogValidation.ts, `
  apps/api/src/services/x402ChallengeVerifier.ts, `
  apps/api/src/services/x402ChallengeVerifier.test.ts, `
  packages/shared/src/config.ts

# 3-5. Same as above
```

## Files Changed

| File | Purpose |
|------|---------|
| `packages/shared/src/networks.ts` | Network enum expansion to `eip155:8453` |
| `packages/stellar-payments/src/addresses.ts` | EVM address validation |
| `apps/api/src/services/discoveryMetadata.ts` | Schema update for Base/USDC |
| `apps/api/src/services/catalogValidation.ts` | Network-aware validation |
| `apps/api/src/services/x402ChallengeVerifier.ts` | **NEW** Challenge verifier service |
| `apps/api/src/services/x402ChallengeVerifier.test.ts` | **NEW** Tests |
| `packages/shared/src/config.ts` | Base network config & env vars |

## PR Details

**Title**: Support Base/USDC x402 Resources with Challenge Verification (Closes #67)

**Description**: See `PR_TEMPLATE.md`

**Branch**: `support/base-usdc-x402`

**Related Issue**: #67

## Verify Before Pushing

```bash
# Check staged files
git diff --cached --name-only

# View commit preview
git diff --cached

# Verify branch name
git branch -v
```

## After Push

1. Open PR at https://github.com/LumenRoute/lumenbazaar-backend/compare/support/base-usdc-x402
2. Use description from `PR_TEMPLATE.md`
3. Link Issue #67
4. Request review from code owners

---

**Note**: The PowerShell session is currently having issues. Run commands manually or use the provided batch script.
