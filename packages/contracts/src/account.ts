import { z } from "zod";
import { AppointmentViewSchema } from "./booking";
import { IdSchema, IsoInstantSchema } from "./common";
import { CustomerViewSchema, IdentityViewSchema } from "./customers";
import { PetViewSchema, VaccineViewSchema } from "./pets";

/** Notification channels a consent applies to. */
export const NotificationChannelSchema = z.enum(["WHATSAPP", "SMS", "EMAIL"]);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

/** Where a consent change came from (Prisma `ConsentSource`). */
export const ConsentSourceSchema = z.enum(["BOOKING_FORM", "PROFILE", "RECEPTION", "INBOUND_STOP", "INBOUND_START"]);
export type ConsentSource = z.infer<typeof ConsentSourceSchema>;

/**
 * `GET /me/export`: everything the shop holds about the signed-in customer.
 * Never contains staff-only private notes or provider subjects. Media: READY
 * rows only (visit photos only once the visit's report is published), each with
 * a presigned GET `url` valid until `urlExpiresAt` (600 s).
 */
export const MeExportSchema = z.object({
  exportedAt: IsoInstantSchema,
  customer: CustomerViewSchema,
  identities: z.array(IdentityViewSchema.extend({ linkedAt: IsoInstantSchema })),
  consents: z.array(
    z.object({ channel: NotificationChannelSchema, granted: z.boolean(), source: ConsentSourceSchema, changedAt: IsoInstantSchema }),
  ),
  /** Every pet of the customer; `deletedAt` is null for a live pet, the removal instant for a removed one. */
  pets: z.array(PetViewSchema.extend({ vaccines: z.array(VaccineViewSchema), deletedAt: IsoInstantSchema.nullable() })),
  appointments: z.array(AppointmentViewSchema),
  media: z.array(
    z.object({
      id: IdSchema,
      kind: z.string(),
      petId: IdSchema,
      visitId: IdSchema.nullable(),
      createdAt: IsoInstantSchema,
      url: z.string().url(),
      urlExpiresAt: IsoInstantSchema,
    }),
  ),
});
export type MeExport = z.infer<typeof MeExportSchema>;
