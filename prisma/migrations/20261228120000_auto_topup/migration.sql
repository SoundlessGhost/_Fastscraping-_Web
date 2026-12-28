-- Wallet money becomes request credits by itself, and clients can let a saved
-- card top the key up when it runs low. Additive only: nothing is dropped.

ALTER TABLE "WalletTxn" ADD COLUMN "applyKeyId" TEXT, ADD COLUMN "applyState" TEXT;
CREATE INDEX "WalletTxn_applyState_idx" ON "WalletTxn"("applyState");

CREATE TABLE "CreditGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "proof" TEXT NOT NULL,
    "requests" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "per1000" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "totalAfter" INTEGER,
    "alertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),
    CONSTRAINT "CreditGrant_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CreditGrant_status_createdAt_idx" ON "CreditGrant"("status", "createdAt");
CREATE INDEX "CreditGrant_userId_createdAt_idx" ON "CreditGrant"("userId", "createdAt");
ALTER TABLE "CreditGrant" ADD CONSTRAINT "CreditGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AutoTopup" (
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "keyId" TEXT NOT NULL,
    "thresholdRequests" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "monthlyCapCents" INTEGER NOT NULL,
    "stripeCustomerId" TEXT,
    "paymentMethodId" TEXT,
    "cardBrand" TEXT,
    "cardLast4" TEXT,
    "setupSessionId" TEXT,
    "consentAt" TIMESTAMP(3),
    "pausedReason" TEXT,
    "capNotifiedFor" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AutoTopup_pkey" PRIMARY KEY ("userId")
);
CREATE INDEX "AutoTopup_enabled_idx" ON "AutoTopup"("enabled");
ALTER TABLE "AutoTopup" ADD CONSTRAINT "AutoTopup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AutoCharge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "customerId" TEXT NOT NULL,
    "paymentMethodId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "paymentIntentId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AutoCharge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AutoCharge_paymentIntentId_key" ON "AutoCharge"("paymentIntentId");
CREATE INDEX "AutoCharge_userId_createdAt_idx" ON "AutoCharge"("userId", "createdAt");
CREATE INDEX "AutoCharge_status_idx" ON "AutoCharge"("status");
ALTER TABLE "AutoCharge" ADD CONSTRAINT "AutoCharge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
