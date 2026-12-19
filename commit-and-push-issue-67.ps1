#!/usr/bin/env pwsh
# Commit and push Base/USDC support changes for Issue #67

$repoPath = $PSScriptRoot
$branchName = "support/base-usdc-x402"

Write-Host "🚀 Starting commit and push for Issue #67 (Base/USDC x402 support)"
Write-Host ""

# Create feature branch
Write-Host "📌 Creating feature branch: $branchName"
git -C $repoPath checkout -b $branchName
if ($LASTEXITCODE -ne 0) {
  Write-Host "⚠️  Branch may already exist, switching to it..."
  git -C $repoPath checkout $branchName
}

# Stage only the implementation files (not docs)
Write-Host ""
Write-Host "📦 Staging implementation files..."
git -C $repoPath add `
  packages/shared/src/networks.ts `
  packages/stellar-payments/src/addresses.ts `
  apps/api/src/services/discoveryMetadata.ts `
  apps/api/src/services/catalogValidation.ts `
  apps/api/src/services/x402ChallengeVerifier.ts `
  apps/api/src/services/x402ChallengeVerifier.test.ts `
  packages/shared/src/config.ts

# Show what's staged
Write-Host ""
Write-Host "✅ Staged files:"
git -C $repoPath diff --cached --name-only

# Commit
Write-Host ""
Write-Host "💾 Creating commit..."
git -C $repoPath commit -m "Support Base/USDC x402 Resources with Challenge Verification

- Expand network enum to include eip155:8453 (Base)
- Add EVM address validation (0x-prefixed) alongside Stellar keys
- Add x402ChallengeVerifier service with SSRF protection
- Update discovery metadata schema to accept Base/USDC
- Update catalog validation to validate addresses per network type
- Add Base network configuration with USDC support
- Comprehensive test coverage for challenge verification

Closes #67"

if ($LASTEXITCODE -eq 0) {
  Write-Host ""
  Write-Host "✨ Commit successful!"
  
  # Push with -u to set tracking
  Write-Host ""
  Write-Host "🌍 Pushing to remote..."
  git -C $repoPath push -u origin $branchName
  
  if ($LASTEXITCODE -eq 0) {
    Write-Host ""
    Write-Host "🎉 Push successful!"
    Write-Host ""
    Write-Host "📝 Next steps:"
    Write-Host "  1. Open PR at: https://github.com/LumenRoute/lumenbazaar-backend/compare/$branchName"
    Write-Host "  2. Use PR_TEMPLATE.md for description"
    Write-Host "  3. Link Issue #67 in PR"
  } else {
    Write-Host "❌ Push failed"
  }
} else {
  Write-Host "❌ Commit failed"
}
