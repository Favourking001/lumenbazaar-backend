-- Seller API key usage audit records. Attributable to the key identifier
-- only: no key material, raw IP addresses, tokens, query strings, or request
-- bodies are stored. The caller is represented by a keyed source
-- fingerprint, and rows are removed by retention cleanup.
CREATE TABLE "SellerApiKeyUsage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sellerId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "routeTemplate" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "sourceFingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SellerApiKeyUsage_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "Seller" ("id") ON DELETE CASCADE,
    CONSTRAINT "SellerApiKeyUsage_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "SellerApiKey" ("id") ON DELETE CASCADE
);

CREATE INDEX "SellerApiKeyUsage_sellerId_createdAt_idx" ON "SellerApiKeyUsage" ("sellerId", "createdAt");

CREATE INDEX "SellerApiKeyUsage_sellerId_keyId_createdAt_idx" ON "SellerApiKeyUsage" ("sellerId", "keyId", "createdAt");

CREATE INDEX "SellerApiKeyUsage_createdAt_idx" ON "SellerApiKeyUsage" ("createdAt");
