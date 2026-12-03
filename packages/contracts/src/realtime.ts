import { z } from "zod";
import { IdSchema, IsoInstantSchema } from "./common";

/** Wire event sent over SSE to board and tracking clients. */
export const VisitEventSchema = z.object({
  type: z.enum(["visit", "segment", "kennel_conflict"]),
  appointmentId: IdSchema,
  visitId: IdSchema,
  step: z.enum(["RECEIVED", "BATH", "DRY", "GROOM", "FINISH", "READY"]).nullable(),
  stepStatus: z.enum(["PENDING", "IN_PROGRESS", "DONE", "SKIPPED"]).nullable(),
  status: z.enum(["BOOKED", "RECEIVED", "IN_PROGRESS", "READY", "PICKED_UP", "CANCELLED", "NO_SHOW"]),
  eta: IsoInstantSchema.nullable(),
  at: IsoInstantSchema,
});
export type VisitEvent = z.infer<typeof VisitEventSchema>;
