-- #1979: typed participation/stake rows and bigint current pot on arena_stats.
CREATE TABLE "round_choices" (
    "id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "arena_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "choice" TEXT,
    "stake_atomic" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "round_choices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "round_choices_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "round_choices_arena_id_fkey" FOREIGN KEY ("arena_id") REFERENCES "arenas"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "round_choices_round_id_user_id_key" ON "round_choices"("round_id", "user_id");
CREATE INDEX "round_choices_arena_id_round_id_idx" ON "round_choices"("arena_id", "round_id");

ALTER TABLE "arena_stats" ADD COLUMN "current_pot_atomic" BIGINT NOT NULL DEFAULT 0;
