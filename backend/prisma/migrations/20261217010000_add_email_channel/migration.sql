-- Email notification channel (#1896).

-- In schema.prisma since the weekly digest was added, but no migration created
-- it. IF NOT EXISTS because some databases may have it from `prisma db push`.
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "digest_notifications" BOOLEAN NOT NULL DEFAULT true;

-- Addresses stored so far were never verified, so they stay unmailed until
-- their owner confirms them: "email_verified_at" starts out NULL.
ALTER TABLE "notification_preferences" ADD COLUMN "email_locale" TEXT NOT NULL DEFAULT 'en';
ALTER TABLE "notification_preferences" ADD COLUMN "email_verified_at" TIMESTAMP(3);
ALTER TABLE "notification_preferences" ADD COLUMN "email_verification_hash" TEXT;
ALTER TABLE "notification_preferences" ADD COLUMN "email_verification_expires" TIMESTAMP(3);
ALTER TABLE "notification_preferences" ADD COLUMN "email_opt_outs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE UNIQUE INDEX "notification_preferences_email_verification_hash_key" ON "notification_preferences"("email_verification_hash");

CREATE TABLE "email_suppressions" (
    "address_hash" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("address_hash")
);
