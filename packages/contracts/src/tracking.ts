import { z } from "zod";
import { AppointmentStatusSchema } from "./booking";
import { BookingModeSchema } from "./catalog";
import { IdSchema, IsoInstantSchema, LocalizedTextSchema, MoneyCentsSchema } from "./common";
import { SpeciesSchema } from "./pets";
import { ObservationKindSchema, PetVisitStatusSchema, SeveritySchema, StepStageSchema, StepStatusSchema } from "./visits";

/** One step as owners see it: `at` = startedAt ?? finishedAt; `by` = performer display name ("Staff" without a profile), null when nobody performed it. */
export const TrackStepSchema = z.object({
  stage: StepStageSchema,
  status: StepStatusSchema,
  at: IsoInstantSchema.nullable(),
  by: z.string().nullable(),
});
export type TrackStep = z.infer<typeof TrackStepSchema>;

/** A published report card. Media ids are read through the tracking media route or `GET /media/:id/url`. */
export const TrackReportSchema = z.object({
  summaryNote: z.string().nullable(),
  recommendations: z.string().nullable(),
  nextVisitWeeks: z.number().int().nullable(),
  publishedAt: IsoInstantSchema,
  observations: z.array(
    z.object({ kind: ObservationKindSchema, severity: SeveritySchema, note: z.string().nullable(), mediaId: IdSchema.nullable() }),
  ),
  media: z.array(z.object({ id: IdSchema, kind: z.enum(["BEFORE", "AFTER", "STEP"]) })),
});
export type TrackReport = z.infer<typeof TrackReportSchema>;

/** One pet of a tracked appointment. `report` is null until the report is published. */
export const TrackPetSchema = z.object({
  visitId: IdSchema,
  petName: z.string(),
  species: SpeciesSchema,
  services: z.array(LocalizedTextSchema),
  status: PetVisitStatusSchema,
  etaAt: IsoInstantSchema.nullable(),
  readyAt: IsoInstantSchema.nullable(),
  steps: z.array(TrackStepSchema),
  report: TrackReportSchema.nullable(),
});
export type TrackPet = z.infer<typeof TrackPetSchema>;

/** `GET /track/:token` and `GET /me/appointments/:id/tracking`. No owner name, phone or email; no staff emails. */
export const TrackViewSchema = z.object({
  appointmentId: IdSchema,
  status: AppointmentStatusSchema,
  bookingMode: BookingModeSchema,
  startsAt: IsoInstantSchema,
  dropOffAt: IsoInstantSchema.nullable(),
  pets: z.array(TrackPetSchema),
  /** Polling interval for clients without a live stream. */
  pollAfterSec: z.literal(30),
});
export type TrackView = z.infer<typeof TrackViewSchema>;

/** `GET /me/pets/:id/history`: newest first. `date` = the appointment start. */
export const PetHistorySchema = z.array(
  z.object({
    visitId: IdSchema,
    appointmentId: IdSchema,
    date: IsoInstantSchema,
    status: PetVisitStatusSchema,
    services: z.array(LocalizedTextSchema),
    steps: z.array(TrackStepSchema),
    report: TrackReportSchema.nullable(),
    /** The visit's final price, else its quoted price (the name is kept for compatibility). */
    priceCentsFinal: MoneyCentsSchema.nullable(),
  }),
);
export type PetHistory = z.infer<typeof PetHistorySchema>;
