import { z } from "zod";
import { AppointmentStatusSchema } from "./booking";
import { SizeClassSchema } from "./catalog";
import { IdSchema, IsoDateSchema, IsoInstantSchema, LocalizedTextSchema, MoneyCentsSchema } from "./common";
import { MediaViewSchema } from "./media";
import { PetViewSchema, SpeciesSchema, TemperamentSchema } from "./pets";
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

/** How a payment was taken. Recorded only: no card data is stored and nothing is processed. */
export const PaymentMethodSchema = z.enum(["CASH", "CARD_EXTERNAL", "ZELLE", "VENMO", "OTHER"]);
export type PaymentMethod = z.infer<typeof PaymentMethodSchema>;

/**
 * `POST /staff/appointments/:id/check-out` (OWNER, RECEPTION): up to 4 READY pets picked up
 * (`pickedUpByName` = who collected the pet) and up to 5 recorded payments; at least one of the two.
 * A payment whose `clientRef` this appointment already has is a replay: not recorded again.
 */
export const CheckOutSchema = z
  .object({
    pets: z
      .array(z.object({ visitId: IdSchema, pickedUpByName: z.string().trim().min(1).max(80) }).strict())
      .max(4)
      .default([]),
    payments: z
      .array(
        z
          .object({
            amountCents: z.number().int().min(1).max(10_000_000),
            method: PaymentMethodSchema,
            /** Idempotency key: a retried payment with the same key on the same appointment is recorded once. Lower-cased, so the key is case-insensitive. */
            clientRef: z.string().uuid().toLowerCase(),
          })
          .strict(),
      )
      .max(5)
      .default([]),
  })
  .strict()
  .refine((b) => b.pets.length > 0 || b.payments.length > 0, "Send at least one pet or one payment");
export type CheckOut = z.infer<typeof CheckOutSchema>;

/** One recorded payment (`GET /staff/appointments/:id/payments`, oldest first). */
export const PaymentViewSchema = z.object({
  id: IdSchema,
  amountCents: MoneyCentsSchema,
  method: PaymentMethodSchema,
  recordedBy: IdSchema,
  recordedAt: IsoInstantSchema,
  /** The idempotency key it was recorded with (null for rows recorded without one). */
  clientRef: z.string().nullable(),
});
export type PaymentView = z.infer<typeof PaymentViewSchema>;

/**
 * Check-out result for the whole appointment: every visit (by position), every payment (oldest
 * first), `totalDueCents` = sum of `priceCentsFinal ?? priceCentsQuoted` over visits not
 * CANCELLED/NO_SHOW, `totalPaidCents` = sum of the appointment's payments.
 */
export const CheckOutResultSchema = z.object({
  appointmentStatus: AppointmentStatusSchema,
  visits: z.array(StaffVisitViewSchema),
  payments: z.array(PaymentViewSchema),
  totalDueCents: MoneyCentsSchema,
  totalPaidCents: MoneyCentsSchema,
});
export type CheckOutResult = z.infer<typeof CheckOutResultSchema>;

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

export const ObservationKindSchema = z.enum(["MATTING", "FLEAS", "TICKS", "SKIN_IRRITATION", "EAR_ISSUE", "NAIL_ISSUE", "LUMP", "OTHER"]);
export type ObservationKind = z.infer<typeof ObservationKindSchema>;
export const SeveritySchema = z.enum(["LOW", "MEDIUM", "HIGH"]);
export type Severity = z.infer<typeof SeveritySchema>;

/** `POST /staff/visits/:id/observations`. `clientRef` is the offline-queue idempotency key; `mediaId` a READY photo of this visit. */
export const ObservationCreateSchema = z
  .object({
    kind: ObservationKindSchema,
    severity: SeveritySchema,
    note: z.string().trim().max(500).optional(),
    mediaId: IdSchema.optional(),
    clientRef: z.string().uuid(),
  })
  .strict();
export type ObservationCreate = z.infer<typeof ObservationCreateSchema>;

/** `recordedBy.displayName` is the employee profile display name, else "Staff" (never an email). */
export const ObservationViewSchema = z.object({
  id: IdSchema,
  kind: ObservationKindSchema,
  severity: SeveritySchema,
  note: z.string().nullable(),
  mediaId: IdSchema.nullable(),
  recordedBy: z.object({ id: IdSchema, displayName: z.string() }),
  createdAt: IsoInstantSchema,
});
export type ObservationView = z.infer<typeof ObservationViewSchema>;

/** `PATCH /staff/visits/:id/report`: at least one key; null clears a field. */
export const ReportPatchSchema = z
  .object({
    summaryNote: z.string().trim().max(2000).nullable().optional(),
    recommendations: z.string().trim().max(2000).nullable().optional(),
    nextVisitWeeks: z.number().int().min(1).max(52).nullable().optional(),
  })
  .strict()
  .refine(
    (b) => b.summaryNote !== undefined || b.recommendations !== undefined || b.nextVisitWeeks !== undefined,
    "Send at least one of summaryNote, recommendations, nextVisitWeeks",
  );
export type ReportPatch = z.infer<typeof ReportPatchSchema>;

