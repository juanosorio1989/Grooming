import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { LocationSettingsSchema, type AccessClaims, type CheckIn, type CheckInResult, type LocationSettings } from "@grooming/contracts";
import { MINUTE, todayIn, utcToWall, type IsoDate } from "@grooming/datetime";
import { quotePet, sizeClassFromWeight } from "@grooming/pricing";
import { buildInitialSteps, checkVaccines, workStagesOf, type VaccineCheck } from "@grooming/tracking";
import type { Prisma, SizeClass } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { PetsService, type PetActor } from "../pets/pets.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { VISIT_RECEIVED_EVENT, visitEnvelope } from "./visit-events.js";
import { segmentLikes, staffVisitView, storeEta } from "./visit-view.js";

type CheckInPet = CheckIn["pets"][number];
type PetResult = CheckInResult["pets"][number];

const notFound = () => new NotFoundException({ code: "NOT_FOUND" });
const conflict = (message: string) => new ConflictException({ code: "CONFLICT", message });
const fieldError = (path: string, message: string) =>
  new BadRequestException({ code: "VALIDATION_FAILED", message: "Validation failed", errors: [{ path, message }] });

/** `detail` of 409 VACCINES_REQUIRED, e.g. "missing: RABIES; unverified: DHPP" (empty groups left out). */
export function vaccinesDetail(v: VaccineCheck): string {
  const parts = (["missing", "expired", "unverified"] as const).flatMap((k) => (v[k].length > 0 ? [`${k}: ${v[k].join(", ")}`] : []));
  return parts.join("; ");
}

/** What the transaction needs about the appointment, read and validated before it starts. */
interface Context {
  orgId: string;
  appointmentId: string;
  tz: string;
  settings: LocationSettings;
  actor: AccessClaims;
  ip: string | null;
}

/**
 * Check-in (OWNER, RECEPTION): weight, kennel, vaccine policy and price
 * adjust for 1-4 pets of today's appointment, all in one transaction.
 */
