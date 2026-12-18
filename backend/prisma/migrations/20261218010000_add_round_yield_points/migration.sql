-- Materialized per-round yield (#1978). Written when a round resolves so the
-- yield series endpoint reads one indexed page instead of every round.
CREATE TABLE "round_yield_points" (
    "arena_id" TEXT NOT NULL,
    "round_number" INTEGER NOT NULL,
    "rate_bps" TEXT,
    "accrued_atomic" DECIMAL(78,0) NOT NULL,
    "cumulative_atomic" DECIMAL(78,0) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "round_yield_points_pkey" PRIMARY KEY ("arena_id", "round_number"),
    CONSTRAINT "round_yield_points_arena_id_fkey" FOREIGN KEY ("arena_id") REFERENCES "arenas"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
