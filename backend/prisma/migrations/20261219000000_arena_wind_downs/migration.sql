-- #1973: keeper progress for arenas wound down after a registry disable.
CREATE TYPE "WindDownStatus" AS ENUM ('pending', 'submitted', 'failed');

CREATE TABLE "arena_wind_downs" (
  "arena_id"   TEXT NOT NULL,
  "disabled"   JSONB NOT NULL,
  "status"     "WindDownStatus" NOT NULL DEFAULT 'pending',
  "attempts"   INTEGER NOT NULL DEFAULT 0,
  "tx_hash"    TEXT,
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "arena_wind_downs_pkey" PRIMARY KEY ("arena_id")
);

CREATE INDEX "arena_wind_downs_status_updated_at_idx" ON "arena_wind_downs"("status", "updated_at");