/** `editableUntil` = publish time + 24 h (null while unpublished: editable without a deadline). */
export const ReportViewSchema = z.object({
  summaryNote: z.string().nullable(),
  recommendations: z.string().nullable(),
  nextVisitWeeks: z.number().int().nullable(),
  publishedAt: IsoInstantSchema.nullable(),
  editableUntil: IsoInstantSchema.nullable(),
});
export type ReportView = z.infer<typeof ReportViewSchema>;

/** `GET /staff/visits/:id`: the staff view plus pet (medical notes decrypted), observations, READY visit media, report, services. */
export const StaffVisitDetailSchema = StaffVisitViewSchema.extend({
  pet: PetViewSchema,
  observations: z.array(ObservationViewSchema),
  media: z.array(MediaViewSchema),
  report: ReportViewSchema.nullable(),
  services: z.array(z.object({ serviceId: IdSchema, name: LocalizedTextSchema })),
});
export type StaffVisitDetail = z.infer<typeof StaffVisitDetailSchema>;

/** `GET /staff/my-visits?date=`: default today in the location time zone. */
export const MyVisitsQuerySchema = z.object({ date: IsoDateSchema.optional() }).strict();
export type MyVisitsQuery = z.infer<typeof MyVisitsQuerySchema>;

/**
 * One visit of the caller's day. `pet.sizeClass` is the visit's size (check-in, else booking).
 * `nextAction`/`nextStage`: START of the first PENDING work step, else READY when no work step is
 * PENDING and the visit is not READY; null when the visit takes no step writes (not RECEIVED/IN_PROGRESS).
 */
export const MyVisitSchema = z.object({
  visit: StaffVisitViewSchema,
  pet: z.object({
    id: IdSchema,
    name: z.string(),
    species: SpeciesSchema,
    breed: z.string(),
    sizeClass: SizeClassSchema,
    allergies: z.array(z.string()),
    temperament: z.array(TemperamentSchema),
    hasMedicalNotes: z.boolean(),
  }),
  kennelName: z.string().nullable(),
  mySegments: z.array(z.object({ id: IdSchema, stage: z.string(), startsAt: IsoInstantSchema, endsAt: IsoInstantSchema })),
  nextAction: StepWriteSchema.innerType().shape.action.nullable(),
  nextStage: z.string().nullable(),
});
export type MyVisit = z.infer<typeof MyVisitSchema>;

/** `GET /staff/board?date=&locationId=`: `locationId` defaults to the default location (another one is 404). */
export const BoardQuerySchema = z.object({ date: IsoDateSchema, locationId: IdSchema.optional() }).strict();
export type BoardQuery = z.infer<typeof BoardQuerySchema>;

/** `GET /staff/board/stream?date=`: SSE of the default location's board channel for that local day. */
export const BoardStreamQuerySchema = z.object({ date: IsoDateSchema }).strict();
export type BoardStreamQuery = z.infer<typeof BoardStreamQuerySchema>;

/**
 * One segment on the board. `sizeClass` = size at check-in, else at booking. `currentStep` = the
 * visit's IN_PROGRESS step, else its last DONE step (by sort), else null (not checked in).
 */
export const BoardSegmentSchema = z.object({
  segmentId: IdSchema,
  appointmentId: IdSchema,
  visitId: IdSchema,
  petId: IdSchema,
  petName: z.string(),
  species: SpeciesSchema,
  sizeClass: SizeClassSchema,
  stage: z.enum(["BATH", "DRY", "GROOM", "FINISH", "KENNEL"]),
  startsAt: IsoInstantSchema,
  endsAt: IsoInstantSchema,
  appointmentStatus: AppointmentStatusSchema,
  visitStatus: PetVisitStatusSchema,
  currentStep: VisitStepViewSchema.shape.stage.nullable(),
  etaAt: IsoInstantSchema.nullable(),
  kennelConflict: z.boolean(),
  allergies: z.array(z.string()),
});
export type BoardSegment = z.infer<typeof BoardSegmentSchema>;

/** The day board: one column per staff member (by display name), one row per kennel (by name). */
export const BoardViewSchema = z.object({
  date: IsoDateSchema,
  locationId: IdSchema,
  columns: z.array(z.object({ staffId: IdSchema, displayName: z.string(), segments: z.array(BoardSegmentSchema) })),
  kennels: z.array(z.object({ resourceId: IdSchema, name: z.string(), segments: z.array(BoardSegmentSchema) })),
});
export type BoardView = z.infer<typeof BoardViewSchema>;

/**
 * `PATCH /staff/segments/:id` (OWNER, RECEPTION): new start of one work segment (duration kept).
 * `staffUserId`/`resourceId` absent = keep; `resourceId: null` clears it. `override` as in staff booking.
 */
export const SegmentMoveSchema = z
  .object({
    startsAt: IsoInstantSchema,
    staffUserId: IdSchema.optional(),
    resourceId: IdSchema.nullable().optional(),
    override: z.boolean().default(false),
  })
  .strict();
export type SegmentMove = z.infer<typeof SegmentMoveSchema>;
