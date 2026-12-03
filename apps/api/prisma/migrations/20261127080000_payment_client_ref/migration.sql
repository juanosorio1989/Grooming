-- Idempotency key for recorded payments (check-out retries). Additive and nullable: existing rows keep NULL,
-- and NULLs never collide in the unique index.
-- Reversible by hand:
--   DROP INDEX IF EXISTS "payment_record_organization_id_client_ref_key";
--   ALTER TABLE "payment_record" DROP COLUMN IF EXISTS "client_ref";

-- AlterTable
ALTER TABLE "payment_record" ADD COLUMN     "client_ref" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "payment_record_organization_id_client_ref_key" ON "payment_record"("organization_id", "client_ref");
