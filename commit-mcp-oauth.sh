#!/bin/bash
set -e

cd "$(dirname "$0")"

echo "Staging MCP OAuth changes..."
git add -A apps/mcp-server/src/oauth.ts
git add -A apps/mcp-server/src/oauth.test.ts
git add -A packages/shared/src/config.ts
git add -A apps/mcp-server/src/http.ts
git add -A apps/mcp-server/src/server.ts
git add -A docs/mcp-oauth.md
git add -A .env.example
git add -A package.json

echo "Verifying no secrets are staged..."
if git diff --staged | grep -E '(PRIVATE|SECRET|KEY|password|credential|token)'; then
  echo "ERROR: Potential secrets detected in staged changes"
  exit 1
fi

echo "Creating commit..."
git commit -m "feat(mcp-server): add OAuth audience and protected-resource validation

- Publish RFC 9728 protected-resource metadata for one resource and one authorization server
- Validate issuer, audience, scope, expiry, and signing key
- Enforce per-tool scopes before execution
- Reject authorization-server substitution and token passthrough
- Add tests, config validation, and deployment docs
- Integrate jose for JWT verification

Closes #52"

echo "Pushing to remote..."
git push -u origin backend/add-mcp-oauth-audience-and-protected-resource-valida

echo "Done!"
