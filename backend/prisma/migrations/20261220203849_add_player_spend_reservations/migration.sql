-- #1902: Atomic reservations for pending join intents to prevent concurrent spend limit exceeding.
CREATE TABLE "player_spend_reservations" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "intent_id" TEXT NOT NULL,
    "arena_id" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "amount_atomic" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "player_spend_reservations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "player_spend_reservations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "player_spend_reservations_intent_id_key" ON "player_spend_reservations"("intent_id");
CREATE INDEX "player_spend_reservations_user_id_asset_expires_at_idx" ON "player_spend_reservations"("user_id", "asset", "expires_at");
