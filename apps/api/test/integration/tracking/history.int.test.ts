import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PetHistorySchema } from "@grooming/contracts";
import { localDayBoundsUtc, todayIn } from "@grooming/datetime";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { customerToken, staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt } from "../visits/visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

describe("owner pet history", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  let customer: string;
  let reception: string;
  let anchor: number;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    groomId = await seedGroomService(ctx.prisma, f);
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: f.staffA, displayName: "Bea", skills: ["BATHER"] } });
    customer = await customerToken(ctx.app, { sub: f.customerId, org: f.orgId });
    const receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
    anchor = localDayBoundsUtc(todayIn(TZ, Date.now()), TZ).start + HOUR;
  });

  afterEach(async () => {
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const history = (petId: string, token: string = customer) => request(server()).get(`/v1/me/pets/${petId}/history`).set(auth(token));

  async function photo(visitId: string, petId: string = f.petId): Promise<string> {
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
        uploadedById: f.staffA,
        status: "READY",
      },
    });
    return id;
  }

  /** A finished visit `daysAgo` days back: COMPLETED / PICKED_UP, all steps DONE by Bea, a report (published or not), final price. */
  async function pastVisit(daysAgo: number, published: boolean, petId: string = f.petId): Promise<{ appointmentId: string; visitId: string; start: number }> {
    const s = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId }], { startAt: anchor, dayOffset: -daysAgo });
    const visitId = s.visitIds[0]!;
    const at = new Date(s.start + 3 * HOUR);
    await ctx.prisma.appointment.update({ where: { id: s.appointmentId }, data: { status: "COMPLETED", checkedInAt: new Date(s.start), completedAt: at } });
    await ctx.prisma.petVisit.update({
      where: { id: visitId },
      data: { status: "PICKED_UP", readyAt: at, pickedUpAt: at, priceCentsFinal: 9000, reportPublishedAt: published ? at : null },
    });
    await ctx.prisma.visitStep.createMany({
      data: (["RECEIVED", "BATH", "GROOM", "READY"] as const).map((stage, sort) => ({
        organizationId: f.orgId,
        petVisitId: visitId,
        stage,
        sort,
        status: "DONE" as const,
        startedAt: new Date(s.start + sort * HOUR),
        finishedAt: new Date(s.start + (sort + 1) * HOUR),
        performedByStaffId: f.staffA,
        recordedByStaffId: f.staffA,
      })),
    });
    await ctx.prisma.visitReport.create({
      data: { petVisitId: visitId, organizationId: f.orgId, summaryNote: `Visit ${daysAgo}`, nextVisitWeeks: 6, publishedAt: published ? at : null },
    });
    return { appointmentId: s.appointmentId, visitId, start: s.start };
  }

  it("lists visits newest first with the report only on published ones; in-progress visits without report; future and cancelled visits left out", async () => {
    const old = await pastVisit(14, true);
    const recent = await pastVisit(7, false);
    const afterOld = await photo(old.visitId);
    // Today, checked in (in progress).
    const today = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor });
    const checkIn = await request(server())
      .post(`/v1/staff/appointments/${today.appointmentId}/check-in`)
      .set(auth(reception))
      .send({ pets: [{ visitId: today.visitIds[0] }] });
    expect(checkIn.status).toBe(200);
    // A future booking and a cancelled one: not history.
    await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, dayOffset: 3 });
    await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, dayOffset: -3, status: "CANCELLED" });

    const res = await history(f.petId);
    expect(res.status).toBe(200);
    const list = PetHistorySchema.parse(res.body);
    expect(list.map((v) => v.visitId)).toEqual([today.visitIds[0], recent.visitId, old.visitId]);
    expect(list.map((v) => v.date)).toEqual([new Date(today.start).toISOString(), new Date(recent.start).toISOString(), new Date(old.start).toISOString()]);
    const [now, r, o] = list;
    // No final price yet: the quoted price (9500) is shown.
    expect(now).toMatchObject({ status: "RECEIVED", report: null, priceCentsFinal: 9500 });
    expect(now!.steps[0]).toMatchObject({ stage: "RECEIVED", status: "DONE", by: "Staff" });
    expect(r).toMatchObject({ appointmentId: recent.appointmentId, status: "PICKED_UP", report: null, priceCentsFinal: 9000 });
    expect(o!.report).toMatchObject({ summaryNote: "Visit 14", nextVisitWeeks: 6, observations: [], media: [{ id: afterOld, kind: "AFTER" }] });
    expect(o!.services).toEqual([
      { en: "Bath", es: "Baño" },
      { en: "Groom", es: "Corte" },
    ]);
    expect(o!.steps.map((s) => s.by)).toEqual(["Bea", "Bea", "Bea", "Bea"]);
    expect(JSON.stringify(res.body)).not.toContain("a@test.dev");
  });

  it("another customer's pet, an unknown pet and a removed pet are 404", async () => {
    const other = await ctx.prisma.customer.create({
      data: { organizationId: f.orgId, phoneE164: "+13055550111", name: "Bob", locale: "en", createdVia: "ONLINE" },
    });
    const rex = await ctx.prisma.pet.create({
      data: { organizationId: f.orgId, customerId: other.id, name: "Rex", species: "DOG", breed: "Pug", sizeClass: "M", coatType: "SMOOTH" },
    });
    await pastVisit(7, true, rex.id);
    expect((await history(rex.id)).status).toBe(404);
    expect((await history(randomUUID())).status).toBe(404);
    expect((await history("not-a-uuid")).status).toBe(400);
    expect((await request(server()).get(`/v1/me/pets/${f.petId}/history`)).status).toBe(401);
    await ctx.prisma.pet.update({ where: { id: f.petId }, data: { deletedAt: new Date() } });
    expect((await history(f.petId)).status).toBe(404);
  });

  it("customer media URL: AFTER of a published report 200; AFTER of an unpublished visit 404", async () => {
    const published = await pastVisit(14, true);
    const unpublished = await pastVisit(7, false);
    const okPhoto = await photo(published.visitId);
    const hiddenPhoto = await photo(unpublished.visitId);
    const ok = await request(server()).get(`/v1/media/${okPhoto}/url`).set(auth(customer));
    expect(ok.status).toBe(200);
    expect(ok.body.url).toContain(okPhoto);
    expect((await request(server()).get(`/v1/media/${hiddenPhoto}/url`).set(auth(customer))).status).toBe(404);
  });
});
