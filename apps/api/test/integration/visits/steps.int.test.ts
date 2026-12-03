import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstValueFrom, take, toArray, timeout } from "rxjs";
import { StaffVisitViewSchema, type LocationSettings } from "@grooming/contracts";
import { utcToWall } from "@grooming/datetime";
import { boardChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, FIXTURE_SETTINGS, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt } from "./visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

type Body = Record<string, unknown>;

describe("staff step writes and corrections", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  /** Bather B = f.staffA (BATH segment), groomer G = f.staffB (GROOM segment). */
  let B: string;
  let G: string;
  let bather: string;
  let groomer: string;
  let receptionId: string;
  let reception: string;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    groomId = await seedGroomService(ctx.prisma, f);
    B = f.staffA;
    G = f.staffB;
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: B, displayName: "Bea", skills: ["BATHER"] } });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: G, displayName: "Gus", skills: ["GROOMER"] } });
    bather = await staffToken(ctx.app, { sub: B, org: f.orgId, role: "EMPLOYEE" });
    groomer = await staffToken(ctx.app, { sub: G, org: f.orgId, role: "EMPLOYEE" });
    receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
  });

  afterEach(async () => {
    await ctx?.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  const step = (visitId: string, body: Body, token: string) =>
    http().post(`/v1/staff/visits/${visitId}/steps`).set("Authorization", `Bearer ${token}`).send(body);
  const correct = (visitId: string, stage: string, body: Body, token: string) =>
    http().patch(`/v1/staff/visits/${visitId}/steps/${stage}`).set("Authorization", `Bearer ${token}`).send(body);
  const setSettings = (patch: Partial<LocationSettings>) =>
    ctx.prisma.location.update({ where: { id: f.locationId }, data: { settings: { ...FIXTURE_SETTINGS, ...patch } } });
  const stepRow = (visitId: string, stage: "RECEIVED" | "BATH" | "GROOM" | "READY") =>
    ctx.prisma.visitStep.findFirstOrThrow({ where: { petVisitId: visitId, stage } });
  const visitRow = (id: string) => ctx.prisma.petVisit.findUniqueOrThrow({ where: { id } });
  const stepAudits = () => ctx.prisma.auditLog.findMany({ where: { action: { startsWith: "visit_step." } }, orderBy: { at: "asc" } });

  /** Today's one-pet appointment (BATH by B, GROOM by G), checked in through the API by reception. */
  async function checkedIn(staff?: [string, string]): Promise<{ appointmentId: string; visitId: string; start: number }> {
    const { appointmentId, visitIds, start } = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], staff ? { staff } : {});
    const visitId = visitIds[0]!;
    const res = await http()
      .post(`/v1/staff/appointments/${appointmentId}/check-in`)
      .set("Authorization", `Bearer ${reception}`)
      .send({ pets: [{ visitId }] });
    expect(res.status).toBe(200);
    return { appointmentId, visitId, start };
  }

  async function freshStaff(): Promise<[string, string]> {
    const a = await createStaff(ctx.prisma, f, { email: `bather2@test.dev`, role: "EMPLOYEE" });
    const b = await createStaff(ctx.prisma, f, { email: `groomer2@test.dev`, role: "EMPLOYEE" });
    return [a.id, b.id];
  }

  /** Moves the check-in (appointment `checked_in_at` and the RECEIVED step) `ms` into the past. */
  async function backdateCheckIn(appointmentId: string, visitId: string, ms: number): Promise<Date> {
    const appt = await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } });
    const at = new Date(appt.checkedInAt!.getTime() - ms);
    await ctx.prisma.appointment.update({ where: { id: appointmentId }, data: { checkedInAt: at } });
    await ctx.prisma.visitStep.updateMany({ where: { petVisitId: visitId, stage: "RECEIVED" }, data: { startedAt: at, finishedAt: at } });
    return at;
  }

  async function photo(visitId: string, opts: { kind?: "AFTER" | "BEFORE"; status?: "READY" | "PENDING"; petId?: string } = {}): Promise<string> {
    const id = randomUUID();
    const petId = opts.petId ?? f.petId;
    await ctx.prisma.media.create({
      data: {
        id,
        organizationId: f.orgId,
        kind: opts.kind ?? "AFTER",
        objectKey: `org/${f.orgId}/pets/${petId}/${id}`,
        contentType: "image/jpeg",
        bytes: 1000,
        petId,
        visitId,
        uploadedByType: "STAFF",
        uploadedById: receptionId,
        status: opts.status ?? "READY",
      },
    });
    return id;
  }

  const expect409 = (res: request.Response, code: string) => {
    expect(res.status).toBe(409);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body.code).toBe(code);
  };

  it("B starts BATH (step and visit IN_PROGRESS), G starts GROOM (BATH DONE at GROOM's start)", async () => {
    const { visitId } = await checkedIn();
    const ref = randomUUID();
    const r1 = await step(visitId, { action: "START", stage: "BATH", clientRef: ref }, bather);
    expect(r1.status).toBe(200);
    expect(StaffVisitViewSchema.strict().parse(r1.body)).toEqual(r1.body);
    expect(r1.body.status).toBe("IN_PROGRESS");
    const bathView = r1.body.steps.find((s: Body) => s.stage === "BATH");
    expect(bathView).toMatchObject({ status: "IN_PROGRESS", performedBy: { id: B, displayName: "Bea" }, finishedAt: null });
    const bath = await stepRow(visitId, "BATH");
    expect(bath).toMatchObject({ status: "IN_PROGRESS", performedByStaffId: B, recordedByStaffId: B, clientRef: ref });
    expect((await visitRow(visitId)).status).toBe("IN_PROGRESS");

    const r2 = await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer);
    expect(r2.status).toBe(200);
    const bathDone = await stepRow(visitId, "BATH");
    const groom = await stepRow(visitId, "GROOM");
    expect(bathDone.status).toBe("DONE");
    expect(groom).toMatchObject({ status: "IN_PROGRESS", performedByStaffId: G });
    expect(bathDone.finishedAt?.getTime()).toBe(groom.startedAt?.getTime());
    expect(await stepAudits()).toHaveLength(0);
  });

  it("on-behalf marking is audited; the same clientRef again → 200 with the identical view, one visit_write row, no new audit rows", async () => {
    const { visitId } = await checkedIn();
    const ref = randomUUID();
    const first = await step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: ref }, reception);
    expect(first.status).toBe(200);
    const bath = await stepRow(visitId, "BATH");
    expect(bath).toMatchObject({ performedByStaffId: B, recordedByStaffId: receptionId });
    const audits = await stepAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "visit_step.on_behalf", actorType: "STAFF", actorId: receptionId, entity: "visit_step", entityId: bath.id });
    expect(audits[0]?.after).toMatchObject({ visitId, stage: "BATH", action: "START", status: "IN_PROGRESS", performedBy: B, recordedBy: receptionId });
    expect(JSON.stringify(audits[0]?.after)).not.toMatch(/Ana|Bea|phone/);

    const again = await step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: ref }, reception);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await ctx.prisma.visitWrite.count({ where: { clientRef: ref } })).toBe(1);
    expect(await stepAudits()).toHaveLength(1);
  });

  it("Review Focus 1: reception marks START BATH for B, then B's queued START BATH (new clientRef) → 409 STEP_CONFLICT, nothing changed; B's replay of the accepted ref → 200", async () => {
    const { visitId } = await checkedIn();
    const recRef = randomUUID();
    expect((await step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: recRef }, reception)).status).toBe(200);
    const before = await stepRow(visitId, "BATH");

    const queued = await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID(), occurredAt: new Date(Date.now() - 60_000).toISOString() }, bather);
    expect409(queued, "STEP_CONFLICT");
    const after = await stepRow(visitId, "BATH");
    expect(after).toEqual(before);
    expect(await ctx.prisma.visitWrite.count()).toBe(1);

    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: recRef }, bather)).status).toBe(200);
  });

  it("a clientRef already accepted on another visit → 409 STEP_CONFLICT, nothing written on this visit", async () => {
    const a = await checkedIn();
    const b = await checkedIn(await freshStaff());
    const ref = randomUUID();
    expect((await step(a.visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: ref }, reception)).status).toBe(200);
    const before = await stepRow(b.visitId, "BATH");
    expect409(await step(b.visitId, { action: "START", stage: "BATH", clientRef: ref }, reception), "STEP_CONFLICT");
    expect(await stepRow(b.visitId, "BATH")).toEqual(before);
    expect((await visitRow(b.visitId)).status).toBe("RECEIVED");
    expect(await ctx.prisma.visitWrite.count()).toBe(1);
    // The same ref on its own visit still replays.
    expect((await step(a.visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: ref }, reception)).status).toBe(200);
  });

  it("Review Focus 2: concurrent START BATH → one 200, one 409 STEP_CONFLICT, one IN_PROGRESS row; concurrent READY → one 200, one visit.ready row", async () => {
    const { visitId } = await checkedIn();
    const starts = await Promise.all([
      step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather),
      step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: randomUUID() }, reception),
    ]);
    expect(starts.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(starts.find((r) => r.status === 409)?.body.code).toBe("STEP_CONFLICT");
    expect(await ctx.prisma.visitStep.count({ where: { petVisitId: visitId, status: "IN_PROGRESS" } })).toBe(1);
    expect(await ctx.prisma.visitWrite.count()).toBe(1);

    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    await photo(visitId);
    const readies = await Promise.all([
      step(visitId, { action: "READY", clientRef: randomUUID() }, groomer),
      step(visitId, { action: "READY", clientRef: randomUUID() }, reception),
    ]);
    expect(readies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(readies.find((r) => r.status === 409)?.body.code).toBe("STEP_CONFLICT");
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "visit.ready" } })).toBe(1);
    expect(await ctx.prisma.visitReport.count({ where: { petVisitId: visitId } })).toBe(1);
  });

  it("START GROOM while BATH is PENDING → 409 STEP_ORDER", async () => {
    const { visitId } = await checkedIn();
    expect409(await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer), "STEP_ORDER");
    expect(await ctx.prisma.visitWrite.count()).toBe(0);
  });

  it("READY needs a READY AFTER photo of this visit; with one: visit READY, ready_at, report_published_at, visit_report.published_at and one visit.ready row", async () => {
    const { visitId } = await checkedIn();
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect409(await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer), "AFTER_PHOTO_REQUIRED");
    await photo(visitId, { status: "PENDING" });
    await photo(visitId, { kind: "BEFORE" });
    expect409(await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer), "AFTER_PHOTO_REQUIRED");
    expect((await stepRow(visitId, "GROOM")).status).toBe("IN_PROGRESS");

    await photo(visitId);
    const res = await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("READY");
    const v = await visitRow(visitId);
    const ready = await stepRow(visitId, "READY");
    expect(v.status).toBe("READY");
    expect(ready).toMatchObject({ status: "DONE", performedByStaffId: G });
    expect(v.readyAt?.getTime()).toBe(ready.finishedAt?.getTime());
    expect(v.reportPublishedAt?.getTime()).toBe(ready.finishedAt?.getTime());
    expect(res.body.readyAt).toBe(v.readyAt?.toISOString());
    const report = await ctx.prisma.visitReport.findUniqueOrThrow({ where: { petVisitId: visitId } });
    expect(report.publishedAt?.getTime()).toBe(ready.finishedAt?.getTime());
    expect((await stepRow(visitId, "GROOM")).status).toBe("DONE");
    const outbox = await ctx.prisma.outboxEvent.findMany({ where: { type: "visit.ready" } });
    expect(outbox.map((o) => o.payload)).toEqual([{ visitId }]);
  });

  it("requireAfterPhoto false → READY without a photo is 200; then any step on the READY visit → 409 STEP_CONFLICT, while a replayed accepted ref → 200", async () => {
    await setSettings({ requireAfterPhoto: false });
    const { visitId } = await checkedIn();
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "SKIP", stage: "GROOM", reason: "Owner is early", clientRef: randomUUID() }, reception)).status).toBe(200);
    const readyRef = randomUUID();
    const res = await step(visitId, { action: "READY", clientRef: readyRef }, reception);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("READY");

    expect409(await step(visitId, { action: "SKIP", stage: "BATH", reason: "late", clientRef: randomUUID() }, reception), "STEP_CONFLICT");
    expect409(await step(visitId, { action: "READY", clientRef: randomUUID() }, reception), "STEP_CONFLICT");
    const replay = await step(visitId, { action: "READY", clientRef: readyRef }, reception);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(res.body);
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "visit.ready" } })).toBe(1);
  });

  it("Review Focus 4: an AFTER photo of another visit of the same pet does not count → 409 AFTER_PHOTO_REQUIRED", async () => {
    const { visitId } = await checkedIn();
    const other = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { dayOffset: 1 });
    await photo(other.visitIds[0]!);
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect409(await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer), "AFTER_PHOTO_REQUIRED");
  });

  it("SKIP without reason → 400; SKIP GROOM with a reason → SKIPPED, skip_reason stored, audit visit_step.skip", async () => {
    const { visitId } = await checkedIn();
    const bad = await step(visitId, { action: "SKIP", stage: "GROOM", clientRef: randomUUID() }, reception);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_FAILED");

    const res = await step(visitId, { action: "SKIP", stage: "GROOM", reason: "Owner declined", clientRef: randomUUID() }, reception);
    expect(res.status).toBe(200);
    expect(res.body.steps.find((s: Body) => s.stage === "GROOM")).toMatchObject({ status: "SKIPPED", skipReason: "Owner declined" });
    const groom = await stepRow(visitId, "GROOM");
    expect(groom).toMatchObject({ status: "SKIPPED", skipReason: "Owner declined", performedByStaffId: receptionId, recordedByStaffId: receptionId });
    const audits = await stepAudits();
    expect(audits.map((a) => a.action)).toEqual(["visit_step.skip"]);
    expect(audits[0]).toMatchObject({ actorId: receptionId, entity: "visit_step", entityId: groom.id });
    expect(audits[0]?.after).toMatchObject({ visitId, stage: "GROOM", status: "SKIPPED", reason: "Owner declined" });
  });

  it("performedBy rules: EMPLOYEE naming someone else → 403; reception naming staff without a segment or an inactive one → 400; EMPLOYEE without a segment → 404", async () => {
    const { visitId } = await checkedIn();
    const forbidden = await step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: randomUUID() }, groomer);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN");

    const outsider = await createStaff(ctx.prisma, f, { email: "out@test.dev", role: "EMPLOYEE" });
    const noSeg = await step(visitId, { action: "START", stage: "BATH", performedBy: outsider.id, clientRef: randomUUID() }, reception);
    expect(noSeg.status).toBe(400);
    expect(noSeg.body.code).toBe("VALIDATION_FAILED");

    await ctx.prisma.staffUser.update({ where: { id: B }, data: { active: false } });
    const inactive = await step(visitId, { action: "START", stage: "BATH", performedBy: B, clientRef: randomUUID() }, reception);
    expect(inactive.status).toBe(400);
    expect(inactive.body.code).toBe("VALIDATION_FAILED");
    await ctx.prisma.staffUser.update({ where: { id: B }, data: { active: true } });

    const outsiderToken = await staffToken(ctx.app, { sub: outsider.id, org: f.orgId, role: "EMPLOYEE" });
    const hidden = await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, outsiderToken);
    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe("NOT_FOUND");
    expect(await ctx.prisma.visitWrite.count()).toBe(0);
  });

  it("another organization's visit → 404 NOT_FOUND on both routes", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const appt = await ctx.prisma.appointment.create({
      data: { organizationId: other.orgId, locationId: other.locationId, customerId: other.customerId, status: "IN_SHOP", source: "RECEPTION", bookingMode: "WAIT", checkedInAt: new Date() },
    });
    const visit = await ctx.prisma.petVisit.create({
      data: { organizationId: other.orgId, appointmentId: appt.id, petId: other.petId, position: 0, status: "IN_PROGRESS", sizeClassAtBooking: "M", coatTypeAtBooking: "CURLY", priceCentsQuoted: 0 },
    });
    await ctx.prisma.visitStep.createMany({
      data: [
        { organizationId: other.orgId, petVisitId: visit.id, stage: "RECEIVED", sort: 0, status: "DONE", startedAt: new Date(), finishedAt: new Date() },
        { organizationId: other.orgId, petVisitId: visit.id, stage: "BATH", sort: 1, status: "IN_PROGRESS", startedAt: new Date() },
        { organizationId: other.orgId, petVisitId: visit.id, stage: "READY", sort: 2, status: "PENDING" },
      ],
    });
    const owner = await createStaff(ctx.prisma, f, { email: "owner@test.dev", role: "OWNER" });
    const ownerToken = await staffToken(ctx.app, { sub: owner.id, org: f.orgId, role: "OWNER" });
    const post = await step(visit.id, { action: "SKIP", stage: "BATH", reason: "x", clientRef: randomUUID() }, ownerToken);
    expect(post.status).toBe(404);
    expect(post.body.code).toBe("NOT_FOUND");
    const patch = await correct(visit.id, "BATH", { startedAt: new Date(Date.now() - MIN).toISOString() }, ownerToken);
    expect(patch.status).toBe(404);
    expect(patch.body.code).toBe("NOT_FOUND");
    expect((await ctx.prisma.visitStep.findFirstOrThrow({ where: { petVisitId: visit.id, stage: "BATH" } })).status).toBe("IN_PROGRESS");
  });

  it("occurredAt 13 h ago → stored as now; occurredAt before checked_in_at → stored as checked_in_at", async () => {
    const a = await checkedIn();
    const t0 = Date.now();
    expect((await step(a.visitId, { action: "START", stage: "BATH", clientRef: randomUUID(), occurredAt: new Date(t0 - 13 * HOUR).toISOString() }, bather)).status).toBe(200);
    const t1 = Date.now();
    const stored = (await stepRow(a.visitId, "BATH")).startedAt!.getTime();
    expect(stored).toBeGreaterThanOrEqual(t0);
    expect(stored).toBeLessThanOrEqual(t1);

    // A second appointment today (other staff, so segments do not overlap). Its RECEIVED step is moved
    // earlier than checked_in_at, so only the check-in time bounds the write.
    const b = await checkedIn(await freshStaff());
    const appt = await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: b.appointmentId } });
    await ctx.prisma.visitStep.updateMany({ where: { petVisitId: b.visitId, stage: "RECEIVED" }, data: { startedAt: new Date(t0 - 3 * HOUR), finishedAt: new Date(t0 - 3 * HOUR) } });
    const res = await step(b.visitId, { action: "SKIP", stage: "BATH", reason: "Already clean", clientRef: randomUUID(), occurredAt: new Date(t0 - 2 * HOUR).toISOString() }, reception);
    expect(res.status).toBe(200);
    expect((await stepRow(b.visitId, "BATH")).finishedAt?.getTime()).toBe(appt.checkedInAt?.getTime());
  });

  it("ETA notice: a START moving the ETA 40 min past the baseline → one visit.eta_changed row and a new baseline; another 40-min move within the hour → no new row", async () => {
    const { visitId } = await checkedIn();
    const v0 = await visitRow(visitId);
    expect(v0.etaNotifiedAt).toBeNull();
    const forced = new Date(v0.etaAt!.getTime() - 40 * MIN);
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { etaNotifiedEta: forced } });

    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    const v1 = await visitRow(visitId);
    expect(v1.etaNotifiedEta?.getTime()).toBe(v1.etaAt?.getTime());
    expect(v1.etaNotifiedAt).not.toBeNull();
    const rows = await ctx.prisma.outboxEvent.findMany({ where: { type: "visit.eta_changed" } });
    expect(rows.map((r) => r.payload)).toEqual([{ visitId }]);

    const forcedAgain = new Date(v1.etaAt!.getTime() - 40 * MIN);
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { etaNotifiedEta: forcedAgain } });
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    const v2 = await visitRow(visitId);
    expect(await ctx.prisma.outboxEvent.count({ where: { type: "visit.eta_changed" } })).toBe(1);
    expect(v2.etaNotifiedEta?.getTime()).toBe(forcedAgain.getTime());
    expect(v2.etaNotifiedAt?.getTime()).toBe(v1.etaNotifiedAt?.getTime());
  });

  describe("PATCH /v1/staff/visits/:id/steps/:stage", () => {
    async function bathDone(): Promise<{ appointmentId: string; visitId: string; checkedInAt: Date }> {
      const { appointmentId, visitId } = await checkedIn();
      const checkedInAt = await backdateCheckIn(appointmentId, visitId, HOUR);
      const start = new Date(Date.now() - 30 * MIN).toISOString();
      expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID(), occurredAt: start }, bather)).status).toBe(200);
      expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
      return { appointmentId, visitId, checkedInAt };
    }

    it("reception moves BATH startedAt 5 min earlier → 200, audit visit_step.correct with before/after, ETA recomputed", async () => {
      const { visitId } = await bathDone();
      const bath = await stepRow(visitId, "BATH");
      const earlier = new Date(bath.startedAt!.getTime() - 5 * MIN);
      const res = await correct(visitId, "BATH", { startedAt: earlier.toISOString(), performedBy: G }, reception);
      expect(res.status).toBe(200);
      expect(StaffVisitViewSchema.strict().parse(res.body)).toEqual(res.body);
      const after = await stepRow(visitId, "BATH");
      expect(after.startedAt?.getTime()).toBe(earlier.getTime());
      expect(after.finishedAt?.getTime()).toBe(bath.finishedAt?.getTime());
      expect(after.performedByStaffId).toBe(G);
      const audits = await ctx.prisma.auditLog.findMany({ where: { action: "visit_step.correct" } });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: receptionId, entity: "visit_step", entityId: bath.id });
      expect(audits[0]?.before).toMatchObject({ startedAt: bath.startedAt?.toISOString(), finishedAt: bath.finishedAt?.toISOString(), performedBy: B });
      expect(audits[0]?.after).toMatchObject({ visitId, stage: "BATH", startedAt: earlier.toISOString(), finishedAt: bath.finishedAt?.toISOString(), performedBy: G });
      expect((await visitRow(visitId)).etaAt).not.toBeNull();
    });

    it("a time before checked_in_at or after now + 2 min → 400 OUT_OF_RANGE; finishedAt before startedAt → 400 INVALID_TIMELINE; nothing changed", async () => {
      const { visitId, checkedInAt } = await bathDone();
      const bath = await stepRow(visitId, "BATH");
      const early = await correct(visitId, "BATH", { startedAt: new Date(checkedInAt.getTime() - MIN).toISOString() }, reception);
      expect(early.status).toBe(400);
      expect(early.body).toMatchObject({ code: "VALIDATION_FAILED", detail: "OUT_OF_RANGE" });
      const future = await correct(visitId, "BATH", { finishedAt: new Date(Date.now() + 10 * MIN).toISOString() }, reception);
      expect(future.status).toBe(400);
      expect(future.body).toMatchObject({ code: "VALIDATION_FAILED", detail: "OUT_OF_RANGE" });
      const inverted = await correct(visitId, "BATH", { finishedAt: new Date(bath.startedAt!.getTime() - MIN).toISOString() }, reception);
      expect(inverted.status).toBe(400);
      expect(inverted.body).toMatchObject({ code: "VALIDATION_FAILED", detail: "INVALID_TIMELINE" });
      expect(await stepRow(visitId, "BATH")).toEqual(bath);
      expect(await ctx.prisma.auditLog.count({ where: { action: "visit_step.correct" } })).toBe(0);
    });

    it("follows the report lock: 24 h + 1 min after report publish → 409 REPORT_LOCKED, nothing changed; just before 24 h → 200", async () => {
      const { visitId } = await bathDone();
      const bath = await stepRow(visitId, "BATH");
      const t = new Date(bath.startedAt!.getTime() - MIN).toISOString();
      await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { reportPublishedAt: new Date(Date.now() - 24 * HOUR - MIN) } });
      expect409(await correct(visitId, "BATH", { startedAt: t }, reception), "REPORT_LOCKED");
      expect(await stepRow(visitId, "BATH")).toEqual(bath);
      expect(await ctx.prisma.auditLog.count({ where: { action: "visit_step.correct" } })).toBe(0);

      await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { reportPublishedAt: new Date(Date.now() - 24 * HOUR + 5 * MIN) } });
      expect((await correct(visitId, "BATH", { startedAt: t }, reception)).status).toBe(200);
    });

    it("EMPLOYEE → 403; stage RECEIVED → 400; a PENDING step → 409 STEP_CONFLICT; an empty body → 400", async () => {
      const { visitId } = await bathDone();
      const t = new Date(Date.now() - 10 * MIN).toISOString();
      expect((await correct(visitId, "BATH", { startedAt: t }, bather)).status).toBe(403);
      const rec = await correct(visitId, "RECEIVED", { startedAt: t }, reception);
      expect(rec.status).toBe(400);
      expect(rec.body.code).toBe("VALIDATION_FAILED");
      expect409(await correct(visitId, "READY", { startedAt: t }, reception), "STEP_CONFLICT");
      expect((await correct(visitId, "BATH", {}, reception)).status).toBe(400);
    });
  });

  it("a subscriber on boardChannel receives the step events (touched step and its status)", async () => {
    const { appointmentId, visitId, start } = await checkedIn();
    const ch = boardChannel(f.orgId, f.locationId, utcToWall(start, "America/New_York").date);
    const rt = ctx.app.get(RealtimeService);
    const got = firstValueFrom(rt.stream(ch).pipe(take(2), toArray(), timeout(5000)));
    const t = Date.now();
    while (Number(((await ctx.redis.pubsub("NUMSUB", ch)) as unknown[])[1]) < 1) {
      if (Date.now() - t > 2000) throw new Error("SUBSCRIBE did not land");
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "SKIP", stage: "GROOM", reason: "Owner declined", clientRef: randomUUID() }, reception)).status).toBe(200);
    const events: VisitEnvelope[] = await got;
    expect(events.map((e) => e.event)).toMatchObject([
      { type: "visit", appointmentId, visitId, step: "BATH", stepStatus: "IN_PROGRESS", status: "IN_PROGRESS" },
      { type: "visit", appointmentId, visitId, step: "GROOM", stepStatus: "SKIPPED", status: "IN_PROGRESS" },
    ]);
  });
});
