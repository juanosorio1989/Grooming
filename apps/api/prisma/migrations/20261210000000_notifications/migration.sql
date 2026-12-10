-- Notification SMS: dedupe key, template vars, retry schedule and source event on notification_log;
-- INBOUND_START consent source (owner texts START).
-- dedupe_key is NOT NULL without a default: notification_log has no rows in any environment yet
-- (nothing writes it before Plan 06). On a non-empty table this migration fails instead of guessing keys.
-- Reversible by hand, except the enum value (Postgres cannot drop one; an unused INBOUND_START is harmless):
--   DROP INDEX IF EXISTS "notification_log_organization_id_dedupe_key_key";
--   DROP INDEX IF EXISTS "notification_log_status_next_attempt_at_idx";
--   ALTER TABLE "notification_log" DROP COLUMN IF EXISTS "dedupe_key", DROP COLUMN IF EXISTS "next_attempt_at",
--     DROP COLUMN IF EXISTS "outbox_event_id", DROP COLUMN IF EXISTS "vars";

-- AlterEnum
ALTER TYPE "consent_source" ADD VALUE 'INBOUND_START';

-- AlterTable
ALTER TABLE "notification_log" ADD COLUMN     "dedupe_key" TEXT NOT NULL,
ADD COLUMN     "next_attempt_at" TIMESTAMPTZ(3),
ADD COLUMN     "outbox_event_id" UUID,
ADD COLUMN     "vars" JSONB NOT NULL DEFAULT '{}';

-- CreateIndex
CREATE INDEX "notification_log_status_next_attempt_at_idx" ON "notification_log"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_log_organization_id_dedupe_key_key" ON "notification_log"("organization_id", "dedupe_key");

