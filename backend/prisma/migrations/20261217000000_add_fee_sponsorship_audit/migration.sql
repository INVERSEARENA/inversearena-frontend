-- Issue #1883: durable audit row per fee-sponsorship eligibility token.
CREATE TABLE "fee_sponsorship_audit" (
  "token_id" TEXT NOT NULL,
  "winner_id" TEXT NOT NULL,
  "transaction_type" TEXT NOT NULL,
  "transaction_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "issued_at" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),

  CONSTRAINT "fee_sponsorship_audit_pkey" PRIMARY KEY ("token_id")
);

-- CreateIndex
CREATE INDEX "fee_sponsorship_audit_winner_id_transaction_type_transactio_idx" ON "fee_sponsorship_audit"("winner_id", "transaction_type", "transaction_id");
