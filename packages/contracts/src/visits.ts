import { z } from "zod";
import { AppointmentStatusSchema } from "./booking";
import { SizeClassSchema } from "./catalog";
import { IdSchema, IsoInstantSchema, MoneyCentsSchema } from "./common";
import { VaccineTypeSchema } from "./settings";

export const StepStageSchema = z.enum(["RECEIVED", "BATH", "DRY", "GROOM", "FINISH", "READY"]);
export type StepStage = z.infer<typeof StepStageSchema>;
export const StepStatusSchema = z.enum(["PENDING", "IN_PROGRESS", "DONE", "SKIPPED"]);
export type StepStatus = z.infer<typeof StepStatusSchema>;
export const PetVisitStatusSchema = z.enum(["BOOKED", "RECEIVED", "IN_PROGRESS", "READY", "PICKED_UP", "CANCELLED", "NO_SHOW"]);
export type PetVisitStatus = z.infer<typeof PetVisitStatusSchema>;

/** `POST /staff/appointments/:id/check-in`: 1-4 visits of the appointment, each checked in once. */
export const CheckInSchema = z
  .object({
    pets: z
      .array(
        z
          .object({
            visitId: IdSchema,
            /** Grams, measured at the desk. */
            weightG: z.number().int().min(1).max(150_000).optional(),
            kennelResourceId: IdSchema.optional(),
            /** Vaccine records of this pet to mark verified before the vaccine check. */
            verifyVaccineIds: z.array(IdSchema).max(10).default([]),
            priceAdjust: z
              .object({ cents: z.number().int().min(-100_000).max(100_000), reason: z.string().trim().min(1).max(200) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(4),
  })
  .strict();
export type CheckIn = z.infer<typeof CheckInSchema>;

export const VisitStepViewSchema = z.object({
  stage: StepStageSchema,
  sort: z.number().int(),
  status: StepStatusSchema,
  startedAt: IsoInstantSchema.nullable(),
  finishedAt: IsoInstantSchema.nullable(),
  /** `displayName` is the employee profile display name, else "Staff" (never an email). */
  performedBy: z.object({ id: IdSchema, displayName: z.string() }).nullable(),
  skipReason: z.string().nullable(),
});
export type VisitStepView = z.infer<typeof VisitStepViewSchema>;

/** One pet visit for staff. `sizeClass` = size at check-in, else at booking. Steps ordered by `sort`. */
export const StaffVisitViewSchema = z.object({
  id: IdSchema,
  appointmentId: IdSchema,
  petId: IdSchema,
  petName: z.string(),
  status: PetVisitStatusSchema,
  sizeClass: SizeClassSchema,
  etaAt: IsoInstantSchema.nullable(),
  readyAt: IsoInstantSchema.nullable(),
  pickedUpAt: IsoInstantSchema.nullable(),
  kennelResourceId: IdSchema.nullable(),
  kennelConflict: z.boolean(),
  priceCentsQuoted: MoneyCentsSchema,
  priceCentsFinal: MoneyCentsSchema.nullable(),
  steps: z.array(VisitStepViewSchema),
});
export type StaffVisitView = z.infer<typeof StaffVisitViewSchema>;

export const VaccineCheckViewSchema = z.object({
  ok: z.boolean(),
  missing: z.array(VaccineTypeSchema),
  expired: z.array(VaccineTypeSchema),
  unverified: z.array(VaccineTypeSchema),
});
export type VaccineCheckView = z.infer<typeof VaccineCheckViewSchema>;

export const CheckInResultSchema = z.object({
  appointmentStatus: AppointmentStatusSchema,
  pets: z.array(
    z.object({
      visit: StaffVisitViewSchema,
      sizeClassChanged: z.boolean(),
      /** The new quote when the size class changed (sum over the visit's services), else null. */
      requote: z.object({ priceCents: MoneyCentsSchema, durationMin: z.number().int() }).nullable(),
      vaccines: VaccineCheckViewSchema,
    }),
  ),
});
export type CheckInResult = z.infer<typeof CheckInResultSchema>;

/** Work stages a step write names (`RECEIVED` and `READY` are not work stages). */
export const WorkStageSchema = z.enum(["BATH", "DRY", "GROOM", "FINISH"]);
export type WorkStage = z.infer<typeof WorkStageSchema>;

/**
 * `POST /staff/visits/:id/steps`. START/SKIP need `stage`, READY forbids it;
 * SKIP needs `reason`. `clientRef` is the offline-queue idempotency key;
 * `occurredAt` is the device time of the tap (clamped server-side).
 */
export const StepWriteSchema = z
  .object({
    action: z.enum(["START", "SKIP", "READY"]),
    stage: WorkStageSchema.optional(),
    reason: z.string().trim().min(1).max(200).optional(),
    performedBy: IdSchema.optional(),
    clientRef: z.string().uuid(),
    occurredAt: IsoInstantSchema.optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.action === "READY" && b.stage !== undefined) ctx.addIssue({ code: "custom", path: ["stage"], message: "READY takes no stage" });
    if (b.action !== "READY" && b.stage === undefined) ctx.addIssue({ code: "custom", path: ["stage"], message: `${b.action} needs a stage` });
    if (b.action === "SKIP" && b.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "SKIP needs a reason" });
  });
export type StepWrite = z.infer<typeof StepWriteSchema>;

/** `PATCH /staff/visits/:id/steps/:stage` (OWNER, RECEPTION): at least one key. */
export const StepCorrectionSchema = z
  .object({
    startedAt: IsoInstantSchema.nullable().optional(),
    finishedAt: IsoInstantSchema.nullable().optional(),
    performedBy: IdSchema.optional(),
  })
  .strict()
  .refine((b) => b.startedAt !== undefined || b.finishedAt !== undefined || b.performedBy !== undefined, "Send at least one of startedAt, finishedAt, performedBy");
export type StepCorrection = z.infer<typeof StepCorrectionSchema>;
