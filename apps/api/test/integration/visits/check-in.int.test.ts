import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstValueFrom, take, toArray, timeout } from "rxjs";
import { CheckInResultSchema, StaffAppointmentViewSchema, type LocationSettings, type StaffRole } from "@grooming/contracts";
import type { BookingMode, SizeClass, CoatType } from "@prisma/client";
import { apptChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { VisitAccess } from "../../../src/visits/visit-access.js";
import { createIntegrationApp, resetState } from "../app.js";
import { FROM, local, seedBookableTuesday } from "../bookable-day.js";
import { createStaff, FIXTURE_SETTINGS, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

type Body = Record<string, unknown>;

interface SeedPet {
  petId: string;
  sizeClass?: SizeClass;
  coat?: CoatType;
  /** Drop-off kennel for this pet (a KENNEL segment from the start to the end of its work + 60 min). */
  kennel?: string;
}

interface Seeded {
  appointmentId: string;
  visitIds: string[];
  /** Start of the first work segment (ms). */
  start: number;
}

describe("POST /v1/staff/appointments/:id/check-in", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  let lunaId: string;
  let maxRabiesId: string;
  let receptionId: string;
  let reception: string;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    const groom = await ctx.prisma.service.create({
      data: {
        organizationId: f.orgId,
        name: { en: "Groom", es: "Corte" },
        species: "DOG",
        stage: "GROOM",
        isMain: true,
        requiredSkill: "GROOMER",
        bufferAfterMin: 0,
      },
    });
    groomId = groom.id;
    const price = (serviceId: string, sizeClass: SizeClass, durationMin: number, priceCents: number) => ({
      organizationId: f.orgId,
      serviceId,
      sizeClass,
      coatType: null,
      durationMin,
      priceCents,
    });
    await ctx.prisma.servicePrice.createMany({
      data: [price(f.serviceId, "M", 60, 4500), price(f.serviceId, "L", 75, 6000), price(groomId, "M", 90, 5000), price(groomId, "L", 120, 7000)],
    });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: f.staffA, displayName: "Bea", skills: ["BATHER"] } });
    const luna = await ctx.prisma.pet.create({
      data: { organizationId: f.orgId, customerId: f.customerId, name: "Luna", species: "DOG", breed: "Beagle", weightG: 8_000, sizeClass: "S", coatType: "SMOOTH" },
    });
    lunaId = luna.id;
    const rabies = await ctx.prisma.petVaccine.create({
      data: { organizationId: f.orgId, petId: f.petId, type: "RABIES", expiresOn: new Date("2030-01-01"), verifiedAt: new Date(), verifiedByStaffId: f.staffA },
    });
    maxRabiesId = rabies.id;
    receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  const checkIn = (id: string, body: Body, token = reception) =>
    request(ctx.app.getHttpServer()).post(`/v1/staff/appointments/${id}/check-in`).set("Authorization", `Bearer ${token}`).send(body);
  const setSettings = (patch: Partial<LocationSettings>) =>
    ctx.prisma.location.update({ where: { id: f.locationId }, data: { settings: { ...FIXTURE_SETTINGS, ...patch } } });
  const visitRow = (id: string) => ctx.prisma.petVisit.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { sort: "asc" } } } });

  /**
   * An appointment today (real clock): pet i has BATH (staffA, tub 1) at start + i*150 min for 60 min,
   * then GROOM (staffB) for 90 min; a drop-off pet with `kennel` also has a KENNEL segment
   * [start, its last work end + 60 min). Services and quotes use the M prices (9500).
   */
  async function seedAppt(
    pets: SeedPet[],
    opts: { mode?: BookingMode; dayOffset?: number; status?: "BOOKED" | "CANCELLED"; staff?: [string, string] } = {},
  ): Promise<Seeded> {
    const mode = opts.mode ?? "WAIT";
    const [bather, groomer] = opts.staff ?? [f.staffA, f.staffB];
    const start = Date.now() + (opts.dayOffset ?? 0) * 24 * HOUR;
    const appt = await ctx.prisma.appointment.create({
      data: {
        organizationId: f.orgId,
        locationId: f.locationId,
        customerId: f.customerId,
        status: opts.status ?? "BOOKED",
        source: "RECEPTION",
        bookingMode: mode,
        dropOffAt: mode === "DROP_OFF" ? new Date(start) : null,
      },
    });
    const visitIds: string[] = [];
    for (const [i, p] of pets.entries()) {
      const base = start + i * 150 * MIN;
      const workEnd = base + 150 * MIN;
      const visit = await ctx.prisma.petVisit.create({
        data: {
          organizationId: f.orgId,
          appointmentId: appt.id,
          petId: p.petId,
          position: i,
          status: opts.status ?? "BOOKED",
          sizeClassAtBooking: p.sizeClass ?? "M",
          coatTypeAtBooking: p.coat ?? "CURLY",
          kennelResourceId: p.kennel ?? null,
          priceCentsQuoted: 9500,
        },
      });
      visitIds.push(visit.id);
      await ctx.prisma.petVisitService.createMany({
        data: [
          { organizationId: f.orgId, petVisitId: visit.id, serviceId: f.serviceId, priceCents: 4500, durationMin: 60 },
          { organizationId: f.orgId, petVisitId: visit.id, serviceId: groomId, priceCents: 5000, durationMin: 90 },
        ],
      });
      const seg = (stage: "BATH" | "GROOM" | "KENNEL", from: number, to: number, extra: { staffUserId?: string; resourceId?: string; serviceId?: string; priceCents: number }) => ({
        organizationId: f.orgId,
        appointmentId: appt.id,
        petVisitId: visit.id,
        stage,
        startsAt: new Date(from),
        endsAt: new Date(to),
        blockEndsAt: new Date(to),
        durationMin: Math.round((to - from) / MIN),
        occupies: opts.status !== "CANCELLED",
        ...extra,
      });
      await ctx.prisma.appointmentSegment.createMany({
        data: [
          seg("BATH", base, base + 60 * MIN, { staffUserId: bather, serviceId: f.serviceId, priceCents: 4500 }),
          seg("GROOM", base + 60 * MIN, workEnd, { staffUserId: groomer, serviceId: groomId, priceCents: 5000 }),
          ...(p.kennel ? [seg("KENNEL", start, workEnd + 60 * MIN, { resourceId: p.kennel, priceCents: 0 })] : []),
        ],
      });
    }
    return { appointmentId: appt.id, visitIds, start };
  }

  let staffSeq = 0;
  /** Two new employees (bather, groomer), so a second appointment today does not overlap the first. */
  async function freshStaff(): Promise<[string, string]> {
    staffSeq += 1;
    const a = await createStaff(ctx.prisma, f, { email: `bather${staffSeq}@test.dev`, role: "EMPLOYEE" });
    const b = await createStaff(ctx.prisma, f, { email: `groomer${staffSeq}@test.dev`, role: "EMPLOYEE" });
    return [a.id, b.id];
  }

  /** Another appointment holding only a KENNEL segment on `kennel` over [from, to). */
  async function holdKennel(kennel: string, from: number, to: number): Promise<void> {
    const appt = await ctx.prisma.appointment.create({
      data: { organizationId: f.orgId, locationId: f.locationId, customerId: f.customerId, status: "BOOKED", source: "RECEPTION", bookingMode: "DROP_OFF", dropOffAt: new Date(from) },
    });
    const visit = await ctx.prisma.petVisit.create({
      data: { organizationId: f.orgId, appointmentId: appt.id, petId: lunaId, position: 0, status: "BOOKED", sizeClassAtBooking: "S", coatTypeAtBooking: "SMOOTH", kennelResourceId: kennel, priceCentsQuoted: 0 },
    });
    await ctx.prisma.appointmentSegment.create({
      data: {
        organizationId: f.orgId,
        appointmentId: appt.id,
        petVisitId: visit.id,
        stage: "KENNEL",
        resourceId: kennel,
        startsAt: new Date(from),
        endsAt: new Date(to),
        blockEndsAt: new Date(to),
        durationMin: Math.round((to - from) / MIN),
        priceCents: 0,
      },
    });
  }

  it("checks in one pet of two: visit RECEIVED with steps, appointment IN_SHOP, ETA + baseline, one outbox row, audit; the second pet later keeps checked_in_at", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
    const [maxVisit, lunaVisit] = visitIds as [string, string];

    const res = await checkIn(appointmentId, { pets: [{ visitId: maxVisit }] });
    expect(res.status).toBe(200);
    expect(CheckInResultSchema.strict().parse(res.body)).toEqual(res.body);
    expect(res.body.appointmentStatus).toBe("IN_SHOP");
    const pet = res.body.pets[0];
    expect(pet).toMatchObject({ sizeClassChanged: false, requote: null, vaccines: { ok: true, missing: [], expired: [], unverified: [] } });
    expect(pet.visit).toMatchObject({ id: maxVisit, appointmentId, petId: f.petId, petName: "Max", status: "RECEIVED", sizeClass: "M", kennelConflict: false, priceCentsQuoted: 9500, priceCentsFinal: null });
    expect(pet.visit.steps.map((s: Body) => [s.stage, s.sort, s.status])).toEqual([
      ["RECEIVED", 0, "DONE"],
      ["BATH", 1, "PENDING"],
      ["GROOM", 2, "PENDING"],
      ["READY", 3, "PENDING"],
    ]);
    expect(pet.visit.steps[0].performedBy).toEqual({ id: receptionId, displayName: "Staff" });
    expect(pet.visit.etaAt).not.toBeNull();

    const v = await visitRow(maxVisit);
    expect(v.status).toBe("RECEIVED");
    expect(v.steps).toHaveLength(4);
    expect(v.steps[0]).toMatchObject({ stage: "RECEIVED", status: "DONE", performedByStaffId: receptionId, recordedByStaffId: receptionId });
    expect(v.etaAt).not.toBeNull();
    expect(v.etaNotifiedEta?.getTime()).toBe(v.etaAt?.getTime());
    expect(v.etaAt?.toISOString()).toBe(pet.visit.etaAt);
    const appt = await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } });
    expect(appt.status).toBe("IN_SHOP");
    expect(appt.checkedInAt).not.toBeNull();
    const outbox = await ctx.prisma.outboxEvent.findMany({ where: { type: "visit.received" } });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.payload).toEqual({ visitId: maxVisit });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.check_in" } });
    expect(audit).toMatchObject({ actorType: "STAFF", actorId: receptionId, entity: "pet_visit", entityId: maxVisit });
    expect(audit.after).toMatchObject({ appointmentId, status: "RECEIVED", weightG: null, sizeClass: "M", kennelResourceId: null, vaccines: { ok: true } });
    expect(JSON.stringify(audit.after)).not.toContain("Ana");
    expect((await visitRow(lunaVisit)).status).toBe("BOOKED");

    const firstCheckIn = appt.checkedInAt!;
    await new Promise((r) => setTimeout(r, 20));
    const second = await checkIn(appointmentId, { pets: [{ visitId: lunaVisit }] });
    expect(second.status).toBe(200);
    expect(second.body.appointmentStatus).toBe("IN_SHOP");
    const after = await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } });
    expect(after.checkedInAt?.getTime()).toBe(firstCheckIn.getTime());
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "visit.received" } })).toBe(2);
  });

  it("the same visit twice → second 409 CONFLICT, nothing duplicated; a batch with one already-received visit writes nothing", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
    const [maxVisit, lunaVisit] = visitIds as [string, string];
    expect((await checkIn(appointmentId, { pets: [{ visitId: maxVisit }] })).status).toBe(200);
    const again = await checkIn(appointmentId, { pets: [{ visitId: maxVisit }] });
    expect(again.status).toBe(409);
    expect(again.headers["content-type"]).toContain("application/problem+json");
    expect(again.body.code).toBe("CONFLICT");

    const batch = await checkIn(appointmentId, { pets: [{ visitId: lunaVisit }, { visitId: maxVisit }] });
    expect(batch.status).toBe(409);
    expect(batch.body.code).toBe("CONFLICT");
    expect((await visitRow(lunaVisit)).status).toBe("BOOKED");
    expect(await ctx.prisma.visitStep.count()).toBe(4);
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "visit.received" } })).toBe(1);
    expect(await ctx.prisma.auditLog.count({ where: { action: "visit.check_in" } })).toBe(1);
  });

  it("a visit of another appointment → 409 CONFLICT; the same visit listed twice → 400; unknown appointment → 404", async () => {
    const a = await seedAppt([{ petId: f.petId }]);
    const b = await seedAppt([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { staff: await freshStaff() });
    const foreign = await checkIn(a.appointmentId, { pets: [{ visitId: b.visitIds[0] }] });
    expect(foreign.status).toBe(409);
    expect(foreign.body.code).toBe("CONFLICT");
    const dup = await checkIn(a.appointmentId, { pets: [{ visitId: a.visitIds[0] }, { visitId: a.visitIds[0] }] });
    expect(dup.status).toBe(400);
    expect(dup.body.code).toBe("VALIDATION_FAILED");
    const unknown = await checkIn("0194b2a0-0000-7000-8000-00000000ffff", { pets: [{ visitId: a.visitIds[0] }] });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("NOT_FOUND");
    expect(await ctx.prisma.visitStep.count()).toBe(0);
  });

  it("weight crossing M → L: sizeClassChanged, requote = L matrix sum, final price set, pet and visit store weight and class", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }]);
    const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], weightG: 25_000 }] });
    expect(res.status).toBe(200);
    expect(res.body.pets[0]).toMatchObject({ sizeClassChanged: true, requote: { priceCents: 6000 + 7000, durationMin: 75 + 120 } });
    expect(res.body.pets[0].visit).toMatchObject({ sizeClass: "L", priceCentsQuoted: 9500, priceCentsFinal: 13_000 });
    const pet = await ctx.prisma.pet.findUniqueOrThrow({ where: { id: f.petId } });
    expect(pet).toMatchObject({ weightG: 25_000, sizeClass: "L" });
    expect(pet.weightMeasuredAt).not.toBeNull();
    const v = await visitRow(visitIds[0]!);
    expect(v).toMatchObject({ sizeClassAtCheckin: "L", weightGAtCheckin: 25_000, priceCentsFinal: 13_000, sizeClassAtBooking: "M" });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.check_in" } });
    expect(audit.after).toMatchObject({ weightG: 25_000, sizeClass: "L" });
  });

  it("weight in the same class → no requote, no final price; a class without price rows → 400 NO_PRICE_FOR_PET, nothing written", async () => {
    const same = await seedAppt([{ petId: f.petId }]);
    const ok = await checkIn(same.appointmentId, { pets: [{ visitId: same.visitIds[0], weightG: 20_000 }] });
    expect(ok.status).toBe(200);
    expect(ok.body.pets[0]).toMatchObject({ sizeClassChanged: false, requote: null, visit: { sizeClass: "M", priceCentsFinal: null } });
    expect((await visitRow(same.visitIds[0]!)).sizeClassAtCheckin).toBe("M");

    // 45 kg is XL: the matrix has no XL rows.
    const fresh = await seedAppt([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { staff: await freshStaff() });
    const res = await checkIn(fresh.appointmentId, { pets: [{ visitId: fresh.visitIds[0], weightG: 45_000 }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NO_PRICE_FOR_PET");
    expect((await ctx.prisma.pet.findUniqueOrThrow({ where: { id: lunaId } })).weightG).toBe(8_000);
    expect((await visitRow(fresh.visitIds[0]!)).status).toBe("BOOKED");
  });

  it("BLOCK_CHECKIN with RABIES unverified → 409 VACCINES_REQUIRED, nothing written; with verifyVaccineIds → 200 and the vaccine is verified + audited", async () => {
    await setSettings({ vaccinePolicy: "BLOCK_CHECKIN" });
    await ctx.prisma.petVaccine.update({ where: { id: maxRabiesId }, data: { verifiedAt: null, verifiedByStaffId: null } });
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }]);

    const blocked = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], weightG: 25_000 }] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("VACCINES_REQUIRED");
    expect(blocked.body.detail).toContain("unverified: RABIES");
    expect((await visitRow(visitIds[0]!)).status).toBe("BOOKED");
    expect((await ctx.prisma.pet.findUniqueOrThrow({ where: { id: f.petId } })).weightG).toBe(19_000);
    expect(await ctx.prisma.visitStep.count()).toBe(0);
    expect(await ctx.prisma.outboxEvent.count()).toBe(0);

    const ok = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], verifyVaccineIds: [maxRabiesId] }] });
    expect(ok.status).toBe(200);
    expect(ok.body.pets[0].vaccines).toEqual({ ok: true, missing: [], expired: [], unverified: [] });
    const vaccine = await ctx.prisma.petVaccine.findUniqueOrThrow({ where: { id: maxRabiesId } });
    expect(vaccine.verifiedAt).not.toBeNull();
    expect(vaccine.verifiedByStaffId).toBe(receptionId);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "pet_vaccine.verify" } });
    expect(audit).toMatchObject({ actorId: receptionId, entity: "pet_vaccine", entityId: maxRabiesId });
  });

  it("verifyVaccineIds with another pet's vaccine → 404, nothing written", async () => {
    const lunaVaccine = await ctx.prisma.petVaccine.create({ data: { organizationId: f.orgId, petId: lunaId, type: "RABIES", expiresOn: new Date("2030-01-01") } });
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }]);
    const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], verifyVaccineIds: [lunaVaccine.id] }] });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    expect((await ctx.prisma.petVaccine.findUniqueOrThrow({ where: { id: lunaVaccine.id } })).verifiedAt).toBeNull();
    expect((await visitRow(visitIds[0]!)).status).toBe("BOOKED");
  });

  it("WARN with RABIES missing → 200 with vaccines.missing", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
    const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0] }] });
    expect(res.status).toBe(200);
    expect(res.body.pets[0].vaccines).toEqual({ ok: false, missing: ["RABIES"], expired: [], unverified: [] });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.check_in" } });
    expect(audit.after).toMatchObject({ vaccines: { ok: false, missing: ["RABIES"] } });
  });

  it("kennel: drop-off pet moved to K2; K2 held by another overlapping appointment → 409 SLOT_TAKEN, nothing written", async () => {
    const taken = await seedAppt([{ petId: f.petId, kennel: f.kennel1 }], { mode: "DROP_OFF" });
    await holdKennel(f.kennel2, taken.start + 30 * MIN, taken.start + 90 * MIN);
    const conflict = await checkIn(taken.appointmentId, { pets: [{ visitId: taken.visitIds[0], kennelResourceId: f.kennel2 }] });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("SLOT_TAKEN");
    const kennelSeg = () => ctx.prisma.appointmentSegment.findFirstOrThrow({ where: { petVisitId: taken.visitIds[0], stage: "KENNEL" } });
    expect((await kennelSeg()).resourceId).toBe(f.kennel1);
    expect((await visitRow(taken.visitIds[0]!)).status).toBe("BOOKED");
    expect(await ctx.prisma.visitStep.count()).toBe(0);

    // Free K2, mark a stale conflict, and choose K2 again → the kennel segment moves (same times).
    await ctx.prisma.appointmentSegment.updateMany({ where: { resourceId: f.kennel2 }, data: { occupies: false } });
    await ctx.prisma.petVisit.update({ where: { id: taken.visitIds[0] }, data: { kennelConflictAt: new Date() } });
    const before = await kennelSeg();
    const ok = await checkIn(taken.appointmentId, { pets: [{ visitId: taken.visitIds[0], kennelResourceId: f.kennel2 }] });
    expect(ok.status).toBe(200);
    expect(ok.body.pets[0].visit).toMatchObject({ kennelResourceId: f.kennel2, kennelConflict: false });
    const after = await kennelSeg();
    expect(after).toMatchObject({ id: before.id, resourceId: f.kennel2, startsAt: before.startsAt, endsAt: before.endsAt });
    const v = await visitRow(taken.visitIds[0]!);
    expect(v).toMatchObject({ kennelResourceId: f.kennel2, kennelConflictAt: null });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.check_in" } });
    expect(audit.after).toMatchObject({ kennelResourceId: f.kennel2 });
  });

  it("kennel: a wait-mode pet with K1 gets a KENNEL segment from now to its last work end + pickupGraceMin", async () => {
    const { appointmentId, visitIds, start } = await seedAppt([{ petId: f.petId }]);
    const before = Date.now();
    const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], kennelResourceId: f.kennel1 }] });
    expect(res.status).toBe(200);
    const seg = await ctx.prisma.appointmentSegment.findFirstOrThrow({ where: { petVisitId: visitIds[0], stage: "KENNEL" } });
    const end = start + 150 * MIN + FIXTURE_SETTINGS.pickupGraceMin * MIN;
    expect(seg).toMatchObject({ resourceId: f.kennel1, staffUserId: null, serviceId: null, priceCents: 0, occupies: true });
    expect(seg.endsAt.getTime()).toBe(end);
    expect(seg.blockEndsAt.getTime()).toBe(end);
    expect(seg.startsAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(seg.startsAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(seg.durationMin).toBe(Math.round((end - seg.startsAt.getTime()) / MIN));
    expect((await visitRow(visitIds[0]!)).kennelResourceId).toBe(f.kennel1);
  });

  it("kennel: a station, an inactive kennel or an unknown id → 404", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }]);
    await ctx.prisma.resource.update({ where: { id: f.kennel2 }, data: { active: false } });
    for (const kennelResourceId of [f.resource2, f.kennel2, "0194b2a0-0000-7000-8000-00000000ffff"]) {
      const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0], kennelResourceId }] });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    }
    expect((await visitRow(visitIds[0]!)).status).toBe("BOOKED");
  });

  it("priceAdjust: final = quoted + cents, reason stored, audit visit.price_adjust; with a requote it adds to the new price; below 0 → 400", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
    const [maxVisit, lunaVisit] = visitIds as [string, string];
    const res = await checkIn(appointmentId, { pets: [{ visitId: lunaVisit, priceAdjust: { cents: 1500, reason: "matting" } }] });
    expect(res.status).toBe(200);
    expect(res.body.pets[0].visit.priceCentsFinal).toBe(9500 + 1500);
    expect(await visitRow(lunaVisit)).toMatchObject({ priceCentsFinal: 11_000, priceAdjustReason: "matting" });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.price_adjust" } });
    expect(audit).toMatchObject({ entity: "pet_visit", entityId: lunaVisit, actorId: receptionId });
    expect(audit.before).toMatchObject({ priceCentsQuoted: 9500, priceCentsFinal: null });
    expect(audit.after).toMatchObject({ priceCentsFinal: 11_000, cents: 1500, reason: "matting" });

    const negative = await checkIn(appointmentId, { pets: [{ visitId: maxVisit, priceAdjust: { cents: -9501, reason: "discount" } }] });
    expect(negative.status).toBe(400);
    expect(negative.body.code).toBe("VALIDATION_FAILED");
    expect((await visitRow(maxVisit)).status).toBe("BOOKED");

    const both = await checkIn(appointmentId, { pets: [{ visitId: maxVisit, weightG: 25_000, priceAdjust: { cents: -1000, reason: "loyal" } }] });
    expect(both.status).toBe(200);
    expect(both.body.pets[0].visit.priceCentsFinal).toBe(13_000 - 1000);
  });

  it("an appointment of tomorrow → 409; a CANCELLED appointment → 409; EMPLOYEE → 403; OWNER may check in", async () => {
    const tomorrow = await seedAppt([{ petId: f.petId }], { dayOffset: 1 });
    const t = await checkIn(tomorrow.appointmentId, { pets: [{ visitId: tomorrow.visitIds[0] }] });
    expect(t.status).toBe(409);
    expect(t.body.code).toBe("CONFLICT");

    const cancelled = await seedAppt([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { status: "CANCELLED" });
    const c = await checkIn(cancelled.appointmentId, { pets: [{ visitId: cancelled.visitIds[0] }] });
    expect(c.status).toBe(409);
    expect(c.body.code).toBe("CONFLICT");

    const employee = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
    const today = await seedAppt([{ petId: f.petId }]);
    const e = await checkIn(today.appointmentId, { pets: [{ visitId: today.visitIds[0] }] }, employee);
    expect(e.status).toBe(403);
    expect(await ctx.prisma.visitStep.count()).toBe(0);

    const ownerId = (await createStaff(ctx.prisma, f, { email: "owner@test.dev", role: "OWNER" })).id;
    const owner = await staffToken(ctx.app, { sub: ownerId, org: f.orgId, role: "OWNER" });
    expect((await checkIn(today.appointmentId, { pets: [{ visitId: today.visitIds[0] }] }, owner)).status).toBe(200);
  });

  it("a subscriber on apptChannel receives one `visit` event per checked-in pet with status RECEIVED", async () => {
    const { appointmentId, visitIds } = await seedAppt([{ petId: f.petId }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
    const rt = ctx.app.get(RealtimeService);
    const got = firstValueFrom(rt.stream(apptChannel(f.orgId, appointmentId)).pipe(take(2), toArray(), timeout(5000)));
    const ch = apptChannel(f.orgId, appointmentId);
    const start = Date.now();
    while (Number(((await ctx.redis.pubsub("NUMSUB", ch)) as unknown[])[1]) < 1) {
      if (Date.now() - start > 2000) throw new Error("SUBSCRIBE did not land");
      await new Promise((r) => setTimeout(r, 20));
    }
    const res = await checkIn(appointmentId, { pets: [{ visitId: visitIds[0] }, { visitId: visitIds[1] }] });
    expect(res.status).toBe(200);
    const events: VisitEnvelope[] = await got;
    expect(events.map((e) => e.event.visitId).sort()).toEqual([...visitIds].sort());
    for (const e of events) {
      expect(e).toMatchObject({ orgId: f.orgId, locationId: f.locationId, event: { type: "visit", appointmentId, status: "RECEIVED", step: "RECEIVED", stepStatus: "DONE" } });
      expect(e.event.eta).not.toBeNull();
      expect(e.staffIds.sort()).toEqual([f.staffA, f.staffB].sort());
    }
  });

  it("another organization's appointment, kennel or vaccine → 404 NOT_FOUND, nothing written; VisitAccess.load of its visit → 404", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const start = Date.now();
    const otherAppt = await ctx.prisma.appointment.create({
      data: { organizationId: other.orgId, locationId: other.locationId, customerId: other.customerId, status: "BOOKED", source: "RECEPTION", bookingMode: "WAIT" },
    });
    const otherVisit = await ctx.prisma.petVisit.create({
      data: { organizationId: other.orgId, appointmentId: otherAppt.id, petId: other.petId, position: 0, status: "BOOKED", sizeClassAtBooking: "M", coatTypeAtBooking: "CURLY", priceCentsQuoted: 4500 },
    });
    await ctx.prisma.appointmentSegment.create({
      data: {
        organizationId: other.orgId,
        appointmentId: otherAppt.id,
        petVisitId: otherVisit.id,
        stage: "BATH",
        serviceId: other.serviceId,
        staffUserId: other.staffA,
        startsAt: new Date(start),
        endsAt: new Date(start + 60 * MIN),
        blockEndsAt: new Date(start + 60 * MIN),
        durationMin: 60,
        priceCents: 4500,
      },
    });
    const otherVaccine = await ctx.prisma.petVaccine.create({ data: { organizationId: other.orgId, petId: other.petId, type: "RABIES", expiresOn: new Date("2030-01-01") } });
    const own = await seedAppt([{ petId: f.petId }]);

    const cases: [string, Body][] = [
      [otherAppt.id, { pets: [{ visitId: otherVisit.id }] }],
      [own.appointmentId, { pets: [{ visitId: own.visitIds[0], kennelResourceId: other.kennel1 }] }],
      [own.appointmentId, { pets: [{ visitId: own.visitIds[0], verifyVaccineIds: [otherVaccine.id] }] }],
    ];
    for (const [id, body] of cases) {
      const res = await checkIn(id, body);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    }
    expect(await ctx.prisma.petVisit.findUniqueOrThrow({ where: { id: otherVisit.id } })).toMatchObject({ status: "BOOKED", etaAt: null });
    expect((await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: otherAppt.id } })).status).toBe("BOOKED");
    expect((await ctx.prisma.petVaccine.findUniqueOrThrow({ where: { id: otherVaccine.id } })).verifiedAt).toBeNull();
    expect((await visitRow(own.visitIds[0]!)).status).toBe("BOOKED");
    expect(await ctx.prisma.appointmentSegment.count({ where: { stage: "KENNEL" } })).toBe(0);
    expect(await ctx.prisma.visitStep.count()).toBe(0);
    expect(await ctx.prisma.outboxEvent.count()).toBe(0);
    expect(await ctx.prisma.auditLog.count()).toBe(0);

    const access = ctx.app.get(VisitAccess);
    await expect(access.load({ sub: receptionId, org: f.orgId, role: "RECEPTION", typ: "staff" } as never, otherVisit.id)).rejects.toMatchObject({ status: 404 });
  });

  it("VisitAccess.load: org-scoped; EMPLOYEE only with a segment of theirs and not CANCELLED/NO_SHOW", async () => {
    const { visitIds } = await seedAppt([{ petId: f.petId }]);
    const access = ctx.app.get(VisitAccess);
    const claims = (sub: string, role: StaffRole) => ({ sub, org: f.orgId, role, typ: "staff" }) as never;
    expect((await access.load(claims(receptionId, "RECEPTION"), visitIds[0]!)).id).toBe(visitIds[0]);
    expect((await access.load(claims(f.staffA, "EMPLOYEE"), visitIds[0]!)).id).toBe(visitIds[0]);
    const outsider = await createStaff(ctx.prisma, f, { email: "c@test.dev", role: "EMPLOYEE" });
    await expect(access.load(claims(outsider.id, "EMPLOYEE"), visitIds[0]!)).rejects.toMatchObject({ status: 404 });
    await ctx.prisma.petVisit.update({ where: { id: visitIds[0] }, data: { status: "NO_SHOW" } });
    await expect(access.load(claims(f.staffA, "EMPLOYEE"), visitIds[0]!)).rejects.toMatchObject({ status: 404 });
    await expect(access.load(claims(receptionId, "RECEPTION"), "0194b2a0-0000-7000-8000-00000000ffff")).rejects.toMatchObject({ status: 404 });
    const locked = await ctx.prisma.$transaction((tx) => access.load(claims(receptionId, "RECEPTION"), visitIds[0]!, { tx, lock: true }));
    expect(locked.status).toBe("NO_SHOW");
  });
});

