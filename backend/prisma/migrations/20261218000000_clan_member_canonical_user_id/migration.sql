-- Clan membership keyed by canonical user id (#1977).
--
-- Older writers stored the wallet address in clan_members.user_id. Map those
-- rows to users.id, unless the user already has a membership row (the
-- one-clan-per-user index would reject it); anything left over is reported.
UPDATE "clan_members" cm
SET "user_id" = u."id"
FROM "users" u
WHERE cm."user_id" = u."wallet_address"
  AND NOT EXISTS (SELECT 1 FROM "clan_members" x WHERE x."user_id" = u."id");

DO $$
DECLARE
  unresolved integer;
BEGIN
  SELECT count(*) INTO unresolved
  FROM "clan_members" cm
  WHERE NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = cm."user_id");
  IF unresolved > 0 THEN
    RAISE WARNING 'clan_members: % row(s) have a user_id that matches no user; review before relying on clan membership', unresolved;
  END IF;
END $$;

-- One active clan per user. Leaving or being kicked deletes the row, so every
-- row is an active membership. The original table declared user_id UNIQUE
-- inline; this makes the guarantee explicit for databases created otherwise.
CREATE UNIQUE INDEX IF NOT EXISTS "clan_members_user_id_key" ON "clan_members"("user_id");
