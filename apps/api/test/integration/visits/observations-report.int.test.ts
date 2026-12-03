import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MyVisitSchema, ObservationViewSchema, type MyVisit, ReportViewSchema, StaffVisitDetailSchema } from "@grooming/contracts";
import { addDays, localDayBoundsUtc, todayIn, utcToWall } from "@grooming/datetime";
import { Encryptor } from "../../../src/auth/crypto/encryption.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt } from "./visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

type Body = Record<string, unknown>;

describe("observations, report edits, staff visit detail, my-visits", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  /** Bather B = f.staffA (BATH segments), groomer G = f.staffB (GROOM segments). */
  let B: string;
  let G: string;
  let bather: string;
  let groomer: string;
  let receptionId: string;
  let reception: string;
  let pet2: string;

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
    pet2 = (
      await ctx.prisma.pet.create({
        data: { organizationId: f.orgId, customerId: f.customerId, name: "Luna", species: "DOG", breed: "Beagle", sizeClass: "M", coatType: "SMOOTH" },
      })
    ).id;
  });

  afterEach(async () => {
    await ctx?.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const observe = (visitId: string, body: Body, token: string) =>
    http().post(`/v1/staff/visits/${visitId}/observations`).set(auth(token)).send(body);
  const patchReport = (visitId: string, body: Body, token: string) =>
    http().patch(`/v1/staff/visits/${visitId}/report`).set(auth(token)).send(body);
  const detail = (visitId: string, token: string) => http().get(`/v1/staff/visits/${visitId}`).set(auth(token));
  const myVisits = (token: string, date?: string) =>
    http()
      .get(`/v1/staff/my-visits${date ? `?date=${date}` : ""}`)
      .set(auth(token));
  const step = (visitId: string, body: Body, token: string) =>
    http().post(`/v1/staff/visits/${visitId}/steps`).set(auth(token)).send(body);

  /** Today's appointment for `pets` (BATH by B, GROOM by G), checked in by reception. */
  async function checkedIn(
    pets: { petId: string }[] = [{ petId: f.petId }],
    checkIn: Body[] = [],
    startAt?: number,
  ): Promise<{ appointmentId: string; visitIds: string[]; start: number }> {
    const s = await seedTodayAppt(ctx.prisma, f, groomId, pets, startAt === undefined ? {} : { startAt });
    const res = await http()
      .post(`/v1/staff/appointments/${s.appointmentId}/check-in`)
      .set(auth(reception))
      .send({ pets: s.visitIds.map((visitId, i) => ({ visitId, ...(checkIn[i] ?? {}) })) });
    expect(res.status).toBe(200);
    return s;
  }

  async function photo(visitId: string | null, opts: { kind?: "AFTER" | "BEFORE" | "STEP" | "PET_PHOTO"; petId?: string; status?: "READY" | "PENDING" } = {}): Promise<string> {
    const id = randomUUID();
    const petId = opts.petId ?? f.petId;
    await ctx.prisma.media.create({
      data: {
        id,
        organizationId: f.orgId,
        kind: opts.kind ?? "STEP",
        objectKey: `org/${f.orgId}/pets/${petId}/${id}`,
        contentType: "image/jpeg",
        bytes: 1000,
        petId,
        visitId,
        uploadedByType: "STAFF",
        uploadedById: G,
        status: opts.status ?? "READY",
      },
    });
    return id;
  }

  /** Through the API: AFTER photo, START BATH (B), START GROOM (G), READY (G). */
  async function toReady(visitId: string): Promise<void> {
    await photo(visitId, { kind: "AFTER" });
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect((await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer)).status).toBe(200);
  }

  /** Moves both publish times (`pet_visit.report_published_at`, `visit_report.published_at`) to `at`. */
  async function setPublishedAt(visitId: string, at: Date): Promise<void> {
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { reportPublishedAt: at } });
    await ctx.prisma.visitReport.update({ where: { petVisitId: visitId }, data: { publishedAt: at } });
  }

  /** A visit of another organization (IN_PROGRESS, steps, a report). */
  async function otherOrgVisit(): Promise<{ visitId: string; other: Fixture }> {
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
        { organizationId: other.orgId, petVisitId: visit.id, stage: "READY", sort: 1, status: "PENDING" },
      ],
    });
    await ctx.prisma.visitReport.create({ data: { petVisitId: visit.id, organizationId: other.orgId, summaryNote: "theirs" } });
    return { visitId: visit.id, other };
  }

  /** Two new EMPLOYEE users, for a second appointment that overlaps the first in time. */
  async function freshPair(): Promise<[string, string]> {
    const a = await createStaff(ctx.prisma, f, { email: `x${randomUUID()}@test.dev`, role: "EMPLOYEE" });
    const b = await createStaff(ctx.prisma, f, { email: `y${randomUUID()}@test.dev`, role: "EMPLOYEE" });
    return [a.id, b.id];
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

  // ---------------------------------------------------------------- observations

  describe("POST /staff/visits/:id/observations", () => {
    it("with a READY STEP photo of the visit → 201; the same clientRef → 200 with the same row, nothing new", async () => {
      const { visitIds } = await checkedIn();
      const visitId = visitIds[0]!;
      const mediaId = await photo(visitId, { kind: "STEP" });
      const ref = randomUUID();
      const r1 = await observe(visitId, { kind: "MATTING", severity: "MEDIUM", note: "  behind the ears ", mediaId, clientRef: ref }, groomer);
      expect(r1.status).toBe(201);
      expect(ObservationViewSchema.strict().parse(r1.body)).toEqual(r1.body);
      expect(r1.body).toMatchObject({ kind: "MATTING", severity: "MEDIUM", note: "behind the ears", mediaId, recordedBy: { id: G, displayName: "Gus" } });
      const row = await ctx.prisma.visitObservation.findUniqueOrThrow({ where: { id: r1.body.id } });
      expect(row).toMatchObject({ petVisitId: visitId, organizationId: f.orgId, recordedByStaffId: G, clientRef: ref });

      const r2 = await observe(visitId, { kind: "FLEAS", severity: "HIGH", clientRef: ref }, groomer);
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual(r1.body);
      expect(await ctx.prisma.visitObservation.count()).toBe(1);
    });

    it("reception without an employee profile is shown as \"Staff\"; no note and no media → nulls", async () => {
      const { visitIds } = await checkedIn();
      const res = await observe(visitIds[0]!, { kind: "OTHER", severity: "LOW", clientRef: randomUUID() }, reception);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ note: null, mediaId: null, recordedBy: { id: receptionId, displayName: "Staff" } });
    });

    it("Review Focus 4: a photo of another pet (or another visit, a PENDING photo, a PET_PHOTO) → 400 MEDIA_INVALID, nothing written", async () => {
      const { visitIds } = await checkedIn([{ petId: f.petId }, { petId: pet2 }]);
      const [v1, v2] = visitIds as [string, string];
      const otherPet = await photo(v1, { kind: "STEP", petId: pet2 });
      const otherVisit = await photo(v2, { kind: "STEP", petId: pet2 });
      const pending = await photo(v1, { kind: "STEP", status: "PENDING" });
      const petPhoto = await photo(null, { kind: "PET_PHOTO" });
      for (const mediaId of [otherPet, otherVisit, pending, petPhoto, randomUUID()]) {
        const res = await observe(v1, { kind: "LUMP", severity: "HIGH", mediaId, clientRef: randomUUID() }, groomer);
        expectProblem(res, 400, "MEDIA_INVALID");
      }
      expect(await ctx.prisma.visitObservation.count()).toBe(0);
      // The same pet's photo of the right visit works for each visit kind.
      for (const kind of ["BEFORE", "AFTER", "STEP"] as const) {
        const mediaId = await photo(v2, { kind, petId: pet2 });
        expect((await observe(v2, { kind: "LUMP", severity: "LOW", mediaId, clientRef: randomUUID() }, groomer)).status).toBe(201);
      }
    });

    it("visit PICKED_UP (or BOOKED) → 409 CONFLICT; an accepted clientRef still replays 200 after pickup", async () => {
      const { visitIds } = await checkedIn();
      const visitId = visitIds[0]!;
      const ref = randomUUID();
      const first = await observe(visitId, { kind: "TICKS", severity: "LOW", clientRef: ref }, groomer);
      expect(first.status).toBe(201);
      await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { status: "PICKED_UP" } });
      expectProblem(await observe(visitId, { kind: "TICKS", severity: "LOW", clientRef: randomUUID() }, groomer), 409, "CONFLICT");
      const replay = await observe(visitId, { kind: "TICKS", severity: "LOW", clientRef: ref }, groomer);
      expect(replay.status).toBe(200);
      expect(replay.body.id).toBe(first.body.id);

      const booked = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: pet2 }], { staff: await freshPair() });
      expectProblem(await observe(booked.visitIds[0]!, { kind: "TICKS", severity: "LOW", clientRef: randomUUID() }, reception), 409, "CONFLICT");
      expect(await ctx.prisma.visitObservation.count()).toBe(1);
    });

    it("a clientRef already used on another visit → 409 CONFLICT", async () => {
      const { visitIds } = await checkedIn([{ petId: f.petId }, { petId: pet2 }]);
      const ref = randomUUID();
      expect((await observe(visitIds[0]!, { kind: "OTHER", severity: "LOW", clientRef: ref }, groomer)).status).toBe(201);
      expectProblem(await observe(visitIds[1]!, { kind: "OTHER", severity: "LOW", clientRef: ref }, groomer), 409, "CONFLICT");
      expect(await ctx.prisma.visitObservation.count()).toBe(1);
    });

    it("EMPLOYEE without a segment → 404; unknown keys → 400; another organization's visit → 404", async () => {
      const { visitIds } = await checkedIn();
      const stranger = await createStaff(ctx.prisma, f, { email: "s@test.dev", role: "EMPLOYEE" });
      const strangerToken = await staffToken(ctx.app, { sub: stranger.id, org: f.orgId, role: "EMPLOYEE" });
      expectProblem(await observe(visitIds[0]!, { kind: "OTHER", severity: "LOW", clientRef: randomUUID() }, strangerToken), 404, "NOT_FOUND");
      expectProblem(await observe(visitIds[0]!, { kind: "OTHER", severity: "LOW", clientRef: randomUUID(), extra: 1 }, groomer), 400, "VALIDATION_FAILED");
      const { visitId } = await otherOrgVisit();
      expectProblem(await observe(visitId, { kind: "OTHER", severity: "LOW", clientRef: randomUUID() }, await ownerToken()), 404, "NOT_FOUND");
      expect(await ctx.prisma.visitObservation.count()).toBe(0);
    });
  });

  // ---------------------------------------------------------------- report

  describe("PATCH /staff/visits/:id/report", () => {
    it("before READY creates the row unpublished (no audit); READY keeps the text; within 24 h → 200 and an audit row without the text", async () => {
      const { visitIds } = await checkedIn();
      const visitId = visitIds[0]!;
      const r1 = await patchReport(visitId, { summaryNote: "  Calm and happy  ", nextVisitWeeks: 6 }, groomer);
      expect(r1.status).toBe(200);
      expect(ReportViewSchema.strict().parse(r1.body)).toEqual(r1.body);
      expect(r1.body).toEqual({ summaryNote: "Calm and happy", recommendations: null, nextVisitWeeks: 6, publishedAt: null, editableUntil: null });
      expect(await ctx.prisma.visitReport.findUniqueOrThrow({ where: { petVisitId: visitId } })).toMatchObject({ publishedAt: null, summaryNote: "Calm and happy" });
      const r2 = await patchReport(visitId, { recommendations: "Brush weekly" }, groomer);
      expect(r2.body).toMatchObject({ summaryNote: "Calm and happy", recommendations: "Brush weekly", nextVisitWeeks: 6 });
      expect(await ctx.prisma.auditLog.count({ where: { action: "visit_report.edit" } })).toBe(0);

      await toReady(visitId);
      const published = await ctx.prisma.visitReport.findUniqueOrThrow({ where: { petVisitId: visitId } });
      expect(published).toMatchObject({ summaryNote: "Calm and happy", recommendations: "Brush weekly", nextVisitWeeks: 6 });
      expect(published.publishedAt).not.toBeNull();

      const r3 = await patchReport(visitId, { summaryNote: "Calm, a bit nervous at the dryer", recommendations: null }, reception);
      expect(r3.status).toBe(200);
      const at = published.publishedAt!.getTime();
      expect(r3.body).toEqual({
        summaryNote: "Calm, a bit nervous at the dryer",
        recommendations: null,
        nextVisitWeeks: 6,
        publishedAt: new Date(at).toISOString(),
        editableUntil: new Date(at + 24 * HOUR).toISOString(),
      });
      const audits = await ctx.prisma.auditLog.findMany({ where: { action: "visit_report.edit" } });
      expect(audits).toHaveLength(1);
      const audit = audits[0]!;
      expect(audit).toMatchObject({ actorType: "STAFF", actorId: receptionId, entity: "visit_report", entityId: visitId });
      expect(audit.before).toEqual({ summaryNoteLength: 14, recommendationsLength: 12, nextVisitWeeks: 6 });
      expect(audit.after).toMatchObject({ visitId, summaryNoteLength: 32, recommendationsLength: null, nextVisitWeeks: 6 });
      const json = JSON.stringify([audit.before, audit.after]);
      expect(json).not.toContain("Calm");
      expect(json).not.toContain("Brush");
    });

    it("24 h + 1 min after publish → 409 REPORT_LOCKED, nothing changed; just before 24 h → 200", async () => {
      const { visitIds } = await checkedIn();
      const visitId = visitIds[0]!;
      await toReady(visitId);
      await setPublishedAt(visitId, new Date(Date.now() - 24 * HOUR + MIN));
      expect((await patchReport(visitId, { nextVisitWeeks: 4 }, groomer)).status).toBe(200);
      await setPublishedAt(visitId, new Date(Date.now() - 24 * HOUR - MIN));
      expectProblem(await patchReport(visitId, { nextVisitWeeks: 8 }, groomer), 409, "REPORT_LOCKED");
      expect((await ctx.prisma.visitReport.findUniqueOrThrow({ where: { petVisitId: visitId } })).nextVisitWeeks).toBe(4);
      expect(await ctx.prisma.auditLog.count({ where: { action: "visit_report.edit" } })).toBe(1);
    });

    it("no row on a BOOKED visit → 409 CONFLICT; empty body → 400; EMPLOYEE without a segment → 404; another organization's visit → 404", async () => {
      const booked = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { staff: await freshPair() });
      expectProblem(await patchReport(booked.visitIds[0]!, { summaryNote: "x" }, reception), 409, "CONFLICT");
      expect(await ctx.prisma.visitReport.count()).toBe(0);

      const { visitIds } = await checkedIn([{ petId: pet2 }]);
      expectProblem(await patchReport(visitIds[0]!, {}, groomer), 400, "VALIDATION_FAILED");
      const stranger = await createStaff(ctx.prisma, f, { email: "s@test.dev", role: "EMPLOYEE" });
      const strangerToken = await staffToken(ctx.app, { sub: stranger.id, org: f.orgId, role: "EMPLOYEE" });
      expectProblem(await patchReport(visitIds[0]!, { summaryNote: "x" }, strangerToken), 404, "NOT_FOUND");

      const { visitId } = await otherOrgVisit();
      expectProblem(await patchReport(visitId, { summaryNote: "mine" }, await ownerToken()), 404, "NOT_FOUND");
      expect((await ctx.prisma.visitReport.findUniqueOrThrow({ where: { petVisitId: visitId } })).summaryNote).toBe("theirs");
    });
  });

  // ---------------------------------------------------------------- detail

  describe("GET /staff/visits/:id", () => {
    it("steps by sort, observations, READY media, services, report with editableUntil; EMPLOYEE with a segment sees medical notes", async () => {
      const enc = ctx.app.get(Encryptor, { strict: false });
      await ctx.prisma.pet.update({ where: { id: f.petId }, data: { medicalNotesEnc: enc.encrypt("Heart murmur"), allergies: ["oatmeal"] } });
      const { visitIds } = await checkedIn();
      const visitId = visitIds[0]!;
      const stepPhoto = await photo(visitId, { kind: "STEP" });
      await photo(visitId, { kind: "STEP", status: "PENDING" });
      expect((await observe(visitId, { kind: "MATTING", severity: "LOW", mediaId: stepPhoto, clientRef: randomUUID() }, groomer)).status).toBe(201);
      expect((await observe(visitId, { kind: "EAR_ISSUE", severity: "HIGH", clientRef: randomUUID() }, bather)).status).toBe(201);

      const before = await detail(visitId, groomer);
      expect(before.status).toBe(200);
      expect(StaffVisitDetailSchema.strict().parse(before.body)).toEqual(before.body);
      expect(before.body.report).toBeNull();
      expect(before.body.pet).toMatchObject({ id: f.petId, name: "Max", medicalNotes: "Heart murmur", allergies: ["oatmeal"] });
      expect(before.body.steps.map((s: Body) => s.sort)).toEqual([0, 1, 2, 3]);
      expect(before.body.steps.map((s: Body) => s.stage)).toEqual(["RECEIVED", "BATH", "GROOM", "READY"]);
      expect(before.body.observations.map((o: Body) => o.kind)).toEqual(["MATTING", "EAR_ISSUE"]);
      expect(before.body.observations[1].recordedBy).toEqual({ id: B, displayName: "Bea" });
      expect(before.body.media.map((m: Body) => m.id)).toEqual([stepPhoto]);
      expect(before.body.services).toEqual(
        expect.arrayContaining([
          { serviceId: f.serviceId, name: { en: "Bath", es: "Baño" } },
          { serviceId: groomId, name: { en: "Groom", es: "Corte" } },
        ]),
      );
      expect(before.body.services).toHaveLength(2);

      await toReady(visitId);
      const after = await detail(visitId, reception);
      expect(after.status).toBe(200);
      const publishedAt = Date.parse(after.body.report.publishedAt);
      expect(after.body.report.editableUntil).toBe(new Date(publishedAt + 24 * HOUR).toISOString());
      expect(after.body.status).toBe("READY");
      expect(after.body.media).toHaveLength(2); // the STEP photo and the AFTER photo of toReady
    });

    it("EMPLOYEE whose only segment on the pet is yesterday: the visit opens, but medicalNotes, vetPhone and behaviorNotes are null; reception sees them", async () => {
      const enc = ctx.app.get(Encryptor, { strict: false });
      await ctx.prisma.pet.update({
        where: { id: f.petId },
        data: { medicalNotesEnc: enc.encrypt("Heart murmur"), vetPhoneE164: "+12125550100", behaviorNotes: "Nips at dryers", allergies: ["oatmeal"] },
      });
      const { visitIds } = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: Date.now(), dayOffset: -1 });
      const visitId = visitIds[0]!;

      const asGroomer = await detail(visitId, groomer);
      expect(asGroomer.status).toBe(200);
      expect(StaffVisitDetailSchema.strict().parse(asGroomer.body)).toEqual(asGroomer.body);
      expect(asGroomer.body.pet).toMatchObject({ id: f.petId, allergies: ["oatmeal"], medicalNotes: null, vetPhone: null, behaviorNotes: null });

      const asReception = await detail(visitId, reception);
      expect(asReception.body.pet).toMatchObject({ medicalNotes: "Heart murmur", vetPhone: "+12125550100", behaviorNotes: "Nips at dryers" });

      // A segment of the groomer's on the pet today: the full view.
      await checkedIn();
      expect((await detail(visitId, groomer)).body.pet).toMatchObject({ medicalNotes: "Heart murmur", vetPhone: "+12125550100", behaviorNotes: "Nips at dryers" });
    });

    it("EMPLOYEE without a segment → 404; another organization's visit → 404", async () => {
      const { visitIds } = await checkedIn();
      const stranger = await createStaff(ctx.prisma, f, { email: "s@test.dev", role: "EMPLOYEE" });
      const strangerToken = await staffToken(ctx.app, { sub: stranger.id, org: f.orgId, role: "EMPLOYEE" });
      expectProblem(await detail(visitIds[0]!, strangerToken), 404, "NOT_FOUND");
      const { visitId } = await otherOrgVisit();
      expectProblem(await detail(visitId, await ownerToken()), 404, "NOT_FOUND");
    });
  });

  // ---------------------------------------------------------------- my-visits

  describe("GET /staff/my-visits", () => {
    const localDate = (ms: number) => utcToWall(ms, TZ).date;

    it("groomer: two pets today ordered by their GROOM start, the CANCELLED one left out; nextAction follows the steps; another day's date → that day", async () => {
      const pet3 = (
        await ctx.prisma.pet.create({ data: { organizationId: f.orgId, customerId: f.customerId, name: "Rex", species: "DOG", breed: "Boxer", sizeClass: "M", coatType: "SMOOTH" } })
      ).id;
      await ctx.prisma.pet.update({ where: { id: f.petId }, data: { allergies: ["oatmeal"], temperament: ["NERVOUS"] } });
      // Anchor the day at 01:00 local today, so every segment (last one ends at 06:30) stays within today
      // whatever the wall-clock time of the run (the default "now" start crosses midnight after 20:30).
      const today = todayIn(TZ, Date.now());
      const bounds = localDayBoundsUtc(today, TZ);
      const anchor = bounds.start + 60 * MIN;
      const { visitIds, start } = await checkedIn([{ petId: f.petId }, { petId: pet2 }], [{ kennelResourceId: f.kennel1 }], anchor);
      const [v1, v2] = visitIds as [string, string];
      await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: pet3 }], { status: "CANCELLED", startAt: anchor });
      const tomorrow = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: pet3 }], { dayOffset: 1, startAt: anchor });
      const segs = await ctx.prisma.appointmentSegment.findMany({ where: { petVisitId: { in: visitIds }, stage: { not: "KENNEL" } } });
      expect(segs).toHaveLength(4);
      for (const seg of segs) {
        expect(seg.startsAt.getTime()).toBeGreaterThanOrEqual(bounds.start);
        expect(seg.endsAt.getTime()).toBeLessThan(bounds.end);
      }

      const res = await myVisits(groomer, today);
      expect(res.status).toBe(200);
      expect(MyVisitSchema.array().parse(res.body)).toEqual(res.body);
      expect(res.body.map((m: { visit: { id: string } }) => m.visit.id)).toEqual([v1, v2]);
      const [m1, m2] = res.body as [MyVisit, MyVisit];
      expect(m1.pet).toEqual({ id: f.petId, name: "Max", species: "DOG", breed: "Poodle", sizeClass: "M", allergies: ["oatmeal"], temperament: ["NERVOUS"], hasMedicalNotes: false });
      expect(m1.kennelName).toBe("Kennel 1");
      expect(m2.kennelName).toBeNull();
      expect(m1.mySegments).toHaveLength(1);
      expect(m1.mySegments[0]!).toMatchObject({ stage: "GROOM", startsAt: new Date(start + 60 * MIN).toISOString(), endsAt: new Date(start + 150 * MIN).toISOString() });
      expect(m1).toMatchObject({ nextAction: "START", nextStage: "BATH" });

      // No date → today in the location time zone.
      const noDate = await myVisits(groomer);
      expect(noDate.status).toBe(200);
      const viaToday = await myVisits(groomer, todayIn(TZ, Date.now()));
      expect(noDate.body).toEqual(viaToday.body);

      // BATH started → START GROOM next; GROOM started (no PENDING work step left) → READY; READY → null.
      expect((await step(v1, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
      let mine = (await myVisits(groomer, today)).body[0];
      expect(mine).toMatchObject({ nextAction: "START", nextStage: "GROOM" });
      expect((await step(v1, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
      mine = (await myVisits(groomer, today)).body[0];
      expect(mine).toMatchObject({ nextAction: "READY", nextStage: "READY" });
      await photo(v1, { kind: "AFTER" });
      expect((await step(v1, { action: "READY", clientRef: randomUUID() }, groomer)).status).toBe(200);
      mine = (await myVisits(groomer, today)).body[0];
      expect(mine).toMatchObject({ nextAction: null, nextStage: null });

      // All work steps SKIPPED/DONE without READY → READY.
      expect((await step(v2, { action: "SKIP", stage: "BATH", reason: "no tub", clientRef: randomUUID() }, reception)).status).toBe(200);
      expect((await step(v2, { action: "SKIP", stage: "GROOM", reason: "owner early", clientRef: randomUUID() }, reception)).status).toBe(200);
      expect((await myVisits(groomer, today)).body[1]).toMatchObject({ nextAction: "READY", nextStage: "READY" });

      // Another day: only that day's visit (not checked in → no next action).
      expect(localDate(tomorrow.start + 60 * MIN)).toBe(addDays(today, 1));
      const other = await myVisits(groomer, addDays(today, 1));
      expect(other.status).toBe(200);
      expect(other.body.map((m: { visit: { id: string } }) => m.visit.id)).toEqual([tomorrow.visitIds[0]]);
      expect(other.body[0]).toMatchObject({ nextAction: null, nextStage: null });

      // The bather's list holds the BATH segments only.
      const bathList = await myVisits(bather, today);
      expect(bathList.body.map((m: { mySegments: { stage: string }[] }) => m.mySegments.map((s) => s.stage))).toEqual([["BATH"], ["BATH"]]);
    });

    it("bad date → 400; another organization's visits never appear (even with the caller's id on a segment)", async () => {
      expectProblem(await myVisits(groomer, "2026-02-30"), 400, "VALIDATION_FAILED");
      const { visitId, other } = await otherOrgVisit();
      const appt = await ctx.prisma.petVisit.findUniqueOrThrow({ where: { id: visitId } });
      const startsAt = new Date(Date.now() + 5 * MIN);
      await ctx.prisma.appointmentSegment.create({
        data: {
          organizationId: other.orgId,
          appointmentId: appt.appointmentId,
          petVisitId: visitId,
          stage: "GROOM",
          staffUserId: G,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * MIN),
          blockEndsAt: new Date(startsAt.getTime() + 60 * MIN),
          durationMin: 60,
          priceCents: 0,
        },
      });
      const res = await myVisits(groomer, localDate(startsAt.getTime()));
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });
});