describe("size class at check-in feeds a later staff move (BOOKED appointment)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    await seedBookableTuesday(ctx.prisma, f);
    await ctx.prisma.service.update({ where: { id: f.serviceId }, data: { bookingMode: "WAIT" } });
    await ctx.prisma.servicePrice.create({
      data: { organizationId: f.orgId, serviceId: f.serviceId, sizeClass: "L", coatType: null, durationMin: 75, priceCents: 6000 },
    });
  });

  afterEach(async () => {
    await ctx?.close();
  });

  it("staff availability and move rebuild the pet with size_class_at_checkin (L durations and price)", async () => {
    const token = await staffToken(ctx.app, { sub: f.staffB, org: f.orgId, role: "RECEPTION" });
    const auth = <T extends request.Test>(req: T) => req.set("Authorization", `Bearer ${token}`);
    const server = () => ctx.app.getHttpServer();
    const pets = [{ petId: f.petId, serviceIds: [f.serviceId] }];
    const avail = await auth(request(server()).get("/v1/availability").query({ from: FROM, pets: JSON.stringify(pets), customerId: f.customerId }));
    expect(avail.status).toBe(200);
    const slot = (avail.body.slots as { startsAt: string }[]).find((s) => s.startsAt === local("08:00"));
    const created = await auth(request(server()).post("/v1/staff/appointments").send({ customerId: f.customerId, pets, slot }));
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect(created.body.pets[0].services[0].durationMin).toBe(60);

    await ctx.prisma.petVisit.updateMany({ where: { appointmentId: id }, data: { sizeClassAtCheckin: "L" } });
    const free = await auth(request(server()).get("/v1/availability").query({ from: FROM, excludeAppointmentId: id }));
    expect(free.status).toBe(200);
    const target = (free.body.slots as { startsAt: string; readyAt: string }[]).find((s) => s.startsAt === local("10:00"));
    expect(target).toBeDefined();
    expect(target!.readyAt).toBe(new Date(Date.parse(local("10:00")) + 75 * MIN).toISOString());
    const moved = await auth(request(server()).patch(`/v1/staff/appointments/${id}`).send({ slot: target }));
    expect(moved.status).toBe(200);
    expect(StaffAppointmentViewSchema.strict().parse(moved.body)).toEqual(moved.body);
    const pet = moved.body.pets[0];
    expect(pet.priceCentsQuoted).toBe(6000);
    expect(pet.services[0]).toMatchObject({ durationMin: 75, priceCents: 6000 });
    expect(Date.parse(pet.segments[0].endsAt) - Date.parse(pet.segments[0].startsAt)).toBe(75 * MIN);
  });
});
