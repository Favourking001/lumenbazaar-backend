@echo off
REM Commit and push Base/USDC support changes for Issue #67

setlocal enabledelayedexpansion

set BRANCH=support/base-usdc-x402

echo.
echo [*] Checking out branch: %BRANCH%
git checkout -b %BRANCH% 2>nul || git checkout %BRANCH%

echo [*] Staging implementation files...
git add ^
  packages/shared/src/networks.ts ^
  packages/stellar-payments/src/addresses.ts ^
  apps/api/src/services/discoveryMetadata.ts ^
  apps/api/src/services/catalogValidation.ts ^
  apps/api/src/services/x402ChallengeVerifier.ts ^
  apps/api/src/services/x402ChallengeVerifier.test.ts ^
  packages/shared/src/config.ts

echo [*] Committing...
git commit -m "Support Base/USDC x402 Resources with Challenge Verification

- Expand network enum to include eip155:8453 (Base)
- Add EVM address validation (0x-prefixed) alongside Stellar keys
- Add x402ChallengeVerifier service with SSRF protection
- Update discovery metadata schema to accept Base/USDC
- Update catalog validation to validate addresses per network type
- Add Base network configuration with USDC support
- Comprehensive test coverage for challenge verification

Closes #67"

if errorlevel 1 (
  echo [!] Commit failed
  exit /b 1
)

echo [*] Pushing to remote...
git push -u origin %BRANCH%

if errorlevel 1 (
  echo [!] Push failed
  exit /b 1
)

echo.
echo [+] Success! PR ready at:
echo     https://github.com/LumenRoute/lumenbazaar-backend/compare/%BRANCH%
echo.
