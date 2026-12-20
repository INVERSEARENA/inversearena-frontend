-- Convert stringly-typed status columns to Postgres enum types (#1974).
--
-- Pre-migration audit: the DO block below aborts the whole migration (it runs
-- in one transaction) when any row holds a value outside its enum, naming the
-- offending values. To inspect before deploying, run per column:
--   SELECT "<column>", count(*) FROM "<table>" GROUP BY 1 ORDER BY 2 DESC;
-- Fix or remove the reported rows, then re-run the migration. Each ALTER below
-- rewrites its table once (O(rows)) under an ACCESS EXCLUSIVE lock.

DO $audit$
DECLARE offending text;
BEGIN
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "notification_deliveries" WHERE "status" NOT IN ('pending', 'sent', 'delivered', 'failed');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'notification_deliveries.status holds values outside NotificationDeliveryStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "host_whitelist_applications" WHERE "status" NOT IN ('PENDING', 'APPROVED', 'REJECTED', 'CONFIRMED');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'host_whitelist_applications.status holds values outside HostWhitelistApplicationStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "arena_projection_checkpoints" WHERE "status" NOT IN ('idle', 'replaying', 'caught_up', 'failed');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'arena_projection_checkpoints.status holds values outside ArenaProjectionCheckpointStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "idempotent_commands" WHERE "status" NOT IN ('in_progress', 'completed', 'failed');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'idempotent_commands.status holds values outside IdempotentCommandStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "component"::text, ', ') INTO offending FROM "status_incidents" WHERE "component" NOT IN ('api', 'stream', 'keeper', 'rpc', 'oracle', 'database', 'redis');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'status_incidents.component holds values outside StatusIncidentComponent: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "status_incidents" WHERE "status" NOT IN ('degraded', 'partial_outage', 'major_outage', 'maintenance');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'status_incidents.status holds values outside StatusIncidentStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "jackpot_awards" WHERE "status" NOT IN ('pending', 'processing', 'paid', 'failed');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'jackpot_awards.status holds values outside JackpotAwardStatus: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "message_type"::text, ', ') INTO offending FROM "arena_messages" WHERE "message_type" NOT IN ('chat', 'reaction');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'arena_messages.message_type holds values outside ArenaMessageType: %', offending;
  END IF;
  SELECT string_agg(DISTINCT "status"::text, ', ') INTO offending FROM "arena_messages" WHERE "status" NOT IN ('active', 'muted', 'deleted');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'arena_messages.status holds values outside ArenaMessageStatus: %', offending;
  END IF;
END
$audit$;

CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('pending', 'sent', 'delivered', 'failed');

CREATE TYPE "HostWhitelistApplicationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CONFIRMED');

CREATE TYPE "ArenaProjectionCheckpointStatus" AS ENUM ('idle', 'replaying', 'caught_up', 'failed');

CREATE TYPE "IdempotentCommandStatus" AS ENUM ('in_progress', 'completed', 'failed');

CREATE TYPE "StatusIncidentComponent" AS ENUM ('api', 'stream', 'keeper', 'rpc', 'oracle', 'database', 'redis');

CREATE TYPE "StatusIncidentStatus" AS ENUM ('degraded', 'partial_outage', 'major_outage', 'maintenance');

CREATE TYPE "JackpotAwardStatus" AS ENUM ('pending', 'processing', 'paid', 'failed');

CREATE TYPE "ArenaMessageType" AS ENUM ('chat', 'reaction');

CREATE TYPE "ArenaMessageStatus" AS ENUM ('active', 'muted', 'deleted');

ALTER TABLE "notification_deliveries"
  ALTER COLUMN "status" TYPE "NotificationDeliveryStatus" USING ("status"::"NotificationDeliveryStatus");

ALTER TABLE "host_whitelist_applications"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "HostWhitelistApplicationStatus" USING ("status"::"HostWhitelistApplicationStatus"),
  ALTER COLUMN "status" SET DEFAULT 'PENDING';

ALTER TABLE "arena_projection_checkpoints"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "ArenaProjectionCheckpointStatus" USING ("status"::"ArenaProjectionCheckpointStatus"),
  ALTER COLUMN "status" SET DEFAULT 'idle';

ALTER TABLE "idempotent_commands"
  ALTER COLUMN "status" TYPE "IdempotentCommandStatus" USING ("status"::"IdempotentCommandStatus");

ALTER TABLE "status_incidents"
  ALTER COLUMN "component" TYPE "StatusIncidentComponent" USING ("component"::"StatusIncidentComponent");

ALTER TABLE "status_incidents"
  ALTER COLUMN "status" TYPE "StatusIncidentStatus" USING ("status"::"StatusIncidentStatus");

ALTER TABLE "jackpot_awards"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "JackpotAwardStatus" USING ("status"::"JackpotAwardStatus"),
  ALTER COLUMN "status" SET DEFAULT 'pending';

ALTER TABLE "arena_messages"
  ALTER COLUMN "message_type" DROP DEFAULT,
  ALTER COLUMN "message_type" TYPE "ArenaMessageType" USING ("message_type"::"ArenaMessageType"),
  ALTER COLUMN "message_type" SET DEFAULT 'chat';

ALTER TABLE "arena_messages"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "ArenaMessageStatus" USING ("status"::"ArenaMessageStatus"),
  ALTER COLUMN "status" SET DEFAULT 'active';
