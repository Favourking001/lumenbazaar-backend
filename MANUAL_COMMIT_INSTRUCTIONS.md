# Manual Git Commit and Push Instructions

**Note**: PowerShell execution is experiencing issues. Please run these commands manually in your terminal.

## Step 1: Navigate to Repository

```powershell
cd c:\Users\Nuelthewave\Desktop\FLMN\lumenbazaar-backend
```

## Step 2: Stage All Files

```powershell
git add apps/mcp-server/src/oauth.ts
git add apps/mcp-server/src/oauth.test.ts
git add apps/mcp-server/src/http.ts
git add apps/mcp-server/src/server.ts
git add packages/shared/src/config.ts
git add docs/mcp-oauth.md
git add .env.example
git add package.json
```

**Or use the shorthand:**

```powershell
git add -A
```

## Step 3: Verify Staged Changes

```powershell
git status
```

**Expected output**: All 8 files should show as "Changes to be committed"

## Step 4: Verify No Secrets (Critical)

```powershell
git diff --staged | findstr "PRIVATE SECRET KEY password credential"
```

**Expected**: No output (empty result)

## Step 5: Create Commit

Copy and paste this entire commit message:

```powershell
git commit -m "feat(mcp-server): add OAuth audience and protected-resource validation

- Publish RFC 9728 protected-resource metadata for one resource and one authorization server
- Validate issuer, audience, scope, expiry, and signing key
- Enforce per-tool scopes before execution
- Reject authorization-server substitution and token passthrough
- Add tests, config validation, and deployment docs
- Integrate jose for JWT verification

Closes #52"
```

## Step 6: Verify Commit

```powershell
git log --oneline -1
```

**Expected**: Shows your commit message with new hash

## Step 7: Push to Remote

```powershell
git push -u origin backend/add-mcp-oauth-audience-and-protected-resource-valida
```

**Expected output**:
```
Enumerating objects: ...
Counting objects: ...
Delta compression using ...
Compressing objects: ...
Writing objects: ...
Total ... (delta ...)
remote: ...
remote: Create a pull request for 'backend/add-mcp-oauth-audience-and-protected-resource-valida' on GitHub by visiting:
remote:      https://github.com/LumenRoute/lumenbazaar-backend/pull/new/backend/add-mcp-oauth-audience-and-protected-resource-valida
...
branch 'backend/add-mcp-oauth-audience-and-protected-resource-valida' set up to track 'origin/backend/add-mcp-oauth-audience-and-protected-resource-valida'.
```

## Step 8: Create Pull Request

Option A: Use GitHub CLI

```powershell
gh pr create `
  --title "feat(mcp-server): add OAuth audience and protected-resource validation" `
  --body "Closes #52

## Summary of Changes

This PR adds OAuth 2.0 authorization with strict audience and scope validation to prevent:
- Confused deputy attacks (tokens for backend API or other services)
- Token passthrough to downstream services
- Authorization-server substitution

## Implementation

- **OAuth Config**: Added 6 new env vars for resource URL, issuer, JWKS URI, scopes, clock skew, and tool scopes
- **Token Validation**: Exact issuer/audience matching, algorithm allowlist (ES256/RS256/PS256), expiry checking
- **Metadata Endpoint**: RFC 9728 protected-resource metadata at /.well-known/oauth-protected-resource
- **Per-Tool Scopes**: Optional fine-grained authorization per tool
- **JWKS Caching**: Cached for 1 hour with rate-limited refresh
- **Tests**: Comprehensive coverage including confused deputy, redirects, stale keys, wrong audience/issuer
- **Docs**: Deployment guide with configuration examples and security guarantees

## Files Changed

- apps/mcp-server/src/oauth.ts (NEW): OAuth validation logic
- apps/mcp-server/src/oauth.test.ts (NEW): Tests (confused deputy, redirect, stale key, etc.)
- apps/mcp-server/src/http.ts: OAuth middleware and metadata endpoint
- apps/mcp-server/src/server.ts: Per-tool scope enforcement
- packages/shared/src/config.ts: OAuth config schema and types
- docs/mcp-oauth.md (NEW): Deployment guide
- .env.example: OAuth env var placeholders
- package.json: jose@5.9.6 dependency

## Validation

- ✅ Exact issuer and audience validation
- ✅ Algorithm allowlist (no HS* or none)
- ✅ No token passthrough (separate downstream credentials)
- ✅ No redirect following (JWKS/metadata)
- ✅ Comprehensive tests (confused deputy, stale key, wrong audience, missing scope)
- ✅ No secrets in code or .env.example
- ✅ All synthetic test data

## Security Guarantees

This implementation prevents:
1. **Confused Deputy**: Tokens for backend API are rejected
2. **Token Passthrough**: MCP server never forwards tokens downstream
3. **Auth-Server Substitution**: JWKS and metadata fetches reject redirects

## Deployment Checklist

- [ ] Configure MCP_OAUTH_RESOURCE_URL to your HTTPS MCP server URL
- [ ] Configure MCP_OAUTH_ISSUER_URL to your auth server
- [ ] Configure MCP_OAUTH_SCOPES with required scopes
- [ ] (Optional) Configure MCP_OAUTH_TOOL_SCOPES for fine-grained access
- [ ] Test metadata endpoint: GET /.well-known/oauth-protected-resource
- [ ] Run pnpm check to verify no errors
- [ ] Test with sample OAuth token from your issuer

## References

- RFC 9728: OAuth 2.0 protected-resource metadata
- RFC 8707: OAuth 2.0 Resource Indicators
- RFC 6750: OAuth 2.0 Bearer Token Usage
- RFC 7519: JSON Web Token (JWT)
"
```

Option B: Manual PR creation via web UI

1. Go to: https://github.com/LumenRoute/lumenbazaar-backend/pull/new/backend/add-mcp-oauth-audience-and-protected-resource-valida
2. Copy the body text from Option A above into the PR description
3. Click "Create Pull Request"

## Verification

After pushing, verify:

```powershell
# 1. Check remote branch exists
git branch -r | findstr "backend/add-mcp"

# 2. Verify commit is on remote
git log origin/backend/add-mcp-oauth-audience-and-protected-resource-valida --oneline -1
```

---

## If Push Fails

**Common issues:**

1. **"fatal: No configured push destination"**
   - Ensure remote exists: `git remote -v`
   - Should show: `origin` pointing to GitHub repo

2. **"fatal: 'origin' does not appear to be a 'git' repository"**
   - Check you're in the correct directory: `pwd` or `cd c:\Users\Nuelthewave\Desktop\FLMN\lumenbazaar-backend`

3. **"fatal: Permission denied"**
   - Verify SSH key or GitHub credentials are configured
   - Or use: `git push -u origin backend/add-mcp-oauth-audience-and-protected-resource-valida --force` (not recommended)

4. **Branch already exists error**
   - Use: `git push origin backend/add-mcp-oauth-audience-and-protected-resource-valida -f` (force, only if needed)

---

## Success Indicators

After Step 7, you should see:

```
✓ Enumerating objects
✓ Counting objects
✓ Delta compression
✓ Writing objects
✓ Total X (delta Y)
✓ remote: Create a pull request
✓ branch 'backend/...' set up to track 'origin/backend/...'
```

Then proceed to Step 8 to create the PR.

---

## Done!

Once PR is created, GitHub will show:
- 8 files changed
- Status checks for linting, types, tests
- Ready for review
