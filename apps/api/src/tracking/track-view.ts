import { NotFoundException } from "@nestjs/common";
import { LocalizedTextSchema, type LocalizedText, type TrackReport, type TrackStep, type TrackView } from "@grooming/contracts";
import type { Prisma } from "@prisma/client";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import type { PrismaService } from "../prisma/prisma.service.js";
import { staffDisplayName } from "../visits/visit-view.js";

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

/** Visit media kinds an owner may see in a published report. */
export const REPORT_MEDIA_KINDS = ["BEFORE", "AFTER", "STEP"] as const;

/**
 * What an owner-facing view reads of a visit: steps with the performer's
 * display name only, services' localized names, and the report with its
 * observations and READY visit media. Never staff emails or owner contact data.
 */
export const OWNER_VISIT_SELECT = {
  id: true,
  appointmentId: true,
  status: true,
  etaAt: true,
  readyAt: true,
  priceCentsFinal: true,
  priceCentsQuoted: true,
  reportPublishedAt: true,
  pet: { select: { name: true, species: true } },
  services: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { service: { select: { name: true } } } },
  steps: {
    orderBy: { sort: "asc" },
    select: {
      stage: true,
      status: true,
      startedAt: true,
      finishedAt: true,
      performedBy: { select: { employeeProfile: { select: { displayName: true } } } },
    },
  },
  report: { select: { summaryNote: true, recommendations: true, nextVisitWeeks: true, publishedAt: true } },
  observations: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { kind: true, severity: true, note: true, mediaId: true } },
  media: {
    where: { status: "READY", kind: { in: [...REPORT_MEDIA_KINDS] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, kind: true },
  },
} satisfies Prisma.PetVisitSelect;

export type OwnerVisitRow = Prisma.PetVisitGetPayload<{ select: typeof OWNER_VISIT_SELECT }>;

export function ownerSteps(v: OwnerVisitRow): TrackStep[] {
  return v.steps.map((s) => ({
    stage: s.stage,
    status: s.status,
    at: iso(s.startedAt ?? s.finishedAt),
    by: s.performedBy ? staffDisplayName(s.performedBy.employeeProfile) : null,
  }));
}

/** The report card, or null until it is published (both publish markers must be set). */
export function ownerReport(v: OwnerVisitRow): TrackReport | null {
  if (v.reportPublishedAt === null || v.report === null || v.report.publishedAt === null) return null;
  return {
    summaryNote: v.report.summaryNote,
    recommendations: v.report.recommendations,
    nextVisitWeeks: v.report.nextVisitWeeks,
    publishedAt: v.report.publishedAt.toISOString(),
    observations: v.observations.map((o) => ({ kind: o.kind, severity: o.severity, note: o.note, mediaId: o.mediaId })),
    media: v.media.map((m) => ({ id: m.id, kind: m.kind as (typeof REPORT_MEDIA_KINDS)[number] })),
  };
}

export const ownerServices = (v: OwnerVisitRow): LocalizedText[] => v.services.map((s) => LocalizedTextSchema.parse(s.service.name));

/**
 * An appointment of `orgId` that owners may track, else 404: not HELD (nor a
 * hold-shaped row), not CANCELLED before check-in, and its customer not
 * deleted (a deleted account's visits stay for the shop but are not shown).
 * `customerId` restricts it to that customer's appointments.
 */
export function trackableWhere(orgId: string, appointmentId: string, customerId?: string): Prisma.AppointmentWhereInput {
  return {
    id: appointmentId,
    organizationId: orgId,
    holdExpiresAt: null,
    customer: { deletedAt: null, ...(customerId !== undefined ? { id: customerId } : {}) },
    NOT: [{ status: "HELD" }, { status: "CANCELLED", checkedInAt: null }],
  };
}

/** 404 unless the appointment is trackable (see `trackableWhere`). */
export async function assertTrackable(db: PrismaService, orgId: string, appointmentId: string, customerId?: string): Promise<void> {
  const n = await db.appointment.count({ where: trackableWhere(orgId, appointmentId, customerId) });
  if (n === 0) throw notFound();
}

/**
 * The tracking page view: pets by position (soft-deleted pets left out), steps
 * by sort, reports only when published. No owner name, phone or email and no staff email. 404 unless the
 * appointment is trackable (`customerId`: only that customer's).
 */
export async function trackView(db: PrismaService, orgId: string, appointmentId: string, customerId?: string): Promise<TrackView> {
  const appt = await db.appointment.findFirst({
    where: trackableWhere(orgId, appointmentId, customerId),
    select: {
      id: true,
      status: true,
      bookingMode: true,
      dropOffAt: true,
      segments: { select: { stage: true, startsAt: true, occupies: true } },
      // A soft-deleted pet is no longer shown to owners (nor a hold's visit without a saved pet).
      petVisits: { where: { pet: { deletedAt: null } }, orderBy: { position: "asc" }, select: OWNER_VISIT_SELECT },
    },
  });
  if (!appt) throw notFound();
  const startsAt = appointmentStartsAt(appt, appt.segments);
  if (startsAt === null) throw notFound();
  return {
    appointmentId: appt.id,
    status: appt.status,
    bookingMode: appt.bookingMode,
    startsAt: startsAt.toISOString(),
    dropOffAt: iso(appt.dropOffAt),
    pets: appt.petVisits.flatMap((v) =>
      v.pet === null
        ? []
        : [
            {
              visitId: v.id,
              petName: v.pet.name,
              species: v.pet.species,
              services: ownerServices(v),
              status: v.status,
              etaAt: iso(v.etaAt),
              readyAt: iso(v.readyAt),
              steps: ownerSteps(v),
              report: ownerReport(v),
            },
          ],
    ),
    pollAfterSec: 30,
  };
}
