-- AlterTable
ALTER TABLE "pet_visit" ADD COLUMN     "eta_notified_eta" TIMESTAMPTZ(3),
ADD COLUMN     "kennel_conflict_at" TIMESTAMPTZ(3),
ADD COLUMN     "price_adjust_reason" TEXT;

-- CreateTable
CREATE TABLE "visit_write" (
    "organization_id" UUID NOT NULL,
    "client_ref" TEXT NOT NULL,
    "pet_visit_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "visit_write_pkey" PRIMARY KEY ("organization_id","client_ref")
);

-- CreateIndex
CREATE INDEX "visit_write_pet_visit_id_idx" ON "visit_write"("pet_visit_id");

-- AddForeignKey
ALTER TABLE "visit_write" ADD CONSTRAINT "visit_write_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "visit_write" ADD CONSTRAINT "visit_write_pet_visit_id_fkey" FOREIGN KEY ("pet_visit_id") REFERENCES "pet_visit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
