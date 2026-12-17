-- Responsible-play limits and funded jackpot payouts (#1902, #1903)

-- #1902: per-user limits shared across all wallets, plus rolling spend ledger.
CREATE TABLE "player_limits" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL UNIQUE,
    "daily_limit_atomic" JSONB NOT NULL DEFAULT '{}',
    "weekly_limit_atomic" JSONB NOT NULL DEFAULT '{}',
    "monthly_limit_atomic" JSONB NOT NULL DEFAULT '{}',
    "max_concurrent_arenas" INTEGER,
    "self_exclusion_until" TIMESTAMP(3),
    "session_reminder_minutes" INTEGER,
    "pending_increases" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "player_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);

CREATE INDEX "player_limits_self_exclusion_until_idx" ON "player_limits"("self_exclusion_until");

CREATE TABLE "player_spend_entries" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "arena_id" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount_atomic" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "player_spend_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "player_spend_entries_user_id_arena_id_key" ON "player_spend_entries"("user_id", "arena_id");
CREATE INDEX "player_spend_entries_user_id_asset_created_at_idx" ON "player_spend_entries"("user_id", "asset", "created_at");
CREATE INDEX "player_spend_entries_user_id_created_at_idx" ON "player_spend_entries"("user_id", "created_at");

-- #1903: funded jackpot balance reconciliation.
ALTER TABLE "jackpots"
    ADD COLUMN "funding_tx_hash" TEXT,
    ADD COLUMN "on_chain_balance_atomic" BIGINT,
    ADD COLUMN "last_reconciled_at" TIMESTAMP(3);

ALTER TABLE "jackpot_awards"
    ADD COLUMN "idempotency_key" TEXT,
    ADD COLUMN "destination_account" TEXT,
    ADD COLUMN "source_tx_hash" TEXT,
    ADD COLUMN "payout_id" TEXT,
    ADD COLUMN "failure_reason" TEXT,
    ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "paid_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "jackpot_awards_idempotency_key_key" ON "jackpot_awards"("idempotency_key");
CREATE UNIQUE INDEX "jackpot_awards_jackpot_id_arena_id_winner_id_key" ON "jackpot_awards"("jackpot_id", "arena_id", "winner_id");
CREATE INDEX "jackpot_awards_winner_id_status_idx" ON "jackpot_awards"("winner_id", "status");
CREATE INDEX "jackpot_awards_tx_hash_idx" ON "jackpot_awards"("tx_hash");
