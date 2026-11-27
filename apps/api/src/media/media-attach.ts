import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { MediaKind } from "@grooming/contracts";

/**
 * Inside the caller's transaction: a READY media of this organization whose
 * petId (and visitId when given) match and whose kind is in `kinds`; else 400
 * MEDIA_INVALID. Takes `FOR SHARE` on the row so a concurrent delete waits for
 * the caller's transaction. A plain function (no DI) so `PetsService` can use
 * it without a module cycle; `MediaService.assertAttachable` delegates here.
 */
export async function assertMediaAttachable(
  tx: Prisma.TransactionClient,
  orgId: string,
  mediaId: string,
  want: { petId: string; visitId?: string; kinds: MediaKind[] },
): Promise<void> {
  if (want.kinds.length === 0) throw notAttachable();
  const visit = want.visitId === undefined ? Prisma.empty : Prisma.sql`AND visit_id = ${want.visitId}::uuid`;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM media
    WHERE id = ${mediaId}::uuid AND organization_id = ${orgId}::uuid AND status = 'READY'
      AND pet_id = ${want.petId}::uuid AND kind::text IN (${Prisma.join(want.kinds)}) ${visit}
    FOR SHARE`;
  if (rows.length === 0) throw notAttachable();
}

const notAttachable = () => new BadRequestException({ code: "MEDIA_INVALID", message: "media not attachable" });
