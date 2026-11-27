import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstValueFrom, take, toArray, timeout } from "rxjs";
import { CheckOutResultSchema, PaymentViewSchema, type CheckOutResult } from "@grooming/contracts";
import { localDayBoundsUtc, todayIn } from "@grooming/datetime";
import { apptChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt, type SeedApptOpts, type SeedPet, type Seeded } from "./visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

type Body = Record<string, unknown>;

describe("check-out and payments", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  let lunaId: string;
  let receptionId: string;
  let reception: string;
  let bather: string;
  let groomer: string;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    groomId = await seedGroomService(ctx.prisma, f);
    lunaId = (
      await ctx.prisma.pet.create({
        data: { organizationId: f.orgId, customerId: f.customerId, name: "Luna", species: "DOG", breed: "Beagle", weightG: 8_000, sizeClass: "S", coatType: "SMOOTH" },
      })
    ).id;
    receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
    bather = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
    groomer = await staffToken(ctx.app, { sub: f.staffB, org: f.orgId, role: "EMPLOYEE" });
  });

  afterEach(async () => {
    await ctx?.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  /** One payment entry with a fresh idempotency key. */
  const pay = (amountCents: number, method: string, clientRef: string = randomUUID()) => ({ amountCents, method, clientRef });
  const checkOut = (id: string, body: Body, token = reception) =>
    http().post(`/v1/staff/appointments/${id}/check-out`).set("Authorization", `Bearer ${token}`).send(body);
  const payments = (id: string, token = reception) => http().get(`/v1/staff/appointments/${id}/payments`).set("Authorization", `Bearer ${token}`);
  const step = (visitId: string, body: Body, token: string) =>
    http().post(`/v1/staff/visits/${visitId}/steps`).set("Authorization", `Bearer ${token}`).send(body);
  const visitRow = (id: string) => ctx.prisma.petVisit.findUniqueOrThrow({ where: { id } });
  const apptRow = (id: string) => ctx.prisma.appointment.findUniqueOrThrow({ where: { id } });
  const kennelSeg = (visitId: string) => ctx.prisma.appointmentSegment.findFirstOrThrow({ where: { petVisitId: visitId, stage: "KENNEL" } });

  /** 01:00 local today: every segment of a two-pet appointment (last one ends 06:30) stays within today. */
  const anchor = () => localDayBoundsUtc(todayIn(TZ, Date.now()), TZ).start + 60 * MIN;

  /** Today's appointment anchored at 01:00 local, every pet checked in through the API. */
  async function checkedIn(pets: SeedPet[], opts: SeedApptOpts = {}): Promise<Seeded> {
    const seeded = await seedTodayAppt(ctx.prisma, f, groomId, pets, { startAt: anchor(), ...opts });
    const res = await http()
      .post(`/v1/staff/appointments/${seeded.appointmentId}/check-in`)
      .set("Authorization", `Bearer ${reception}`)
      .send({ pets: seeded.visitIds.map((visitId) => ({ visitId })) });
    expect(res.status).toBe(200);
    return seeded;
  }

  /** Through the API: AFTER photo of `petId`, START BATH (bather), START GROOM (groomer), READY (groomer). */
  async function toReady(visitId: string, petId: string): Promise<void> {
    const id = randomUUID();
    await ctx.prisma.media.create({
      data: {
        id,
        organizationId: f.orgId,
        kind: "AFTER",
        objectKey: `org/${f.orgId}/pets/${petId}/${id}`,
        contentType: "image/jpeg",
        bytes: 1000,
        petId,
        visitId,
        uploadedByType: "STAFF",
        uploadedById: receptionId,
        status: "READY",
      },
    });
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect((await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer)).status).toBe(200);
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

  async function ownerToken(): Promise<string> {
    const owner = await createStaff(ctx.prisma, f, { email: "owner@test.dev", role: "OWNER" });
    return staffToken(ctx.app, { sub: owner.id, org: f.orgId, role: "OWNER" });
  }

  const expectProblem = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body.code).toBe(code);
  };

  it("pet 1 with $40 CASH: PICKED_UP, still IN_SHOP, kennel released and re-bookable; pet 2 with the rest: COMPLETED, totals over non-cancelled visits", async () => {
    const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId, kennel: f.kennel1 }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { mode: "DROP_OFF" });
    const [v1, v2] = visitIds as [string, string];
    // A cancelled third visit: left out of the totals and of the completion rule.
    const rex = await ctx.prisma.pet.create({ data: { organizationId: f.orgId, customerId: f.customerId, name: "Rex", species: "DOG", breed: "Boxer", sizeClass: "M", coatType: "SMOOTH" } });
    const v3 = (
      await ctx.prisma.petVisit.create({
        data: { organizationId: f.orgId, appointmentId, petId: rex.id, position: 2, status: "CANCELLED", sizeClassAtBooking: "M", coatTypeAtBooking: "SMOOTH", priceCentsQuoted: 5000 },
      })
    ).id;
    await ctx.prisma.petVisit.update({ where: { id: v2 }, data: { priceCentsFinal: 10_000 } });
    await toReady(v1, f.petId);
    await toReady(v2, lunaId);
    // The kennel stays booked well into the future (a long drop-off); a stale conflict flag to be cleared.
    const seg0 = await kennelSeg(v1);
    const farEnd = new Date(Date.now() + 6 * HOUR);
    await ctx.prisma.appointmentSegment.update({ where: { id: seg0.id }, data: { endsAt: farEnd, blockEndsAt: farEnd } });
    await ctx.prisma.petVisit.update({ where: { id: v1 }, data: { kennelConflictAt: new Date() } });
    const holdFrom = Date.now() + HOUR;
    await expect(holdKennel(f.kennel1, holdFrom, holdFrom + HOUR)).rejects.toThrow(/no_resource_overlap/);

    const t0 = Date.now();
    const r1 = await checkOut(appointmentId, { pets: [{ visitId: v1, pickedUpByName: " Ana Diaz " }], payments: [pay(4000, "CASH")] });
    const t1 = Date.now();
    expect(r1.status).toBe(200);
    expect(CheckOutResultSchema.strict().parse(r1.body)).toEqual(r1.body);
    const b1 = r1.body as CheckOutResult;
    expect(b1.appointmentStatus).toBe("IN_SHOP");
    expect(b1.visits.map((v) => v.id)).toEqual([v1, v2, v3]);
    expect(b1.visits.map((v) => v.status)).toEqual(["PICKED_UP", "READY", "CANCELLED"]);
    expect(b1.visits[0]!.kennelConflict).toBe(false);
    expect(b1.payments).toHaveLength(1);
    expect(b1.payments[0]).toMatchObject({ amountCents: 4000, method: "CASH", recordedBy: receptionId });
    expect(b1).toMatchObject({ totalDueCents: 9500 + 10_000, totalPaidCents: 4000 });

    const row1 = await visitRow(v1);
    expect(row1).toMatchObject({ status: "PICKED_UP", pickedUpByName: "Ana Diaz", kennelConflictAt: null });
    expect(row1.pickedUpAt!.getTime()).toBeGreaterThanOrEqual(t0);
    expect(row1.pickedUpAt!.getTime()).toBeLessThanOrEqual(t1);
    expect(b1.visits[0]!.pickedUpAt).toBe(row1.pickedUpAt!.toISOString());
    const seg1 = await kennelSeg(v1);
    expect(seg1.id).toBe(seg0.id);
    const expectedEnd = Math.max(row1.pickedUpAt!.getTime(), seg0.startsAt.getTime() + 1);
    expect(seg1.endsAt.getTime()).toBe(expectedEnd);
    expect(seg1.blockEndsAt.getTime()).toBe(expectedEnd);
    expect(seg1.startsAt).toEqual(seg0.startsAt);
    // duration_min follows the new length (no drift for a later segment move).
    expect(seg1.durationMin).toBe(Math.round((expectedEnd - seg0.startsAt.getTime()) / MIN));
    expect(seg1.durationMin).not.toBe(seg0.durationMin);
    // The kennel is free again: the same hold that collided before now goes in.
    await holdKennel(f.kennel1, holdFrom, holdFrom + HOUR);
    expect(await ctx.prisma.appointmentSegment.count({ where: { resourceId: f.kennel1, occupies: true } })).toBe(2);
    expect((await apptRow(appointmentId)).status).toBe("IN_SHOP");

    const coAudit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "visit.check_out", entityId: v1 } });
    expect(coAudit).toMatchObject({ actorType: "STAFF", actorId: receptionId, entity: "pet_visit" });
    expect(coAudit.before).toEqual({ status: "READY" });
    expect(coAudit.after).toMatchObject({ appointmentId, status: "PICKED_UP", pickedUpAt: row1.pickedUpAt!.toISOString(), pickedUpByNameLength: 8 });
    expect(JSON.stringify(coAudit)).not.toContain("Ana");
    const payRow = await ctx.prisma.paymentRecord.findFirstOrThrow({ where: { appointmentId } });
    expect(payRow).toMatchObject({ organizationId: f.orgId, amountCents: 4000, method: "CASH", recordedByStaffId: receptionId });
    const payAudit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "payment.record" } });
    expect(payAudit).toMatchObject({ actorId: receptionId, entity: "payment_record", entityId: payRow.id });
    expect(payAudit.after).toMatchObject({ appointmentId, amountCents: 4000, method: "CASH" });

    const r2 = await checkOut(appointmentId, { pets: [{ visitId: v2, pickedUpByName: "Ana" }], payments: [pay(15_500, "CARD_EXTERNAL")] });
    expect(r2.status).toBe(200);
    const b2 = r2.body as CheckOutResult;
    expect(b2.appointmentStatus).toBe("COMPLETED");
    expect(b2.visits.map((v) => v.status)).toEqual(["PICKED_UP", "PICKED_UP", "CANCELLED"]);
    expect(b2.payments.map((p) => [p.amountCents, p.method])).toEqual([
      [4000, "CASH"],
      [15_500, "CARD_EXTERNAL"],
    ]);
    expect(b2).toMatchObject({ totalDueCents: 19_500, totalPaidCents: 19_500 });
    const appt = await apptRow(appointmentId);
    expect(appt.status).toBe("COMPLETED");
    expect(appt.completedAt).not.toBeNull();
    // Luna had no kennel: nothing to release.
    expect(await ctx.prisma.appointmentSegment.count({ where: { petVisitId: v2, stage: "KENNEL" } })).toBe(0);
    expect(await ctx.prisma.auditLog.count({ where: { action: "visit.check_out" } })).toBe(2);
    expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(2);

    // COMPLETED: no more payments.
    expectProblem(await checkOut(appointmentId, { payments: [pay(100, "CASH")] }), 409, "CONFLICT");
    expect(await ctx.prisma.paymentRecord.count()).toBe(2);
  });

  it("a pet still IN_PROGRESS → 409 CONFLICT, nothing written (not the READY pet, not the payment)", async () => {
    const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId, kennel: f.kennel1 }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { mode: "DROP_OFF" });
    const [v1, v2] = visitIds as [string, string];
    await toReady(v1, f.petId);
    expect((await step(v2, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    const segBefore = await kennelSeg(v1);

    const res = await checkOut(appointmentId, {
      pets: [
        { visitId: v1, pickedUpByName: "Ana" },
        { visitId: v2, pickedUpByName: "Ana" },
      ],
      payments: [pay(4000, "CASH")],
    });
    expectProblem(res, 409, "CONFLICT");
    expect(await ctx.prisma.paymentRecord.count()).toBe(0);
    expect(await visitRow(v1)).toMatchObject({ status: "READY", pickedUpAt: null, pickedUpByName: null });
    expect((await visitRow(v2)).status).toBe("IN_PROGRESS");
    expect(await kennelSeg(v1)).toEqual(segBefore);
    expect(await ctx.prisma.auditLog.count({ where: { action: { in: ["visit.check_out", "payment.record"] } } })).toBe(0);

    // A visit of another appointment → 409 CONFLICT as well.
    const [a, b] = [await createStaff(ctx.prisma, f, { email: `a${randomUUID()}@test.dev`, role: "EMPLOYEE" }), await createStaff(ctx.prisma, f, { email: `b${randomUUID()}@test.dev`, role: "EMPLOYEE" })];
    const other = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor(), staff: [a.id, b.id] });
    expectProblem(await checkOut(appointmentId, { pets: [{ visitId: other.visitIds[0], pickedUpByName: "Ana" }] }), 409, "CONFLICT");
  });

  it("payments only → 200, rows written, status unchanged; empty body / empty lists / duplicate visit → 400", async () => {
    const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId }]);
    const res = await checkOut(appointmentId, {
      payments: [
        pay(2000, "ZELLE"),
        pay(1500, "VENMO"),
      ],
    });
    expect(res.status).toBe(200);
    expect(CheckOutResultSchema.strict().parse(res.body)).toEqual(res.body);
    expect(res.body).toMatchObject({ appointmentStatus: "IN_SHOP", totalDueCents: 9500, totalPaidCents: 3500 });
    expect(res.body.visits.map((v: Body) => v.status)).toEqual(["RECEIVED"]);
    expect(await ctx.prisma.paymentRecord.count({ where: { appointmentId } })).toBe(2);
    expect((await apptRow(appointmentId)).status).toBe("IN_SHOP");
    expect((await visitRow(visitIds[0]!)).status).toBe("RECEIVED");

    expectProblem(await checkOut(appointmentId, {}), 400, "VALIDATION_FAILED");
    expectProblem(await checkOut(appointmentId, { pets: [], payments: [] }), 400, "VALIDATION_FAILED");
    expectProblem(await checkOut(appointmentId, { payments: [{ ...pay(100, "CASH"), last4: "4242" }] }), 400, "VALIDATION_FAILED");
    const dup = { visitId: visitIds[0], pickedUpByName: "Ana" };
    expectProblem(await checkOut(appointmentId, { pets: [dup, dup] }), 400, "VALIDATION_FAILED");
    expect(await ctx.prisma.paymentRecord.count()).toBe(2);
  });

  it("EMPLOYEE → 403 on both routes; BOOKED appointment → 409; unknown appointment and holds → 404", async () => {
    const { appointmentId } = await checkedIn([{ petId: f.petId }]);
    expectProblem(await checkOut(appointmentId, { payments: [pay(100, "CASH")] }, bather), 403, "FORBIDDEN");
    expectProblem(await payments(appointmentId, bather), 403, "FORBIDDEN");

    const [a, b] = [await createStaff(ctx.prisma, f, { email: `a${randomUUID()}@test.dev`, role: "EMPLOYEE" }), await createStaff(ctx.prisma, f, { email: `b${randomUUID()}@test.dev`, role: "EMPLOYEE" })];
    const booked = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: lunaId }], { startAt: anchor(), staff: [a.id, b.id] });
    expectProblem(await checkOut(booked.appointmentId, { payments: [pay(100, "CASH")] }), 409, "CONFLICT");
    expectProblem(await checkOut(booked.appointmentId, { pets: [{ visitId: booked.visitIds[0], pickedUpByName: "Ana" }] }), 409, "CONFLICT");
    expect(await ctx.prisma.paymentRecord.count()).toBe(0);

    expectProblem(await checkOut(randomUUID(), { payments: [pay(100, "CASH")] }), 404, "NOT_FOUND");
    expectProblem(await payments(randomUUID()), 404, "NOT_FOUND");
    const hold = await ctx.prisma.appointment.create({
      data: { organizationId: f.orgId, locationId: f.locationId, customerId: f.customerId, status: "HELD", source: "RECEPTION", bookingMode: "WAIT", holdExpiresAt: new Date(Date.now() + 10 * MIN) },
    });
    expectProblem(await checkOut(hold.id, { payments: [pay(100, "CASH")] }), 404, "NOT_FOUND");
    expectProblem(await payments(hold.id), 404, "NOT_FOUND");
  });

  it("GET payments (OWNER, RECEPTION): the appointment's payments oldest first", async () => {
    const { appointmentId } = await checkedIn([{ petId: f.petId }]);
    expect((await payments(appointmentId)).body).toEqual([]);
    expect((await checkOut(appointmentId, { payments: [pay(2000, "CASH")] })).status).toBe(200);
    expect((await checkOut(appointmentId, { payments: [pay(3000, "OTHER")] })).status).toBe(200);
    const owner = await ownerToken();
    for (const token of [reception, owner]) {
      const res = await payments(appointmentId, token);
      expect(res.status).toBe(200);
      expect(PaymentViewSchema.strict().array().parse(res.body)).toEqual(res.body);
      expect(res.body.map((p: Body) => [p.amountCents, p.method, p.recordedBy])).toEqual([
        [2000, "CASH", receptionId],
        [3000, "OTHER", receptionId],
      ]);
    }
  });

  it("another organization's appointment → 404 NOT_FOUND on both routes, nothing written", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const appt = await ctx.prisma.appointment.create({
      data: { organizationId: other.orgId, locationId: other.locationId, customerId: other.customerId, status: "IN_SHOP", source: "RECEPTION", bookingMode: "WAIT", checkedInAt: new Date() },
    });
    const visit = await ctx.prisma.petVisit.create({
      data: { organizationId: other.orgId, appointmentId: appt.id, petId: other.petId, position: 0, status: "READY", sizeClassAtBooking: "M", coatTypeAtBooking: "CURLY", priceCentsQuoted: 0 },
    });
    await ctx.prisma.paymentRecord.create({ data: { organizationId: other.orgId, appointmentId: appt.id, amountCents: 100, method: "CASH", recordedByStaffId: other.staffA } });
    const res = await checkOut(appt.id, { pets: [{ visitId: visit.id, pickedUpByName: "Ana" }], payments: [pay(100, "CASH")] });
    expectProblem(res, 404, "NOT_FOUND");
    expectProblem(await payments(appt.id), 404, "NOT_FOUND");
    expect((await visitRow(visit.id)).status).toBe("READY");
    expect(await ctx.prisma.paymentRecord.count()).toBe(1);
  });

  it("an overstayed kennel (ended before now, the next booking right after it) is never lengthened: check-out still succeeds", async () => {
    const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId, kennel: f.kennel1 }], { mode: "DROP_OFF" });
    const v1 = visitIds[0]!;
    await toReady(v1, f.petId);
    const seg = await kennelSeg(v1);
    const end = Date.now() - HOUR;
    await ctx.prisma.appointmentSegment.update({ where: { id: seg.id }, data: { startsAt: new Date(end - HOUR), endsAt: new Date(end), blockEndsAt: new Date(end) } });
    await holdKennel(f.kennel1, end, Date.now() + HOUR);
    await ctx.prisma.petVisit.update({ where: { id: v1 }, data: { kennelConflictAt: new Date() } });

    const res = await checkOut(appointmentId, { pets: [{ visitId: v1, pickedUpByName: "Ana" }] });
    expect(res.status).toBe(200);
    expect(res.body.appointmentStatus).toBe("COMPLETED");
    const after = await kennelSeg(v1);
    expect(after.endsAt.getTime()).toBe(end);
    expect(after.blockEndsAt.getTime()).toBe(end);
    expect((await visitRow(v1)).kennelConflictAt).toBeNull();
  });

  describe("payment idempotency (clientRef)", () => {
    it("the same payments-only call twice → 200 both times, one row, one audit, totals counted once", async () => {
      const { appointmentId } = await checkedIn([{ petId: f.petId }]);
      const ref = randomUUID();
      const body = { payments: [pay(2500, "CASH", ref)] };
      const r1 = await checkOut(appointmentId, body);
      const r2 = await checkOut(appointmentId, body);
      for (const r of [r1, r2]) {
        expect(r.status).toBe(200);
        expect(CheckOutResultSchema.strict().parse(r.body)).toEqual(r.body);
        expect(r.body).toMatchObject({ totalDueCents: 9500, totalPaidCents: 2500 });
        expect(r.body.payments).toHaveLength(1);
        expect(r.body.payments[0]).toMatchObject({ amountCents: 2500, method: "CASH", clientRef: ref });
      }
      expect(r2.body.payments[0].id).toBe(r1.body.payments[0].id);
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(1);

      // A replay next to a new payment: only the new one is written.
      const r3 = await checkOut(appointmentId, { payments: [pay(2500, "CASH", ref), pay(1000, "VENMO")] });
      expect(r3.status).toBe(200);
      expect(r3.body.totalPaidCents).toBe(3500);
      expect(await ctx.prisma.paymentRecord.count()).toBe(2);
      expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(2);
    });

    it("a replayed clientRef next to a READY pet: the pet is picked up, the payment is not written again", async () => {
      const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId }]);
      const v1 = visitIds[0]!;
      const ref = randomUUID();
      expect((await checkOut(appointmentId, { payments: [pay(4000, "CASH", ref)] })).status).toBe(200);
      await toReady(v1, f.petId);
      const res = await checkOut(appointmentId, { pets: [{ visitId: v1, pickedUpByName: "Ana" }], payments: [pay(4000, "CASH", ref)] });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ appointmentStatus: "COMPLETED", totalPaidCents: 4000 });
      expect((await visitRow(v1)).status).toBe("PICKED_UP");
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
    });

    it("the same pets + payments body twice → 200 both times, one payment row, one check-out audit, the second writes nothing", async () => {
      const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId }, { petId: lunaId, sizeClass: "S", coat: "SMOOTH" }]);
      const [v1] = visitIds as [string, string];
      await toReady(v1, f.petId);
      const body = { pets: [{ visitId: v1, pickedUpByName: "Ana" }], payments: [pay(4000, "CASH")] };
      const r1 = await checkOut(appointmentId, body);
      const auditsAfterFirst = await ctx.prisma.auditLog.count();
      const pickedUpAt = (await visitRow(v1)).pickedUpAt;
      const r2 = await checkOut(appointmentId, body);
      for (const r of [r1, r2]) {
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ appointmentStatus: "IN_SHOP", totalPaidCents: 4000 });
        expect(r.body.payments).toHaveLength(1);
      }
      expect(r2.body).toEqual(r1.body);
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count()).toBe(auditsAfterFirst);
      expect((await visitRow(v1)).pickedUpAt).toEqual(pickedUpAt);
    });

    it("the completing call replayed → 200 COMPLETED, nothing written; a replay with a new payment or a pet that is not picked up keeps the 409 rules", async () => {
      const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId }]);
      const v1 = visitIds[0]!;
      await toReady(v1, f.petId);
      const body = { pets: [{ visitId: v1, pickedUpByName: "Ana" }], payments: [pay(9500, "CARD_EXTERNAL")] };
      const r1 = await checkOut(appointmentId, body);
      expect(r1.status).toBe(200);
      expect(r1.body.appointmentStatus).toBe("COMPLETED");
      const completedAt = (await apptRow(appointmentId)).completedAt;
      const audits = await ctx.prisma.auditLog.count();

      const r2 = await checkOut(appointmentId, body);
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual(r1.body);
      expect((await apptRow(appointmentId)).completedAt).toEqual(completedAt);
      // Payments only, replayed after COMPLETED: also a replay.
      expect((await checkOut(appointmentId, { payments: body.payments })).status).toBe(200);
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count()).toBe(audits);

      // Not a full replay: the usual 409 (the appointment is no longer IN_SHOP).
      expectProblem(await checkOut(appointmentId, { pets: body.pets, payments: [...body.payments, pay(100, "CASH")] }), 409, "CONFLICT");
      expectProblem(await checkOut(appointmentId, { payments: [pay(9500, "CASH", body.payments[0]!.clientRef)] }), 409, "CONFLICT");
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
    });

    it("two concurrent identical calls → both 200 (or the loser 409), exactly one row, never 500", async () => {
      const { appointmentId } = await checkedIn([{ petId: f.petId }]);
      const body = { payments: [pay(3000, "ZELLE")] };
      const results = await Promise.all([checkOut(appointmentId, body), checkOut(appointmentId, body)]);
      for (const r of results) expect([200, 409]).toContain(r.status);
      expect(results.some((r) => r.status === 200)).toBe(true);
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(1);
      for (const r of results.filter((x) => x.status === 200)) expect(r.body.totalPaidCents).toBe(3000);
    });

    it("the same clientRef on another appointment, or with another amount/method → 409 CONFLICT, nothing written", async () => {
      const first = await checkedIn([{ petId: f.petId }]);
      const [a, b] = [await createStaff(ctx.prisma, f, { email: `a${randomUUID()}@test.dev`, role: "EMPLOYEE" }), await createStaff(ctx.prisma, f, { email: `b${randomUUID()}@test.dev`, role: "EMPLOYEE" })];
      const second = await checkedIn([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { staff: [a.id, b.id] });
      const ref = randomUUID();
      expect((await checkOut(first.appointmentId, { payments: [pay(2000, "CASH", ref)] })).status).toBe(200);

      expectProblem(await checkOut(second.appointmentId, { payments: [pay(2000, "CASH", ref), pay(500, "CASH")] }), 409, "CONFLICT");
      expectProblem(await checkOut(first.appointmentId, { payments: [pay(2100, "CASH", ref)] }), 409, "CONFLICT");
      expectProblem(await checkOut(first.appointmentId, { payments: [pay(2000, "VENMO", ref)] }), 409, "CONFLICT");
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(1);
    });

    it("the same clientRef on two appointments at once (Promise.all) → one 200, one 409 CONFLICT, one row, never 500", async () => {
      const first = await checkedIn([{ petId: f.petId }]);
      const [a, b] = [await createStaff(ctx.prisma, f, { email: `a${randomUUID()}@test.dev`, role: "EMPLOYEE" }), await createStaff(ctx.prisma, f, { email: `b${randomUUID()}@test.dev`, role: "EMPLOYEE" })];
      const second = await checkedIn([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { staff: [a.id, b.id] });
      const ref = randomUUID();
      const results = await Promise.all([first, second].map((s) => checkOut(s.appointmentId, { payments: [pay(1000, "CASH", ref)] })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe("CONFLICT");
      expect(await ctx.prisma.paymentRecord.count()).toBe(1);
      expect(await ctx.prisma.auditLog.count({ where: { action: "payment.record" } })).toBe(1);
    });

    it("a missing or non-uuid clientRef, or the same clientRef twice in one body → 400", async () => {
      const { appointmentId } = await checkedIn([{ petId: f.petId }]);
      expectProblem(await checkOut(appointmentId, { payments: [{ amountCents: 100, method: "CASH" }] }), 400, "VALIDATION_FAILED");
      expectProblem(await checkOut(appointmentId, { payments: [pay(100, "CASH", "not-a-uuid")] }), 400, "VALIDATION_FAILED");
      const ref = randomUUID();
      expectProblem(await checkOut(appointmentId, { payments: [pay(100, "CASH", ref), pay(200, "CASH", ref)] }), 400, "VALIDATION_FAILED");
      expect(await ctx.prisma.paymentRecord.count()).toBe(0);
    });
  });

  it("a subscriber on apptChannel receives a `visit` event with status PICKED_UP", async () => {
    const { appointmentId, visitIds } = await checkedIn([{ petId: f.petId }]);
    const v1 = visitIds[0]!;
    await toReady(v1, f.petId);
    const rt = ctx.app.get(RealtimeService);
    const ch = apptChannel(f.orgId, appointmentId);
    const got = firstValueFrom(rt.stream(ch).pipe(take(1), toArray(), timeout(5000)));
    const start = Date.now();
    while (Number(((await ctx.redis.pubsub("NUMSUB", ch)) as unknown[])[1]) < 1) {
      if (Date.now() - start > 2000) throw new Error("SUBSCRIBE did not land");
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await checkOut(appointmentId, { pets: [{ visitId: v1, pickedUpByName: "Ana" }] })).status).toBe(200);
    const events: VisitEnvelope[] = await got;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ orgId: f.orgId, locationId: f.locationId, event: { type: "visit", appointmentId, visitId: v1, status: "PICKED_UP", step: null, stepStatus: null } });
  });
});