@Injectable()
export class CheckInService {
  private readonly logger = new Logger(CheckInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly pets: PetsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * Outside the transaction: duplicate visit ids (400), the appointment in this
   * organization (404; holds are not appointments here), the chosen kennels
   * (active KENNEL resources of the appointment's location, else 404).
   * Transaction: lock the appointment, then its visits in id order; the
   * appointment must be BOOKED/IN_SHOP and its local day today, every listed
   * visit its own and BOOKED (409 CONFLICT, nothing written). Per pet:
   * vaccine verifications and policy, weight and requote, price adjust,
   * kennel, initial steps, visit RECEIVED, outbox `visit.received`, audit
   * `visit.check_in`. Then appointment IN_SHOP (`checked_in_at` on the first
   * check-in only), the ETA and its notification baseline. After commit one
   * realtime `visit` event per pet.
   */
  async checkIn(p: AccessClaims, appointmentId: string, body: CheckIn, ip: string | null): Promise<CheckInResult> {
    const orgId = await this.tenancy.getOrgId();
    const visitIds = body.pets.map((x) => x.visitId);
    if (new Set(visitIds).size !== visitIds.length) throw fieldError("pets", "Each visit may be listed once");

    const appt = await this.prisma.appointment.findFirst({
      where: { id: appointmentId, organizationId: orgId, status: { not: "HELD" }, holdExpiresAt: null },
      select: { locationId: true, location: { select: { timezone: true, settings: true } } },
    });
    if (!appt) throw notFound();
    const kennelIds = [...new Set(body.pets.flatMap((x) => (x.kennelResourceId ? [x.kennelResourceId] : [])))];
    if (kennelIds.length > 0) {
      const found = await this.prisma.resource.count({
        where: { id: { in: kennelIds }, organizationId: orgId, locationId: appt.locationId, active: true, resourceType: { kind: "KENNEL" } },
      });
      if (found !== kennelIds.length) throw notFound();
    }
    const ctx: Context = {
      orgId,
      appointmentId,
      tz: appt.location.timezone,
      settings: LocationSettingsSchema.parse(appt.location.settings),
      actor: p,
      ip,
    };

    const result = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      // Lock order: the appointment row, then its visits in id order.
      await tx.$queryRaw`SELECT id FROM appointment WHERE id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM pet_visit WHERE appointment_id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid ORDER BY id FOR UPDATE`;
      const row = await tx.appointment.findFirst({
        where: { id: appointmentId, organizationId: orgId },
        select: {
          status: true,
          bookingMode: true,
          dropOffAt: true,
          checkedInAt: true,
          segments: { select: { stage: true, startsAt: true, occupies: true } },
          petVisits: { select: { id: true, status: true } },
        },
      });
      if (!row) throw notFound();
      if (row.status !== "BOOKED" && row.status !== "IN_SHOP") throw conflict("The appointment is not booked or in the shop");
      const startsAt = appointmentStartsAt(row, row.segments);
      const day = startsAt ? utcToWall(startsAt.getTime(), ctx.tz).date : null;
      if (day === null || day !== todayIn(ctx.tz, now.getTime())) throw conflict("The appointment is not today");
      const statuses = new Map(row.petVisits.map((v) => [v.id, v.status]));
      for (const id of visitIds) {
        const status = statuses.get(id);
        if (status === undefined) throw conflict("A visit is not part of this appointment");
        if (status !== "BOOKED") throw conflict("A visit is already checked in or closed");
      }

      const pets: Omit<PetResult, "visit">[] = [];
      for (const [i, entry] of body.pets.entries()) pets.push(await this.checkInPet(tx, ctx, entry, i, day, now));

      await tx.appointment.update({
        where: { id: appointmentId },
        data: { status: "IN_SHOP", ...(row.checkedInAt === null ? { checkedInAt: now } : {}) },
      });
      for (const id of visitIds) {
        const { eta } = await storeEta(tx, id, now);
        // Baseline for later ETA notices (Task 7 `maybeQueueEtaNotice`): the owner learns this ETA with `visit.received`.
        await tx.petVisit.update({ where: { id }, data: { etaNotifiedEta: eta } });
      }
      const out: PetResult[] = [];
      for (const [i, id] of visitIds.entries()) out.push({ visit: await staffVisitView(tx, id), ...pets[i]! });
      return { appointmentStatus: "IN_SHOP" as const, pets: out };
    });

    for (const id of visitIds) {
      try {
        await this.realtime.publish(await visitEnvelope(this.prisma, id, "visit", { stage: "RECEIVED", status: "DONE" }));
      } catch (err) {
        // The check-in is committed; a lost live update is recovered by the clients' polling.
        this.logger.error(`check-in realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }

  /** One pet's check-in writes inside the transaction; the visit row is already locked and BOOKED. */
  private async checkInPet(
    tx: Prisma.TransactionClient,
    ctx: Context,
    entry: CheckInPet,
    index: number,
    day: IsoDate,
    now: Date,
  ): Promise<Omit<PetResult, "visit">> {
    const { orgId, settings } = ctx;
    const visit = await tx.petVisit.findUniqueOrThrow({
      where: { id: entry.visitId },
      select: {
        id: true,
        petId: true,
        sizeClassAtBooking: true,
        coatTypeAtBooking: true,
        priceCentsQuoted: true,
        priceCentsFinal: true,
        kennelResourceId: true,
        pet: { select: { species: true, weightG: true, sizeClass: true } },
        services: { orderBy: { id: "asc" }, select: { serviceId: true } },
        segments: { where: { occupies: true }, select: { id: true, stage: true, startsAt: true, endsAt: true, durationMin: true } },
      },
    });
    if (visit.petId === null || visit.pet === null) throw conflict("The visit has a pet that is not saved yet");
    const petId = visit.petId;
    const actor: PetActor = { type: "STAFF", claims: ctx.actor };

    // 1. Vaccines: verifications sent now count for the check.
    for (const vid of new Set(entry.verifyVaccineIds)) await this.pets.verifyVaccineInTx(tx, actor, orgId, petId, vid, ctx.ip);
    const records = await tx.petVaccine.findMany({ where: { petId, organizationId: orgId }, select: { type: true, expiresOn: true, verifiedAt: true } });
    const vaccines = checkVaccines(
      settings.requiredVaccines[visit.pet.species] ?? [],
      records.map((r) => ({ type: r.type, expiresOn: r.expiresOn.toISOString().slice(0, 10), verified: r.verifiedAt !== null })),
      day,
    );
    if (settings.vaccinePolicy === "BLOCK_CHECKIN" && !vaccines.ok) {
      throw new ConflictException({ code: "VACCINES_REQUIRED", message: vaccinesDetail(vaccines) });
    }

    const data: Prisma.PetVisitUncheckedUpdateManyInput = { status: "RECEIVED" };
    let sizeClass: SizeClass = visit.sizeClassAtBooking;
    let sizeClassChanged = false;
    let requote: PetResult["requote"] = null;
    let priceCentsFinal = visit.priceCentsFinal;

    // 2. Weight: the pet's stored weight and class, the visit's check-in snapshot, a requote when the class changed.
    if (entry.weightG !== undefined) {
      sizeClass = sizeClassFromWeight(entry.weightG, settings.sizeThresholdsLb);
      await tx.pet.update({ where: { id: petId }, data: { weightG: entry.weightG, weightMeasuredAt: now, sizeClass } });
      data.weightGAtCheckin = entry.weightG;
      data.sizeClassAtCheckin = sizeClass;
      sizeClassChanged = sizeClass !== visit.sizeClassAtBooking;
      if (sizeClassChanged) {
        const serviceIds = visit.services.map((s) => s.serviceId);
        const rows = await tx.servicePrice.findMany({
          where: { organizationId: orgId, serviceId: { in: serviceIds } },
          select: { serviceId: true, sizeClass: true, coatType: true, durationMin: true, priceCents: true },
        });
        const quote = quotePet({ rows, serviceIds, sizeClass, coatType: visit.coatTypeAtBooking });
        if (!quote.ok) throw new BadRequestException({ code: "NO_PRICE_FOR_PET", message: `No price for size ${sizeClass}` });
        requote = { priceCents: quote.totalCents, durationMin: quote.totalMin };
        priceCentsFinal = quote.totalCents;
      }
    }

    // 3. Price adjust on top of the final price (or the quote).
    if (entry.priceAdjust) {
      const next = (priceCentsFinal ?? visit.priceCentsQuoted) + entry.priceAdjust.cents;
      if (next < 0) throw fieldError(`pets.${index}.priceAdjust.cents`, "The final price cannot be below 0");
      await this.audit.record(
        {
          orgId,
          actorType: "STAFF",
          actorId: ctx.actor.sub,
          action: "visit.price_adjust",
          entity: "pet_visit",
          entityId: visit.id,
          before: { priceCentsQuoted: visit.priceCentsQuoted, priceCentsFinal },
          after: { priceCentsFinal: next, cents: entry.priceAdjust.cents, reason: entry.priceAdjust.reason },
          ip: ctx.ip,
        },
        tx,
      );
      priceCentsFinal = next;
      data.priceAdjustReason = entry.priceAdjust.reason;
    }
    if (priceCentsFinal !== visit.priceCentsFinal) data.priceCentsFinal = priceCentsFinal;

    // 4. Kennel: move the pet's kennel segment (same times), or hold one from now to its last work end + grace.
    const work = visit.segments.filter((s) => s.stage !== "KENNEL");
    if (entry.kennelResourceId) {
      const kennel = visit.segments.find((s) => s.stage === "KENNEL");
      if (kennel) {
        await tx.appointmentSegment.update({ where: { id: kennel.id }, data: { resourceId: entry.kennelResourceId } });
      } else {
        const lastWorkEnd = work.reduce((m, s) => Math.max(m, s.endsAt.getTime()), now.getTime());
        // Never shorter than one minute (a pet checked in after its work and grace already ended).
        const end = Math.max(lastWorkEnd + settings.pickupGraceMin * MINUTE, now.getTime() + MINUTE);
        await tx.appointmentSegment.create({
          data: {
            organizationId: orgId,
            appointmentId: ctx.appointmentId,
            petVisitId: visit.id,
            stage: "KENNEL",
            serviceId: null,
            staffUserId: null,
            resourceId: entry.kennelResourceId,
            startsAt: now,
            endsAt: new Date(end),
            blockEndsAt: new Date(end),
            durationMin: Math.round((end - now.getTime()) / MINUTE),
            priceCents: 0,
          },
        });
      }
      data.kennelResourceId = entry.kennelResourceId;
      data.kennelConflictAt = null;
    }

    // 5. Steps and status.
    const steps = buildInitialSteps({ stages: workStagesOf(segmentLikes(work)), at: now.getTime(), actor: ctx.actor.sub });
    await tx.visitStep.createMany({
      data: steps.map((s) => ({
        organizationId: orgId,
        petVisitId: visit.id,
        stage: s.stage,
        sort: s.sort,
        status: s.status,
        startedAt: s.startedAt === null ? null : new Date(s.startedAt),
        finishedAt: s.finishedAt === null ? null : new Date(s.finishedAt),
        performedByStaffId: s.performedBy,
        recordedByStaffId: s.recordedBy,
      })),
    });
    const { count } = await tx.petVisit.updateMany({ where: { id: visit.id, status: "BOOKED" }, data });
    if (count === 0) throw conflict("A visit is already checked in or closed");

    await tx.outboxEvent.create({ data: { organizationId: orgId, type: VISIT_RECEIVED_EVENT, payload: { visitId: visit.id } } });
    const vaccinesView = { ok: vaccines.ok, missing: vaccines.missing, expired: vaccines.expired, unverified: vaccines.unverified };
    await this.audit.record(
      {
        orgId,
        actorType: "STAFF",
        actorId: ctx.actor.sub,
        action: "visit.check_in",
        entity: "pet_visit",
        entityId: visit.id,
        before: { status: "BOOKED", priceCentsFinal: visit.priceCentsFinal, petWeightG: visit.pet.weightG, petSizeClass: visit.pet.sizeClass },
        after: {
          appointmentId: ctx.appointmentId,
          petId,
          status: "RECEIVED",
          weightG: entry.weightG ?? null,
          sizeClass,
          sizeClassChanged,
          priceCentsQuoted: visit.priceCentsQuoted,
          priceCentsFinal,
          requote,
          kennelResourceId: entry.kennelResourceId ?? visit.kennelResourceId,
          verifiedVaccineIds: [...new Set(entry.verifyVaccineIds)],
          vaccines: vaccinesView,
        },
        ip: ctx.ip,
      },
      tx,
    );
    return { sizeClassChanged, requote, vaccines: vaccinesView };
  }
}
