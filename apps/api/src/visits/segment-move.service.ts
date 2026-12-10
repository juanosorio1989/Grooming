import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { AvailabilityError, validatePlan, type PlanVerdict, type WorkStage } from "@grooming/availability";
import type { AccessClaims, SegmentMove, StaffAppointmentView } from "@grooming/contracts";
import { addDays, localDayBoundsUtc, MINUTE, todayIn, utcToWall } from "@grooming/datetime";
import { AuditService } from "../audit/audit.service.js";
import { AvailabilityContextLoader } from "../availability/context-loader.js";
import { APPOINTMENT_VIEW_INCLUDE, appointmentStartsAt, toStaffAppointmentView } from "../booking/appointment-view.js";
import { APPOINTMENT_CHANGED_EVENT } from "../booking/appointments.service.js";
import { PetRequestResolver } from "../booking/pet-requests.js";
import { engineError, slotFromSegments, verdictError, type SegmentRow } from "../booking/slot-codec.js";
import { LocationService } from "../location/location.service.js";
import { ConsentService } from "../notifications/consent.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { maybeQueueEtaNotice } from "./report-publish.js";
import { retimeSlot } from "./segment-retime.js";
import { visitEnvelope } from "./visit-events.js";
import { storeEta } from "./visit-view.js";

/** A start further than this from now is rejected before any calendar math (same guard as staff bookings). */
const MAX_SLOT_DISTANCE_MS = 400 * 24 * 60 * MINUTE;

const notFound = () => new NotFoundException({ code: "NOT_FOUND" });
const conflict = (message: string) => new ConflictException({ code: "CONFLICT", message });

/** The stored values of one segment the move may change. */
interface SegmentTimes {
  startsAt: Date;
  endsAt: Date;
  blockEndsAt: Date;
  durationMin: number;
  staffUserId: string | null;
  resourceId: string | null;
}

const timesJson = (s: SegmentTimes) => ({
  startsAt: s.startsAt.toISOString(),
  endsAt: s.endsAt.toISOString(),
  blockEndsAt: s.blockEndsAt.toISOString(),
  staffUserId: s.staffUserId,
  resourceId: s.resourceId,
});

const sameTimes = (a: SegmentTimes, b: SegmentTimes) =>
  a.startsAt.getTime() === b.startsAt.getTime() &&
  a.endsAt.getTime() === b.endsAt.getTime() &&
  a.blockEndsAt.getTime() === b.blockEndsAt.getTime() &&
  a.durationMin === b.durationMin &&
  a.staffUserId === b.staffUserId &&
  a.resourceId === b.resourceId;

/**
 * `PATCH /staff/segments/:id` (OWNER, RECEPTION): moves one work segment of a BOOKED or IN_SHOP
 * appointment whose step is PENDING (or not created yet) and re-checks the whole plan with
 * `validatePlan` in STAFF mode. It re-times the stored plan (durations kept, request rebuilt with
 * the booking size); it does not re-plan after a size change at check-in.
 */
@Injectable()
export class SegmentMoveService {
  private readonly logger = new Logger(SegmentMoveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly locations: LocationService,
    private readonly loader: AvailabilityContextLoader,
    private readonly resolver: PetRequestResolver,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly consent: ConsentService,
  ) {}

