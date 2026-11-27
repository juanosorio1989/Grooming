import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localDayBoundsUtc, todayIn } from "@grooming/datetime";
import type { Env } from "../../../src/config/env.js";
import type { VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { VISIT_ETA_CHANGED_EVENT } from "../../../src/visits/report-publish.js";
import { EtaWorker } from "../../../src/visits/eta.worker.js";
import { KENNEL_OVERSTAY_EXTEND_MIN, KennelOverstayWorker } from "../../../src/visits/kennel-overstay.worker.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt, type SeedApptOpts, type SeedPet, type Seeded } from "./visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

describe("ETA worker and kennel overstay worker", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  let lunaId: string;
  let reception: string;
  let bather: string;
  /** 01:00 local today: every seeded segment stays within today. */
  let anchor: number;
  /**
   * The `now` passed to the workers: 06:00 local today, after every planned
   * start of a pet seeded at the anchor, so results never depend on the real clock.
   */
  let now: number;
  let published: VisitEnvelope[];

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
    const receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
    bather = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
    anchor = localDayBoundsUtc(todayIn(TZ, Date.now()), TZ).start + HOUR;
    now = anchor + 5 * HOUR;
    published = [];
    const rt = ctx.app.get(RealtimeService);
    const original = rt.publish.bind(rt);
    vi.spyOn(rt, "publish").mockImplementation(async (env: VisitEnvelope) => {
      published.push(env);
      await original(env);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  const http = () => request(ctx.app.getHttpServer());
  const visitRow = (id: string) => ctx.prisma.petVisit.findUniqueOrThrow({ where: { id } });
  const kennelSeg = (visitId: string) => ctx.prisma.appointmentSegment.findFirstOrThrow({ where: { petVisitId: visitId, stage: "KENNEL" } });
  const etaNotices = () => ctx.prisma.outboxEvent.count({ where: { type: VISIT_ETA_CHANGED_EVENT } });

  /** Today's appointment at the anchor, every pet checked in through the API. */
  async function checkedIn(pets: SeedPet[], opts: SeedApptOpts = {}): Promise<Seeded> {
    const seeded = await seedTodayAppt(ctx.prisma, f, groomId, pets, { startAt: anchor, ...opts });
    const res = await http()
      .post(`/v1/staff/appointments/${seeded.appointmentId}/check-in`)
      .set("Authorization", `Bearer ${reception}`)
      .send({ pets: seeded.visitIds.map((visitId) => ({ visitId })) });
    expect(res.status).toBe(200);
    return seeded;
  }

  /**
   * One pet checked in with a 30-min BATH plan, BATH started (API), its start moved to `now` - 50 min,
   * its stored ETA set to `now` + 120 min and the owner's notified ETA (the notice baseline, set at
   * check-in) to `now` + 95 min. The worker's first run at `now` lands on `now` + 95 min: 25 min off the
   * stored ETA (an owner-page change), on the baseline (no notice).
   */
  async function bathOverrun(): Promise<string> {
    const seeded = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor });
    const visitId = seeded.visitIds[0]!;
    await ctx.prisma.appointmentSegment.updateMany({
      where: { petVisitId: visitId, stage: "BATH" },
      data: { durationMin: 30, endsAt: new Date(anchor + 30 * MIN), blockEndsAt: new Date(anchor + 30 * MIN) },
    });
    const res = await http()
      .post(`/v1/staff/appointments/${seeded.appointmentId}/check-in`)
      .set("Authorization", `Bearer ${reception}`)
      .send({ pets: [{ visitId }] });
    expect(res.status).toBe(200);
    const start = await http()
      .post(`/v1/staff/visits/${visitId}/steps`)
      .set("Authorization", `Bearer ${bather}`)
      .send({ action: "START", stage: "BATH", clientRef: randomUUID() });
    expect(start.status).toBe(200);
    await ctx.prisma.visitStep.updateMany({ where: { petVisitId: visitId, stage: "BATH" }, data: { startedAt: new Date(now - 50 * MIN) } });
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { etaAt: new Date(now + 120 * MIN), etaNotifiedEta: new Date(now + 95 * MIN), etaNotifiedAt: null } });
    return visitId;
  }

  /** Another appointment holding only a KENNEL segment on `kennel` over [from, to). Returns its visit id. */
  async function holdKennel(kennel: string, from: number, to: number): Promise<{ appointmentId: string; visitId: string }> {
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
    return { appointmentId: appt.id, visitId: visit.id };
  }

  /** A checked-in drop-off pet on kennel 1, marked READY, its kennel ending at `now` + `endsInMin`. */
  async function readyInKennel(endsInMin: number, status: "READY" | "PICKED_UP" = "READY", startAt = anchor): Promise<string> {
    const { visitIds } = await checkedIn([{ petId: f.petId, kennel: f.kennel1 }], { mode: "DROP_OFF", startAt });
    const visitId = visitIds[0]!;
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { status } });
    await ctx.prisma.appointmentSegment.updateMany({
      where: { petVisitId: visitId, stage: "KENNEL" },
      data: { endsAt: new Date(now + endsInMin * MIN), blockEndsAt: new Date(now + endsInMin * MIN) },
    });
    return visitId;
  }

  describe("EtaWorker", () => {
    it("recomputes an overrun BATH, publishes once per owner-page change, queues one notice on a 40-min slip, leaves READY visits alone", async () => {
      const visitId = await bathOverrun();
      const ready = (await checkedIn([{ petId: lunaId, sizeClass: "S", coat: "SMOOTH" }], { startAt: anchor + 3 * HOUR })).visitIds[0]!;
      await ctx.prisma.petVisit.update({ where: { id: ready }, data: { status: "READY", etaAt: new Date(anchor) } });
      const worker = ctx.app.get(EtaWorker);
      const noticesBefore = await etaNotices();

      published = [];
      const first = await worker.runOnce(new Date(now));
      expect(first).toEqual({ visits: 1, published: 1, notices: 0 });
      const eta1 = (await visitRow(visitId)).etaAt!.getTime();
      // BATH in progress: at least 5 more minutes; then the 90-min GROOM.
      expect(eta1).toBeGreaterThanOrEqual(now + 5 * MIN + 90 * MIN);
      expect(eta1).toBe(now + 95 * MIN);
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({ orgId: f.orgId, locationId: f.locationId, event: { type: "visit", visitId, eta: new Date(eta1).toISOString() } });

      // No change since the last run: nothing published.
      published = [];
      expect(await worker.runOnce(new Date(now))).toMatchObject({ visits: 1, published: 0, notices: 0 });
      expect(published).toHaveLength(0);

      // 40 minutes later the BATH is still running: the ETA slips 40 min past the baseline, one notice.
      const second = await worker.runOnce(new Date(now + 40 * MIN));
      expect(second).toMatchObject({ visits: 1, published: 1, notices: 1 });
      expect((await visitRow(visitId)).etaAt!.getTime()).toBe(eta1 + 40 * MIN);
      expect((await etaNotices()) - noticesBefore).toBe(1);
      const notice = await ctx.prisma.outboxEvent.findFirstOrThrow({ where: { type: VISIT_ETA_CHANGED_EVENT }, orderBy: { createdAt: "desc" } });
      expect(notice.payload).toEqual({ visitId });

      // The READY visit was never touched.
      expect((await visitRow(ready)).etaAt!.getTime()).toBe(anchor);
    });

    it("two runs at the same time: only one does the work, no duplicate outbox rows", async () => {
      const visitId = await bathOverrun();
      const worker = ctx.app.get(EtaWorker);
      await worker.runOnce(new Date(now));
      const before = await etaNotices();
      const results = await Promise.all([worker.runOnce(new Date(now + 40 * MIN)), worker.runOnce(new Date(now + 40 * MIN))]);
      const zeros = results.filter((r) => r.visits === 0 && r.published === 0 && r.notices === 0);
      expect(zeros).toHaveLength(1);
      expect(results.find((r) => r.visits === 1)).toMatchObject({ notices: 1 });
      expect((await etaNotices()) - before).toBe(1);
      expect((await visitRow(visitId)).etaNotifiedEta).not.toBeNull();
    });

    it("a visit checked in yesterday and still IN_PROGRESS is left alone: nothing written, nothing published", async () => {
      const visitId = await bathOverrun();
      // Move the whole appointment to yesterday (local): the visit was abandoned, not closed.
      const appointmentId = (await visitRow(visitId)).appointmentId;
      const segs = await ctx.prisma.appointmentSegment.findMany({ where: { appointmentId } });
      for (const s of segs) {
        await ctx.prisma.appointmentSegment.update({
          where: { id: s.id },
          data: { startsAt: new Date(s.startsAt.getTime() - 24 * HOUR), endsAt: new Date(s.endsAt.getTime() - 24 * HOUR), blockEndsAt: new Date(s.blockEndsAt.getTime() - 24 * HOUR) },
        });
      }
      const before = await visitRow(visitId);
      const noticesBefore = await etaNotices();
      published = [];
      expect(await ctx.app.get(EtaWorker).runOnce(new Date(now + 40 * MIN))).toEqual({ visits: 0, published: 0, notices: 0 });
      const after = await visitRow(visitId);
      expect(after.etaAt).toEqual(before.etaAt);
      expect(after.etaNotifiedAt).toEqual(before.etaNotifiedAt);
      expect(await etaNotices()).toBe(noticesBefore);
      expect(published).toHaveLength(0);
    });

    it("an organization whose oldest location has invalid settings is skipped and logged", async () => {
      const visitId = await bathOverrun();
      await ctx.prisma.location.update({ where: { id: f.locationId }, data: { settings: { nope: true } } });
      const worker = ctx.app.get(EtaWorker);
      const logError = vi.spyOn(worker["logger"], "error").mockImplementation(() => undefined);
      const etaBefore = (await visitRow(visitId)).etaAt;
      expect(await worker.runOnce(new Date(now))).toEqual({ visits: 0, published: 0, notices: 0 });
      expect(logError).toHaveBeenCalled();
      expect((await visitRow(visitId)).etaAt).toEqual(etaBefore);
    });
  });

  describe("KennelOverstayWorker", () => {
    it("extends a READY pet's kennel ending in 5 min to now + 15 min and clears its conflict flag", async () => {
      expect(KENNEL_OVERSTAY_EXTEND_MIN).toBe(15);
      const visitId = await readyInKennel(5);
      await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { kennelConflictAt: new Date(now - HOUR) } });
      const res = await ctx.app.get(KennelOverstayWorker).runOnce(new Date(now));
      expect(res).toEqual({ extended: 1, conflicts: 0 });
      const k = await kennelSeg(visitId);
      expect(k.endsAt.getTime()).toBe(now + 15 * MIN);
      expect(k.blockEndsAt.getTime()).toBe(now + 15 * MIN);
      expect(k.durationMin).toBe(Math.round((now + 15 * MIN - k.startsAt.getTime()) / MIN));
      expect((await visitRow(visitId)).kennelConflictAt).toBeNull();
      // A kennel already ending after now + 15 min is left alone.
      expect(await ctx.app.get(KennelOverstayWorker).runOnce(new Date(now))).toEqual({ extended: 0, conflicts: 0 });
    });

    it("a kennel booked 10 min from now: no extension, both visits flagged, two kennel_conflict events, board shows it; once cancelled the next run extends and clears this visit's flag", async () => {
      const visitId = await readyInKennel(5);
      const other = await holdKennel(f.kennel1, now + 10 * MIN, now + 2 * HOUR);
      const worker = ctx.app.get(KennelOverstayWorker);

      published = [];
      expect(await worker.runOnce(new Date(now))).toEqual({ extended: 0, conflicts: 1 });
      expect((await kennelSeg(visitId)).endsAt.getTime()).toBe(now + 5 * MIN);
      expect((await visitRow(visitId)).kennelConflictAt?.getTime()).toBe(now);
      expect((await visitRow(other.visitId)).kennelConflictAt?.getTime()).toBe(now);
      const conflicts = published.filter((e) => e.event.type === "kennel_conflict");
      expect(conflicts).toHaveLength(2);
      expect(new Set(conflicts.map((e) => e.event.visitId))).toEqual(new Set([visitId, other.visitId]));

      const board = await http().get("/v1/staff/board").query({ date: todayIn(TZ, now) }).set("Authorization", `Bearer ${reception}`);
      expect(board.status).toBe(200);
      const kennelSegs = (board.body.kennels as { segments: { visitId: string; kennelConflict: boolean }[] }[]).flatMap((k) => k.segments);
      expect(kennelSegs.find((s) => s.visitId === visitId)?.kennelConflict).toBe(true);

      // The other booking is cancelled: its segment stops occupying the kennel.
      await ctx.prisma.appointment.update({ where: { id: other.appointmentId }, data: { status: "CANCELLED" } });
      await ctx.prisma.petVisit.update({ where: { id: other.visitId }, data: { status: "CANCELLED" } });
      await ctx.prisma.appointmentSegment.updateMany({ where: { appointmentId: other.appointmentId }, data: { occupies: false } });

      expect(await worker.runOnce(new Date(now + MIN))).toEqual({ extended: 1, conflicts: 0 });
      expect((await kennelSeg(visitId)).endsAt.getTime()).toBe(now + MIN + 15 * MIN);
      expect((await visitRow(visitId)).kennelConflictAt).toBeNull();
      // The other visit's flag clears only at its own next extension or check-in.
      expect((await visitRow(other.visitId)).kennelConflictAt?.getTime()).toBe(now);
    });

    it("a PICKED_UP visit's kennel is never extended", async () => {
      const visitId = await readyInKennel(5, "PICKED_UP");
      expect(await ctx.app.get(KennelOverstayWorker).runOnce(new Date(now))).toEqual({ extended: 0, conflicts: 0 });
      expect((await kennelSeg(visitId)).endsAt.getTime()).toBe(now + 5 * MIN);
    });

    it("two runs at the same time: only one does the work", async () => {
      await readyInKennel(5);
      const worker = ctx.app.get(KennelOverstayWorker);
      const results = await Promise.all([worker.runOnce(new Date(now)), worker.runOnce(new Date(now))]);
      expect(results).toContainEqual({ extended: 1, conflicts: 0 });
      expect(results).toContainEqual({ extended: 0, conflicts: 0 });
    });
  });

  describe("run deadline", () => {
    it("past the deadline neither worker starts a visit: zeros, no throw, nothing written, a warning logged", async () => {
      const etaVisit = await bathOverrun();
      const etaBefore = await visitRow(etaVisit);
      // Three hours later than the ETA pet, so the two never share staff time.
      const kennelVisit = await readyInKennel(5, "READY", anchor + 3 * HOUR);
      const eta = ctx.app.get(EtaWorker);
      const kennel = ctx.app.get(KennelOverstayWorker);
      const etaWarn = vi.spyOn(eta["logger"], "warn").mockImplementation(() => undefined);
      const kennelWarn = vi.spyOn(kennel["logger"], "warn").mockImplementation(() => undefined);
      const past = Date.now() - 1;
      published = [];

      await expect(eta["work"](new Date(now), past)).resolves.toEqual({ visits: 0, published: 0, notices: 0 });
      await expect(kennel["work"](new Date(now), past)).resolves.toEqual({ extended: 0, conflicts: 0 });

      expect(etaWarn).toHaveBeenCalledTimes(1);
      expect(kennelWarn).toHaveBeenCalledTimes(1);
      const etaAfter = await visitRow(etaVisit);
      expect(etaAfter.etaAt).toEqual(etaBefore.etaAt);
      expect(etaAfter.etaNotifiedAt).toEqual(etaBefore.etaNotifiedAt);
      expect((await kennelSeg(kennelVisit)).endsAt.getTime()).toBe(now + 5 * MIN);
      expect(published).toHaveLength(0);
    });
  });

  describe("lifecycle", () => {
    it.each([
      ["EtaWorker", (env: Env) => new EtaWorker(env, {} as never, {} as never), "ETA_WORKER_INTERVAL_MS"],
      ["KennelOverstayWorker", (env: Env) => new KennelOverstayWorker(env, {} as never, {} as never), "KENNEL_OVERSTAY_INTERVAL_MS"],
    ] as const)("%s: 0 registers no interval; > 0 one unref'd timer cleared on shutdown; a failing run is logged, never thrown", async (_name, make, key) => {
      const set = vi.spyOn(globalThis, "setInterval");
      const clear = vi.spyOn(globalThis, "clearInterval");
      const off = make({ [key]: 0 } as unknown as Env);
      off.onApplicationBootstrap();
      expect(set).not.toHaveBeenCalled();
      off.onApplicationShutdown();

      const on = make({ [key]: 1500 } as unknown as Env);
      on.onApplicationBootstrap();
      expect(set).toHaveBeenCalledTimes(1);
      expect(set.mock.calls[0]?.[1]).toBe(1500);
      const timer = set.mock.results[0]?.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      on.onApplicationShutdown();
      expect(clear).toHaveBeenCalledWith(timer);

      const failing = make({ [key]: 0 } as unknown as Env);
      vi.spyOn(failing, "runOnce").mockRejectedValue(new Error("db down"));
      const log = vi.spyOn((failing as unknown as { logger: Logger }).logger, "error").mockImplementation(() => undefined);
      await expect(failing.tick()).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
    });
  });
});
