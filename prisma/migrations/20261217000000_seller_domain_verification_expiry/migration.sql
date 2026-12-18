-- Make seller domain ownership evidence time-bounded. Existing verified
-- rows keep their issue timestamp and expire 90 days after it, so evidence
-- verified long ago is expired (and must be renewed) rather than active
-- forever. Seller identity and audit history are untouched.
ALTER TABLE "Seller" ADD COLUMN "domainVerificationExpiresAt" TIMESTAMP;
ALTER TABLE "SellerDomain" ADD COLUMN "challengeIssuedAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "SellerDomain" ADD COLUMN "verificationExpiresAt" TIMESTAMP;
ALTER TABLE "SellerDomain" ADD COLUMN "renewalPendingAt" TIMESTAMP;

UPDATE "Seller"
SET "domainVerificationExpiresAt" = "domainVerifiedAt" + INTERVAL '90 days'
WHERE "domainVerifiedAt" IS NOT NULL;

UPDATE "SellerDomain"
SET "verificationExpiresAt" = "verifiedAt" + INTERVAL '90 days',
    "challengeIssuedAt" = "createdAt"
WHERE "verifiedAt" IS NOT NULL;

UPDATE "SellerDomain"
SET "challengeIssuedAt" = "createdAt"
WHERE "verifiedAt" IS NULL;

CREATE INDEX "SellerDomain_verificationExpiresAt_idx" ON "SellerDomain" ("verificationExpiresAt");
