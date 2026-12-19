@echo off
setlocal enabledelayedexpansion

cd /d c:\Users\Nuelthewave\Desktop\FLMN\lumenbazaar-backend

echo [*] Staging files...
git add apps/mcp-server/src/oauth.ts
git add apps/mcp-server/src/oauth.test.ts
git add apps/mcp-server/src/http.ts
git add apps/mcp-server/src/server.ts
git add packages/shared/src/config.ts
git add docs/mcp-oauth.md
git add .env.example
git add package.json

echo [*] Verifying no secrets...
git diff --staged | findstr /E "(PRIVATE|SECRET|KEY|password|credential)" >nul
if !errorlevel! equ 0 (
    echo [!] ERROR: Potential secrets detected
    exit /b 1
)

echo [*] Committing...
git commit -m "feat(mcp-server): add OAuth audience and protected-resource validation

- Publish RFC 9728 protected-resource metadata for one resource and one authorization server
- Validate issuer, audience, scope, expiry, and signing key
- Enforce per-tool scopes before execution
- Reject authorization-server substitution and token passthrough
- Add tests, config validation, and deployment docs
- Integrate jose for JWT verification

Closes #52"

echo [*] Pushing to remote...
git push -u origin backend/add-mcp-oauth-audience-and-protected-resource-valida

echo.
echo [+] SUCCESS! Commit and push complete.
echo [*] Branch: backend/add-mcp-oauth-audience-and-protected-resource-valida
echo [*] Create PR at: https://github.com/LumenRoute/lumenbazaar-backend/pull/new/backend/add-mcp-oauth-audience-and-protected-resource-valida
echo.