  /**
   * Outside the transaction: start within 400 days (400), segment of this organization's default
   * location (404), `resourceId` an active resource of that location (404). In the transaction:
   * appointment row, then its visits in id order (`FOR UPDATE`) → appointment BOOKED/IN_SHOP, work
   * segment of a live visit with its step PENDING or absent (else 409 CONFLICT) → new start not
   * before now rounded down to the slot grid (409 SLOT_TAKEN) → slot rebuilt (`slotFromSegments`),
   * segment moved (`retimeSlot`) → `validatePlan` (STAFF, `override`, `now = min(now, slot.start)`
   * so an appointment that already started is not TOO_SOON; rejection → `verdictError`) → changed
   * rows written (a wait-mode check-in kennel follows the new last work end + pickup grace) →
   * `estimated_ready_at`, `manage_version + 1` → visit ETA (+ debounced notice) when checked in →
   * audit `segment.move` → outbox `appointment.changed` only when the appointment start
   * (`appointmentStartsAt`) or `estimated_ready_at` changed (ruling R22: a staff-only move sends the
   * owner nothing). After commit: a realtime `segment` event.
   */
  async move(p: AccessClaims, segmentId: string, body: SegmentMove, ip: string | null): Promise<StaffAppointmentView> {
    const orgId = await this.tenancy.getOrgId();
    const location = await this.locations.getDefault();
    const tz = location.timezone;
    const newStart = Date.parse(body.startsAt);
    if (Math.abs(newStart - Date.now()) > MAX_SLOT_DISTANCE_MS) {
      throw new BadRequestException({ code: "VALIDATION_FAILED", message: "Validation failed", errors: [{ path: "startsAt", message: "Out of range" }] });
    }
    const found = await this.prisma.appointmentSegment.findFirst({
      where: { id: segmentId, organizationId: orgId, appointment: { organizationId: orgId, locationId: location.id, holdExpiresAt: null } },
      select: { appointmentId: true },
    });
    if (!found) throw notFound();
    if (body.resourceId) {
      const resource = await this.prisma.resource.findFirst({
        where: { id: body.resourceId, organizationId: orgId, locationId: location.id, active: true },
        select: { id: true },
      });
      if (!resource) throw notFound();
    }
    const appointmentId = found.appointmentId;

    const out = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM appointment WHERE id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM pet_visit WHERE appointment_id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid ORDER BY id FOR UPDATE`;
      const appt = await tx.appointment.findFirst({
        where: { id: appointmentId, organizationId: orgId },
        select: {
          status: true,
          bookingMode: true,
          dropOffAt: true,
          estimatedReadyAt: true,
          petVisits: {
            where: { status: { not: "CANCELLED" } },
            orderBy: { position: "asc" },
            select: { id: true, petId: true, status: true, steps: { select: { stage: true, status: true } } },
          },
        },
      });
      if (!appt) throw notFound();
      if (appt.status !== "BOOKED" && appt.status !== "IN_SHOP") throw conflict("The appointment is not booked or in the shop");
      const segment = await tx.appointmentSegment.findFirst({ where: { id: segmentId, organizationId: orgId } });
      if (!segment) throw notFound();
      if (segment.stage === "KENNEL") throw conflict("Only work segments can be moved");
      const stage: WorkStage = segment.stage;
      const visit = appt.petVisits.find((v) => v.id === segment.petVisitId);
      if (!visit || visit.petId === null) throw conflict("The segment's pet is no longer in the appointment");
      const step = visit.steps.find((s) => s.stage === stage);
      if (step && step.status !== "PENDING") throw conflict(`The ${stage} step has already ${step.status === "SKIPPED" ? "been skipped" : "started"}`);

      const now = Date.now();
      const grid = location.settings.slotIntervalMin * MINUTE;
      const dayStart = localDayBoundsUtc(todayIn(tz, now), tz).start;
      const earliest = dayStart + Math.floor((now - dayStart) / grid) * grid;
      if (newStart < earliest) throw verdictError("TOO_SOON");

      const { pets, labels } = await this.resolver.fromAppointment(appointmentId, { size: "booking" });
      // Staff choose the employee explicitly: the pet's preferred groomer does not limit a move.
      const requests = pets.map((r) => ({ ...r, preferredGroomerId: "ANY" as const }));
      const petOfVisit = new Map(appt.petVisits.flatMap((v) => (v.petId ? [[v.id, v.petId] as const] : [])));
      const rows = await tx.appointmentSegment.findMany({
        where: { appointmentId, organizationId: orgId, petVisitId: { in: [...petOfVisit.keys()] } },
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      });

      const firstWork = rows.filter((r) => r.stage !== "KENNEL").reduce((m, r) => Math.min(m, r.startsAt.getTime()), Infinity);
      const anchor = appt.bookingMode === "DROP_OFF" && appt.dropOffAt ? appt.dropOffAt.getTime() : firstWork;
      const day = utcToWall(Math.min(anchor, newStart), tz).date;
      // The day of the plan plus one extra local day (kennel blocks can run past midnight); the appointment's own rows are not busy.
      const { context } = await this.loader.load(
        { from: new Date(localDayBoundsUtc(day, tz).start), to: new Date(localDayBoundsUtc(addDays(day, 1), tz).end) },
        { excludeAppointmentId: appointmentId },
      );
      const services = new Map(context.services.map((s) => [s.id, s]));
      const requestOf = new Map(requests.map((r) => [r.petId, r]));
      const segRows: SegmentRow[] = rows.map((r) => {
        const petId = petOfVisit.get(r.petVisitId)!;
        const serviceIds = r.stage === "KENNEL" ? [] : (requestOf.get(petId)?.serviceIds ?? []).filter((id) => services.get(id)?.stage === r.stage);
        return { ...r, petId, serviceIds };
      });
      const slot = slotFromSegments(appt, segRows, labels);
      const moved = retimeSlot(
        slot,
        {
          petId: visit.petId,
          stage,
          start: newStart,
          employeeId: body.staffUserId ?? segment.staffUserId,
          resourceId: body.resourceId === undefined ? segment.resourceId : body.resourceId,
        },
        {
          bufferAfterMin: (ids) => Math.max(0, ...ids.map((id) => services.get(id)?.bufferAfterMin ?? 0)),
          pickupGraceMin: location.settings.pickupGraceMin,
        },
      );
      let verdict: PlanVerdict;
      try {
        verdict = validatePlan(
          { ...context, now: Math.min(context.now, moved.start), mode: "STAFF", override: body.override, bookingMode: appt.bookingMode, pets: requests },
          moved,
        );
      } catch (err) {
        throw err instanceof AvailabilityError ? engineError(err) : err;
      }
      if (!verdict.ok) throw verdictError(verdict.reason);

      // New values per stored row: planned segments by (pet, stage); a wait-mode kennel (check-in) follows the pet's last work end.
      const next = new Map<string, SegmentTimes>();
      for (const r of rows) {
        const petId = petOfVisit.get(r.petVisitId)!;
        const planned = moved.pets.find((x) => x.petId === petId)?.segments.find((s) => s.stage === r.stage);
        if (planned) {
          next.set(r.id, {
            startsAt: new Date(planned.start),
            endsAt: new Date(planned.end),
            blockEndsAt: new Date(planned.blockEnd),
            durationMin: planned.durationMin,
            staffUserId: planned.employeeId,
            resourceId: planned.resourceId,
          });
        } else if (r.stage === "KENNEL" && r.petVisitId === visit.id) {
          const work = moved.pets.find((x) => x.petId === petId)!.segments.filter((s) => s.stage !== "KENNEL");
          const end = Math.max(...work.map((s) => s.end)) + location.settings.pickupGraceMin * MINUTE;
          if (end > r.startsAt.getTime()) {
            next.set(r.id, {
              startsAt: r.startsAt,
              endsAt: new Date(end),
              blockEndsAt: new Date(end),
              durationMin: Math.round((end - r.startsAt.getTime()) / MINUTE),
              staffUserId: r.staffUserId,
              resourceId: r.resourceId,
            });
          }
        }
      }
      const changed = rows.flatMap((r) => {
        const n = next.get(r.id);
        return n && !sameTimes(r, n) ? [{ row: r, next: n }] : [];
      });

      // Changed rows stop occupying first, so their old and new times never collide with each other; each
      // then gets its new values and its own `occupies` back. A collision with any other booking is
      // 23P01 → 409 SLOT_TAKEN and the whole move rolls back.
      await tx.appointmentSegment.updateMany({ where: { id: { in: changed.map((c) => c.row.id) }, organizationId: orgId }, data: { occupies: false } });
      for (const c of changed) {
        await tx.appointmentSegment.update({ where: { id: c.row.id }, data: { ...c.next, occupies: c.row.occupies } });
      }
      const readyAt = new Date(moved.readyAt);
      await tx.appointment.update({ where: { id: appointmentId }, data: { estimatedReadyAt: readyAt, manageVersion: { increment: 1 } } });

      if (visit.status === "RECEIVED" || visit.status === "IN_PROGRESS") {
        const at = new Date(now);
        const { eta, prev } = await storeEta(tx, visit.id, at);
        await maybeQueueEtaNotice(tx, orgId, visit.id, eta, prev, at, location.settings.etaNotifyThresholdMin);
      }

      const after = next.get(segment.id)!;
      await this.audit.record(
        {
          orgId,
          actorType: "STAFF",
          actorId: p.sub,
          action: "segment.move",
          entity: "appointment_segment",
          entityId: segment.id,
          before: {
            startsAt: segment.startsAt.toISOString(),
            staffUserId: segment.staffUserId,
            resourceId: segment.resourceId,
            estimatedReadyAt: appt.estimatedReadyAt ? appt.estimatedReadyAt.toISOString() : null,
          },
          after: {
            appointmentId,
            visitId: visit.id,
            stage,
            startsAt: after.startsAt.toISOString(),
            staffUserId: after.staffUserId,
            resourceId: after.resourceId,
            estimatedReadyAt: readyAt.toISOString(),
            override: body.override,
            segments: changed.map((c) => ({ id: c.row.id, stage: c.row.stage, before: timesJson(c.row), after: timesJson(c.next) })),
          },
          ip,
        },
        tx,
      );
      // Ruling R22: the owner hears of a move only when a time they see changed (start or ready time).
      const startBefore = appointmentStartsAt(appt, rows);
      const startAfter = appointmentStartsAt(
        appt,
        rows.map((r) => ({ stage: r.stage, startsAt: next.get(r.id)?.startsAt ?? r.startsAt, occupies: r.occupies })),
      );
      const ownerVisible =
        startBefore?.getTime() !== startAfter?.getTime() || appt.estimatedReadyAt?.getTime() !== readyAt.getTime();
      if (ownerVisible) {
        await tx.outboxEvent.create({ data: { organizationId: orgId, type: APPOINTMENT_CHANGED_EVENT, payload: { appointmentId } } });
      }
      const full = await tx.appointment.findUniqueOrThrow({ where: { id: appointmentId }, include: APPOINTMENT_VIEW_INCLUDE });
      const sms = full.customerId === null ? false : await this.consent.smsConsent(tx, orgId, full.customerId);
      const view = toStaffAppointmentView(full, sms);
      return { view, visitId: visit.id, previousStaff: segment.staffUserId };
    });

    try {
      const env = await visitEnvelope(this.prisma, out.visitId, "segment");
      // A segment taken away from someone still reaches their board.
      if (out.previousStaff && !env.staffIds.includes(out.previousStaff)) env.staffIds.push(out.previousStaff);
      await this.realtime.publish(env);
    } catch (err) {
      this.logger.error(`segment move realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return out.view;
  }
}
