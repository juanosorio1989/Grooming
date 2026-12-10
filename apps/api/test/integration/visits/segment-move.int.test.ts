import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstValueFrom, timeout } from "rxjs";
import { StaffAppointmentViewSchema, type StaffAppointmentView, type StaffRole } from "@grooming/contracts";
import { wallTimeToUtc } from "@grooming/datetime";
import { boardChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { FROM, local, seedBookableTuesday, TZ } from "../bookable-day.js";
import { bookSegment, createPetVisit, createStaff, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";

const MIN = 60_000;
const t = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);
const iso = (ms: number) => new Date(ms).toISOString();

type Segment = StaffAppointmentView["pets"][number]["segments"][number];

describe("PATCH /v1/staff/segments/:id", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  /** Bather = f.staffA (BATHER only), groomer = f.staffB (GROOMER). */
  let A: string;
  let B: string;
  let receptionId: string;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    await seedBookableTuesday(ctx.prisma, f);
    A = f.staffA;
    B = f.staffB;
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
    await ctx.prisma.servicePrice.create({
      data: { organizationId: f.orgId, serviceId: groomId, sizeClass: "M", coatType: null, durationMin: 90, priceCents: 5000 },
    });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: B, displayName: "Gus", skills: ["GROOMER"] } });
    await ctx.prisma.employeeService.create({ data: { staffUserId: B, serviceId: groomId } });
    await ctx.prisma.staffLocation.create({ data: { staffUserId: B, locationId: f.locationId } });
    await ctx.prisma.workingHours.create({
      data: { organizationId: f.orgId, staffUserId: B, locationId: f.locationId, weekday: 2, startTime: t("08:00"), endTime: t("17:00") },
    });
    receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const token = (role: StaffRole = "RECEPTION", sub = receptionId) => staffToken(ctx.app, { sub, org: f.orgId, role });
  const pets = () => [{ petId: f.petId, serviceIds: [f.serviceId, groomId] }];
  const move = (id: string, body: object, tok: string) =>
    request(server()).patch(`/v1/staff/segments/${id}`).set("Authorization", `Bearer ${tok}`).send(body);
  const seg = (view: StaffAppointmentView, stage: string): Segment => {
    const s = view.pets[0]!.segments.find((x) => x.stage === stage);
    expect(s).toBeDefined();
    return s!;
  };
  const ms = (isoString: string) => Date.parse(isoString);

  /** Books the fixture pet (BATH + GROOM, drop-off at 08:00 on FROM) through staff /availability and POST /staff/appointments. */
  async function book(tok: string): Promise<StaffAppointmentView> {
    const avail = await request(server())
      .get("/v1/availability")
      .query({ from: FROM, pets: JSON.stringify(pets()), customerId: f.customerId })
      .set("Authorization", `Bearer ${tok}`);
    expect(avail.status).toBe(200);
    const slot = (avail.body.slots as { startsAt: string }[]).find((s) => s.startsAt === local("08:00"));
    expect(slot).toBeDefined();
    const res = await request(server()).post("/v1/staff/appointments").set("Authorization", `Bearer ${tok}`).send({ customerId: f.customerId, pets: pets(), slot });
    expect(res.status).toBe(201);
    expect(res.body.bookingMode).toBe("DROP_OFF");
    return res.body as StaffAppointmentView;
  }

  async function subscribed(ch: string): Promise<void> {
    for (let i = 0; i < 250; i++) {
      if (Number(((await ctx.redis.pubsub("NUMSUB", ch)) as unknown[])[1]) >= 1) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("SUBSCRIBE did not land");
  }

  const expectProblem = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body.code).toBe(code);
  };

  it("GROOM 30 min later, same groomer → 200: duration kept, kennel and ready time follow, audit segment.move, outbox appointment.changed, a segment event", async () => {
    const tok = await token();
    const booked = await book(tok);
    const groom = seg(booked, "GROOM");
    const kennel = seg(booked, "KENNEL");
    expect(groom.employeeId).toBe(B);

    const rt = ctx.app.get(RealtimeService);
    const ch = boardChannel(f.orgId, f.locationId, FROM);
    const got = firstValueFrom(rt.stream(ch).pipe(timeout(5000)));
    await subscribed(ch);

    const target = ms(groom.startsAt) + 30 * MIN;
    const res = await move(groom.id, { startsAt: iso(target) }, tok);
    expect(res.status).toBe(200);
    expect(StaffAppointmentViewSchema.strict().parse(res.body)).toEqual(res.body);
    const view = res.body as StaffAppointmentView;
    expect(seg(view, "GROOM")).toMatchObject({ id: groom.id, employeeId: B, startsAt: iso(target), endsAt: iso(target + 90 * MIN) });
    expect(seg(view, "KENNEL")).toMatchObject({ id: kennel.id, startsAt: kennel.startsAt, endsAt: iso(ms(kennel.endsAt) + 30 * MIN) });
    expect(seg(view, "BATH")).toEqual(seg(booked, "BATH"));
    expect(view.estimatedReadyAt).toBe(iso(target + 90 * MIN));
    expect(view.startsAt).toBe(booked.startsAt);

    const row = await ctx.prisma.appointmentSegment.findUniqueOrThrow({ where: { id: groom.id } });
    expect(row).toMatchObject({ durationMin: 90, blockEndsAt: new Date(target + 90 * MIN) });

    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "segment.move" } });
    expect(audit).toMatchObject({ entity: "appointment_segment", entityId: groom.id, actorType: "STAFF", actorId: receptionId });
    expect(audit.before).toMatchObject({ startsAt: groom.startsAt, staffUserId: B, resourceId: null });
    expect(audit.after).toMatchObject({ appointmentId: booked.id, startsAt: iso(target), staffUserId: B, resourceId: null, override: false });
    const changed = (audit.after as { segments: { id: string }[] }).segments.map((s) => s.id).sort();
    expect(changed).toEqual([groom.id, kennel.id].sort());
    const auditJson = JSON.stringify([audit.before, audit.after]);
    expect(auditJson).not.toContain("Ana");
    expect(auditJson).not.toContain("+1305");

    expect(await ctx.prisma.outboxEvent.count({ where: { type: "appointment.changed", payload: { equals: { appointmentId: booked.id } } } })).toBe(1);
    const env: VisitEnvelope = await got;
    expect(env.event).toMatchObject({ type: "segment", appointmentId: booked.id, visitId: booked.pets[0]!.visitId });
    expect(env.staffIds).toContain(B);
  });

  it("ruling R22: a staff-only move (same times, another groomer) writes no appointment.changed; a time move writes one", async () => {
    const C = (await createStaff(ctx.prisma, f, { email: "groomer2@test.dev", role: "EMPLOYEE" })).id;
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: C, displayName: "Kim", skills: ["GROOMER"] } });
    await ctx.prisma.employeeService.create({ data: { staffUserId: C, serviceId: groomId } });
    await ctx.prisma.staffLocation.create({ data: { staffUserId: C, locationId: f.locationId } });
    await ctx.prisma.workingHours.create({
      data: { organizationId: f.orgId, staffUserId: C, locationId: f.locationId, weekday: 2, startTime: t("08:00"), endTime: t("17:00") },
    });
    const tok = await token();
    const booked = await book(tok);
    const groom = seg(booked, "GROOM");
    const changed = () => ctx.prisma.outboxEvent.count({ where: { type: "appointment.changed", payload: { equals: { appointmentId: booked.id } } } });

    const res = await move(groom.id, { startsAt: groom.startsAt, staffUserId: C }, tok);
    expect(res.status).toBe(200);
    expect(seg(res.body as StaffAppointmentView, "GROOM")).toMatchObject({ employeeId: C, startsAt: groom.startsAt });
    expect((res.body as StaffAppointmentView).estimatedReadyAt).toBe(booked.estimatedReadyAt);
    expect(await changed()).toBe(0);
    expect(await ctx.prisma.auditLog.count({ where: { action: "segment.move" } })).toBe(1);

    expect((await move(groom.id, { startsAt: iso(ms(groom.startsAt) + 30 * MIN) }, tok)).status).toBe(200);
    expect(await changed()).toBe(1);
  });

  it("onto a time the groomer is busy → 409 SLOT_TAKEN and nothing changes", async () => {
    const tok = await token();
    const booked = await book(tok);
    const groom = seg(booked, "GROOM");
    // Another appointment keeps Gus busy from 10 to 40 min after the GROOM's current end.
    const other = await createPetVisit(ctx.prisma, f);
    const end = ms(groom.endsAt);
    await ctx.prisma.appointmentSegment.create({
      data: {
        organizationId: f.orgId,
        appointmentId: other.appointmentId,
        petVisitId: other.id,
        stage: "GROOM",
        serviceId: groomId,
        staffUserId: B,
        startsAt: new Date(end + 10 * MIN),
        endsAt: new Date(end + 40 * MIN),
        blockEndsAt: new Date(end + 40 * MIN),
        durationMin: 30,
        priceCents: 5000,
      },
    });
    const res = await move(groom.id, { startsAt: iso(ms(groom.startsAt) + 30 * MIN) }, tok);
    expectProblem(res, 409, "SLOT_TAKEN");
    const row = await ctx.prisma.appointmentSegment.findUniqueOrThrow({ where: { id: groom.id } });
    expect(row.startsAt.toISOString()).toBe(groom.startsAt);
    expect(await ctx.prisma.auditLog.count({ where: { action: "segment.move" } })).toBe(0);
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "appointment.changed" } })).toBe(0);
  });

  it("to another employee without the groomer skill → 400 VALIDATION_FAILED (NOT_QUALIFIED); a KENNEL segment → 409 CONFLICT", async () => {
    const tok = await token();
    const booked = await book(tok);
    const groom = seg(booked, "GROOM");
    const res = await move(groom.id, { startsAt: groom.startsAt, staffUserId: A }, tok);
    expectProblem(res, 400, "VALIDATION_FAILED");
    expect(res.body.detail).toBe("NOT_QUALIFIED");
    expectProblem(await move(seg(booked, "KENNEL").id, { startsAt: seg(booked, "KENNEL").startsAt }, tok), 409, "CONFLICT");
  });

  it("EMPLOYEE → 403; unknown, another organization's segment or an unknown resource → 404; an unknown body key → 400", async () => {
    const tok = await token();
    const booked = await book(tok);
    const groom = seg(booked, "GROOM");
    const employee = await token("EMPLOYEE", B);
    expectProblem(await move(groom.id, { startsAt: groom.startsAt }, employee), 403, "FORBIDDEN");

    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const foreign = await bookSegment(ctx.prisma, other, { staffUserId: other.staffA, startsAt: "15:00", endsAt: "16:00" });
    for (const id of [foreign.id, randomUUID()]) expectProblem(await move(id, { startsAt: groom.startsAt }, tok), 404, "NOT_FOUND");
    expectProblem(await move(groom.id, { startsAt: groom.startsAt, resourceId: other.resource1 }, tok), 404, "NOT_FOUND");
    expectProblem(await move(groom.id, { startsAt: groom.startsAt, extra: 1 }, tok), 400, "VALIDATION_FAILED");
    expect(await ctx.prisma.auditLog.count({ where: { action: "segment.move" } })).toBe(0);
  });

  it("checked in: a started step → 409 CONFLICT; after the appointment's start a PENDING GROOM moves later (ETA follows) → 200; into the past → 409 SLOT_TAKEN", async () => {
    // "Now" is 08:02 on FROM (New York): book the 08:00 drop-off and check it in.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(wallTimeToUtc(FROM, "08:02", TZ));
    const tok = await token();
    const booked = await book(tok);
    const visitId = booked.pets[0]!.visitId;
    const checkIn = await request(server())
      .post(`/v1/staff/appointments/${booked.id}/check-in`)
      .set("Authorization", `Bearer ${tok}`)
      .send({ pets: [{ visitId }] });
    expect(checkIn.status).toBe(200);
    const bather = await token("EMPLOYEE", A);
    const started = await request(server())
      .post(`/v1/staff/visits/${visitId}/steps`)
      .set("Authorization", `Bearer ${bather}`)
      .send({ action: "START", stage: "BATH", clientRef: randomUUID() });
    expect(started.status).toBe(200);
    const bath = seg(booked, "BATH");
    expectProblem(await move(bath.id, { startsAt: iso(ms(bath.startsAt) + 15 * MIN) }, tok), 409, "CONFLICT");

    // 09:20: the appointment started at 08:00 (before now), GROOM is still PENDING.
    vi.setSystemTime(wallTimeToUtc(FROM, "09:20", TZ));
    const late = await token();
    const groom = seg(booked, "GROOM");
    const etaBefore = (await ctx.prisma.petVisit.findUniqueOrThrow({ where: { id: visitId } })).etaAt;
    const target = Date.parse(local("09:45"));
    expect(target).toBeGreaterThan(ms(groom.startsAt));
    const res = await move(groom.id, { startsAt: iso(target) }, late);
    expect(res.status).toBe(200);
    expect(seg(res.body as StaffAppointmentView, "GROOM").startsAt).toBe(iso(target));
    const visit = await ctx.prisma.petVisit.findUniqueOrThrow({ where: { id: visitId } });
    expect(visit.etaAt).not.toBeNull();
    expect(visit.etaAt!.getTime()).not.toBe(etaBefore?.getTime());
    expect(visit.etaAt!.getTime()).toBeGreaterThanOrEqual(target + 90 * MIN);
    expect((await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: booked.id } })).estimatedReadyAt?.toISOString()).toBe(iso(target + 90 * MIN));

    // 09:00 is before now rounded down to the grid (09:15).
    expectProblem(await move(groom.id, { startsAt: local("09:00") }, late), 409, "SLOT_TAKEN");
  });
});
