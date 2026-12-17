-- Referral reward settlement state, integer base-unit amounts and sybil review data
ALTER TABLE "referral_rewards"
  ADD COLUMN "reward_amount_base_units" TEXT,
  ADD COLUMN "reward_bps" INTEGER,
  ADD COLUMN "idempotency_key" TEXT NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN "payout_tx_hash" TEXT,
  ADD COLUMN "payout_transaction_id" TEXT,
  ADD COLUMN "failure_reason" TEXT,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "next_attempt_at" TIMESTAMP(3),
  ADD COLUMN "sybil_risk_score" DOUBLE PRECISION,
  ADD COLUMN "sybil_reviewed_at" TIMESTAMP(3),
  ADD COLUMN "submitted_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "referral_rewards_idempotency_key_key"
  ON "referral_rewards"("idempotency_key");

CREATE INDEX "referral_rewards_state_next_attempt_at_created_at_idx"
  ON "referral_rewards"("state", "next_attempt_at", "created_at");
CREATE INDEX "referral_rewards_state_payout_transaction_id_idx"
  ON "referral_rewards"("state", "payout_transaction_id");

-- Shared sybil flag table consumed by the ranked leaderboard SQL (#1635, #1907).
CREATE TABLE IF NOT EXISTS "sybil_flags" (
    "id" TEXT NOT NULL,
    "arena_result_id" TEXT NOT NULL,
    "wallet_address" TEXT NOT NULL,
    "signals" JSONB NOT NULL,
    "risk_score" DOUBLE PRECISION NOT NULL,
    "flagged_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMP(3),
    "review_decision" TEXT,

    CONSTRAINT "sybil_flags_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "sybil_flags_arena_result_id_wallet_address_key"
  ON "sybil_flags"("arena_result_id", "wallet_address");
CREATE INDEX IF NOT EXISTS "sybil_flags_wallet_address_reviewed_at_idx"
  ON "sybil_flags"("wallet_address", "reviewed_at");

-- Public template gallery, immutable clone lineage and usage counts (#1911).
ALTER TABLE "creator_templates"
  ADD COLUMN "visibility" TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN "cloned_from_id" TEXT,
  ADD COLUMN "cloned_revision" INTEGER,
  ADD COLUMN "usage_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "moderation_note" TEXT;

CREATE INDEX "creator_templates_visibility_status_created_at_id_idx"
  ON "creator_templates"("visibility", "status", "created_at" DESC, "id" DESC);
CREATE INDEX "creator_templates_cloned_from_id_cloned_revision_idx"
  ON "creator_templates"("cloned_from_id", "cloned_revision");
