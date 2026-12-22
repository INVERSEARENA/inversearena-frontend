-- These models were added to schema.prisma without a migration, so every query
-- on them failed (#1927).

-- CreateTable
CREATE TABLE "host_earnings" (
    "id" TEXT NOT NULL,
    "host_wallet" TEXT NOT NULL,
    "arena_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "ledger" INTEGER,
    "tx_hash" TEXT,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "host_earnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "player_ratings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL DEFAULT 1500,
    "deviation" DOUBLE PRECISION NOT NULL DEFAULT 350,
    "volatility" DOUBLE PRECISION NOT NULL DEFAULT 0.06,
    "games_played" INTEGER NOT NULL DEFAULT 0,
    "provisional" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "player_ratings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "arena_series" (
    "id" TEXT NOT NULL,
    "creator_address" TEXT NOT NULL,
    "template_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cadence" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "status" TEXT NOT NULL DEFAULT 'active',
    "end_condition" JSONB,
    "instances_created" INTEGER NOT NULL DEFAULT 0,
    "last_scheduled_at" TIMESTAMP(3),
    "next_scheduled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "arena_series_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "arena_series_instances" (
    "id" TEXT NOT NULL,
    "series_id" TEXT NOT NULL,
    "arena_id" TEXT,
    "scheduled_for" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "sign_request_payload" JSONB,
    "tx_hash" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "arena_series_instances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "host_earnings_host_wallet_occurred_at_id_idx" ON "host_earnings"("host_wallet", "occurred_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "host_earnings_arena_id_idx" ON "host_earnings"("arena_id");

-- CreateIndex
CREATE UNIQUE INDEX "host_earnings_arena_id_kind_tx_hash_asset_key" ON "host_earnings"("arena_id", "kind", "tx_hash", "asset");

-- CreateIndex
CREATE UNIQUE INDEX "player_ratings_user_id_key" ON "player_ratings"("user_id");

-- CreateIndex
CREATE INDEX "player_ratings_rating_idx" ON "player_ratings"("rating" DESC);

-- CreateIndex
CREATE INDEX "arena_series_creator_address_status_idx" ON "arena_series"("creator_address", "status");

-- CreateIndex
CREATE INDEX "arena_series_status_next_scheduled_at_idx" ON "arena_series"("status", "next_scheduled_at");

-- CreateIndex
CREATE INDEX "arena_series_instances_series_id_status_idx" ON "arena_series_instances"("series_id", "status");

-- CreateIndex
CREATE INDEX "arena_series_instances_scheduled_for_status_idx" ON "arena_series_instances"("scheduled_for", "status");

-- AddForeignKey
ALTER TABLE "arena_series_instances" ADD CONSTRAINT "arena_series_instances_series_id_fkey" FOREIGN KEY ("series_id") REFERENCES "arena_series"("id") ON DELETE CASCADE ON UPDATE CASCADE;
