import type { AppointmentStatus, PetVisitStatus } from "@prisma/client";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPOINTMENT_BOOKED_EVENT, APPOINTMENT_CANCELLED_EVENT, APPOINTMENT_CHANGED_EVENT } from "../../../src/booking/appointments.service.js";
import { IDENTITY_LINKED_EVENT } from "../../../src/auth/google/identity-link.service.js";
import { MEDIA_PURGE_EVENT } from "../../../src/media/media-purge.worker.js";
import { DispatcherWorker } from "../../../src/notifications/dispatcher.worker.js";
import { VISIT_ETA_CHANGED_EVENT, VISIT_READY_EVENT } from "../../../src/visits/report-publish.js";
import { VISIT_RECEIVED_EVENT } from "../../../src/visits/visit-events.js";
import { createIntegrationApp, resetState } from "../app.js";
import { bookSegment, seedFixture, type Fixture } from "../helpers.js";

const TZ = "America/New_York";
/** The `now` passed to the worker; seeded times are relative to it, never to the real clock. */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DROP_OFF = new Date("2026-12-02T14:00:00.000Z");
const READY = new Date("2026-12-02T16:30:00.000Z");
const PAST = new Date("2026-12-01T10:00:00.000Z");

describe("notification dispatcher (outbox → notification_log)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let worker: DispatcherWorker;
  let lunaId: string;

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    worker = ctx.app.get(DispatcherWorker);
    lunaId = (
      await ctx.prisma.pet.create({
        data: { organizationId: f.orgId, customerId: f.customerId, name: "Luna", species: "DOG", breed: "Beagle", weightG: 8_000, sizeClass: "S", coatType: "SMOOTH" },
      })
    ).id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  interface ApptOpts {
    status?: AppointmentStatus;
    visitStatus?: PetVisitStatus;
    dropOffAt?: Date;
    petIds?: string[];
  }

  /** A DROP_OFF appointment of the fixture's customer with one visit per pet (positions in order). */
  async function seedAppt(o: ApptOpts = {}): Promise<{ appointmentId: string; visitIds: string[] }> {
    const appt = await ctx.prisma.appointment.create({
      data: {
        organizationId: f.orgId,
        locationId: f.locationId,
        customerId: f.customerId,
        status: o.status ?? "BOOKED",
        source: "ONLINE",
        bookingMode: "DROP_OFF",
        dropOffAt: o.dropOffAt ?? DROP_OFF,
        estimatedReadyAt: READY,
      },
    });
    const visitIds: string[] = [];
    for (const [position, petId] of (o.petIds ?? [f.petId]).entries()) {
      const v = await ctx.prisma.petVisit.create({
        data: {
          organizationId: f.orgId,
          appointmentId: appt.id,
          petId,
          position,
          status: o.visitStatus ?? "BOOKED",
          sizeClassAtBooking: "M",
          coatTypeAtBooking: "SMOOTH",
          priceCentsQuoted: 4000,
        },
      });
      visitIds.push(v.id);
    }
    return { appointmentId: appt.id, visitIds };
  }

  const outbox = async (type: string, payload: object): Promise<string> =>
    (await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type, payload } })).id;
  const processedAt = async (id: string) => (await ctx.prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).processedAt;
  const logs = () => ctx.prisma.notificationLog.findMany({ orderBy: [{ dedupeKey: "asc" }] });

  it("booked → one QUEUED confirmed row with petNames and startsAt, outbox row processed", async () => {
    const { appointmentId } = await seedAppt({ petIds: [f.petId, lunaId] });
    const eventId = await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId });

    expect(await worker.runOnce(NOW)).toBe(1);

    expect(await processedAt(eventId)).toEqual(NOW);
    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: f.orgId,
      status: "QUEUED",
      channel: "SMS",
      provider: "fake",
      locale: "es",
      templateKey: "appointment.confirmed",
      appointmentId,
      customerId: f.customerId,
      outboxEventId: eventId,
      dedupeKey: `outbox:${eventId}:SMS`,
      nextAttemptAt: NOW,
      attempts: 0,
    });
    expect(rows[0]!.vars).toEqual({
      shop: "Main",
      timezone: TZ,
      petNames: ["Max", "Luna"],
      startsAt: DROP_OFF.toISOString(),
      readyAt: READY.toISOString(),
    });
  });

  it("booked for a walk-in IN_SHOP appointment → processed, no row", async () => {
    const { appointmentId } = await seedAppt({ status: "IN_SHOP", visitStatus: "RECEIVED" });
    const eventId = await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId });

    expect(await worker.runOnce(NOW)).toBe(1);

    expect(await processedAt(eventId)).toEqual(NOW);
    expect(await logs()).toEqual([]);
  });

  it("changed while IN_SHOP → no row", async () => {
    const { appointmentId } = await seedAppt({ status: "IN_SHOP", visitStatus: "IN_PROGRESS" });
    const eventId = await outbox(APPOINTMENT_CHANGED_EVENT, { appointmentId });

    expect(await worker.runOnce(NOW)).toBe(1);

    expect(await processedAt(eventId)).toEqual(NOW);
    expect(await logs()).toEqual([]);
  });

  it("changed while BOOKED in WAIT mode → changed row, start from the segments, readyAt null", async () => {
    const seg = await bookSegment(ctx.prisma, f, { staffUserId: f.staffA, startsAt: "14:00", endsAt: "15:00", resourceId: f.resource1 });
    await ctx.prisma.appointment.update({ where: { id: seg.appointmentId }, data: { bookingMode: "WAIT" } });
    const eventId = await outbox(APPOINTMENT_CHANGED_EVENT, { appointmentId: seg.appointmentId });

    await worker.runOnce(NOW);

    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ templateKey: "appointment.changed", dedupeKey: `outbox:${eventId}:SMS`, appointmentId: seg.appointmentId });
    expect(rows[0]!.vars).toEqual({ shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: seg.startsAt.toISOString(), readyAt: null });
  });

  it("cancelled in the past → no row; in the future → cancelled row with petNames and startsAt", async () => {
    const past = await seedAppt({ status: "CANCELLED", visitStatus: "CANCELLED", dropOffAt: PAST });
    const future = await seedAppt({ status: "CANCELLED", visitStatus: "CANCELLED" });
    const pastId = await outbox(APPOINTMENT_CANCELLED_EVENT, { appointmentId: past.appointmentId });
    const futureId = await outbox(APPOINTMENT_CANCELLED_EVENT, { appointmentId: future.appointmentId });

    expect(await worker.runOnce(NOW)).toBe(2);

    expect(await processedAt(pastId)).toEqual(NOW);
    expect(await processedAt(futureId)).toEqual(NOW);
    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ templateKey: "appointment.cancelled", appointmentId: future.appointmentId, outboxEventId: futureId });
    expect(rows[0]!.vars).toEqual({ shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: DROP_OFF.toISOString() });
  });

  it("received for a 2-pet appointment → one row per visit event", async () => {
    const { appointmentId, visitIds } = await seedAppt({ status: "IN_SHOP", visitStatus: "RECEIVED", petIds: [f.petId, lunaId] });
    const [maxVisit, lunaVisit] = visitIds as [string, string];
    const e1 = await outbox(VISIT_RECEIVED_EVENT, { visitId: maxVisit });
    const e2 = await outbox(VISIT_RECEIVED_EVENT, { visitId: lunaVisit });

    expect(await worker.runOnce(NOW)).toBe(2);

    const rows = await ctx.prisma.notificationLog.findMany({ where: { templateKey: "visit.received" } });
    expect(rows).toHaveLength(2);
    const byKey = new Map(rows.map((r) => [r.dedupeKey, r]));
    expect(byKey.get(`outbox:${e1}:SMS:${maxVisit}`)?.vars).toEqual({ shop: "Main", timezone: TZ, petName: "Max" });
    expect(byKey.get(`outbox:${e2}:SMS:${lunaVisit}`)?.vars).toEqual({ shop: "Main", timezone: TZ, petName: "Luna" });
    for (const r of rows) expect(r).toMatchObject({ appointmentId, customerId: f.customerId, status: "QUEUED" });
  });

  it("received for a CANCELLED visit → no row", async () => {
    const { visitIds } = await seedAppt({ status: "CANCELLED", visitStatus: "CANCELLED" });
    const eventId = await outbox(VISIT_RECEIVED_EVENT, { visitId: visitIds[0] });

    expect(await worker.runOnce(NOW)).toBe(1);

    expect(await processedAt(eventId)).toEqual(NOW);
    expect(await logs()).toEqual([]);
  });

  it("eta_changed vars.readyAt equals eta_notified_eta; a READY visit gets no row", async () => {
    const eta = new Date("2026-12-02T17:10:00.000Z");
    const live = await seedAppt({ status: "IN_SHOP", visitStatus: "IN_PROGRESS" });
    await ctx.prisma.petVisit.update({ where: { id: live.visitIds[0] }, data: { etaAt: eta, etaNotifiedEta: eta, etaNotifiedAt: NOW } });
    const done = await seedAppt({ status: "IN_SHOP", visitStatus: "READY" });
    await ctx.prisma.petVisit.update({ where: { id: done.visitIds[0] }, data: { etaNotifiedEta: eta } });
    const liveEvent = await outbox(VISIT_ETA_CHANGED_EVENT, { visitId: live.visitIds[0] });
    await outbox(VISIT_ETA_CHANGED_EVENT, { visitId: done.visitIds[0] });

    expect(await worker.runOnce(NOW)).toBe(2);

    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ templateKey: "visit.eta_changed", dedupeKey: `outbox:${liveEvent}:SMS:${live.visitIds[0]}` });
    expect(rows[0]!.vars).toEqual({ shop: "Main", timezone: TZ, petName: "Max", readyAt: eta.toISOString() });
  });

  it("ready → one visit.ready row for a READY visit", async () => {
    const { visitIds } = await seedAppt({ status: "IN_SHOP", visitStatus: "READY" });
    const eventId = await outbox(VISIT_READY_EVENT, { visitId: visitIds[0] });

    await worker.runOnce(NOW);

    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ templateKey: "visit.ready", dedupeKey: `outbox:${eventId}:SMS:${visitIds[0]}` });
    expect(rows[0]!.vars).toEqual({ shop: "Main", timezone: TZ, petName: "Max" });
  });

  it("identity_linked with notifyEmail → SMS and EMAIL rows; without → SMS only", async () => {
    const withEmail = await outbox(IDENTITY_LINKED_EVENT, { customerId: f.customerId, googleEmail: "g@example.com", notifyEmail: "ana@example.com" });
    const without = await outbox(IDENTITY_LINKED_EVENT, { customerId: f.customerId, googleEmail: "g2@example.com", notifyEmail: null });

    expect(await worker.runOnce(NOW)).toBe(2);

    const rows = await logs();
    const byKey = new Map(rows.map((r) => [r.dedupeKey, r]));
    expect([...byKey.keys()].sort()).toEqual([`outbox:${withEmail}:EMAIL`, `outbox:${withEmail}:SMS`, `outbox:${without}:SMS`].sort());
    expect(byKey.get(`outbox:${withEmail}:SMS`)).toMatchObject({ channel: "SMS", provider: "fake", templateKey: "customer.identity_linked", customerId: f.customerId, appointmentId: null });
    expect(byKey.get(`outbox:${withEmail}:SMS`)!.vars).toEqual({ shop: "Main", timezone: TZ, googleEmail: "g@example.com" });
    expect(byKey.get(`outbox:${withEmail}:EMAIL`)).toMatchObject({ channel: "EMAIL", provider: "email", templateKey: "customer.identity_linked", locale: "es" });
    expect(byKey.get(`outbox:${withEmail}:EMAIL`)!.vars).toEqual({ shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" });
    expect(byKey.get(`outbox:${without}:SMS`)!.vars).toEqual({ shop: "Main", timezone: TZ, googleEmail: "g2@example.com" });
  });

  it("deleted customer → processed, no row", async () => {
    const { appointmentId } = await seedAppt();
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: PAST } });
    const booked = await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId });
    const linked = await outbox(IDENTITY_LINKED_EVENT, { customerId: f.customerId, googleEmail: "g@example.com", notifyEmail: null });

    expect(await worker.runOnce(NOW)).toBe(2);

    expect(await processedAt(booked)).toEqual(NOW);
    expect(await processedAt(linked)).toEqual(NOW);
    expect(await logs()).toEqual([]);
  });

  it("ruling R18 on the skip path: a link event for a deleted customer is processed and keeps no emails", async () => {
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: PAST } });
    const linked = await outbox(IDENTITY_LINKED_EVENT, { customerId: f.customerId, googleEmail: "g@example.com", notifyEmail: "ana@example.com" });

    expect(await worker.runOnce(NOW)).toBe(1);

    const ev = await ctx.prisma.outboxEvent.findUniqueOrThrow({ where: { id: linked } });
    expect(ev.processedAt).toEqual(NOW);
    expect(ev.payload).toEqual({ customerId: f.customerId });
    expect(await logs()).toEqual([]);
  });

  it("a failing event stays unprocessed; the log names the event and the error name only, never its message", async () => {
    const calls: unknown[][] = [];
    for (const level of ["log", "warn", "error", "debug"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(function (this: Logger, ...args: unknown[]) {
        calls.push(args);
      });
    }
    const { appointmentId } = await seedAppt();
    const ev = await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId });
    vi.spyOn(worker as unknown as { plan: () => Promise<unknown> }, "plan").mockRejectedValueOnce(new TypeError("bad value +13055550100"));

    expect(await worker.runOnce(NOW)).toBe(0);

    expect(await processedAt(ev)).toBeNull();
    const text = calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(text).toContain(`${ev} (TypeError)`);
    expect(text).not.toContain("+13055550100");
    expect(text).not.toContain("    at ");
  });

  it("a malformed payload or an unknown id → processed, no row", async () => {
    const malformed = await outbox(APPOINTMENT_BOOKED_EVENT, { nope: true });
    const unknown = await outbox(VISIT_READY_EVENT, { visitId: "0193a1b2-0000-7000-8000-000000000000" });

    expect(await worker.runOnce(NOW)).toBe(2);

    expect(await processedAt(malformed)).toEqual(NOW);
    expect(await processedAt(unknown)).toEqual(NOW);
    expect(await logs()).toEqual([]);
  });

  it("media.purge rows are left alone", async () => {
    const purge = await outbox(MEDIA_PURGE_EVENT, { objectKeys: [] });

    expect(await worker.runOnce(NOW)).toBe(0);

    expect(await processedAt(purge)).toBeNull();
  });

  it("events are scoped to their organization: an event naming another organization's appointment writes nothing", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const appt = await ctx.prisma.appointment.create({
      data: { organizationId: other.orgId, locationId: other.locationId, customerId: other.customerId, status: "BOOKED", source: "ONLINE", bookingMode: "DROP_OFF", dropOffAt: DROP_OFF },
    });
    await ctx.prisma.petVisit.create({
      data: { organizationId: other.orgId, appointmentId: appt.id, petId: other.petId, position: 0, status: "BOOKED", sizeClassAtBooking: "M", coatTypeAtBooking: "SMOOTH", priceCentsQuoted: 4000 },
    });
    // An event that names another organization's appointment is ignored.
    const crossed = await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId: appt.id });
    const own = (await ctx.prisma.outboxEvent.create({ data: { organizationId: other.orgId, type: APPOINTMENT_BOOKED_EVENT, payload: { appointmentId: appt.id } } })).id;

    expect(await worker.runOnce(NOW)).toBe(2);

    expect(await processedAt(crossed)).toEqual(NOW);
    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organizationId: other.orgId, outboxEventId: own, customerId: other.customerId });
  });

  it("an already processed event is not read again", async () => {
    const { appointmentId } = await seedAppt();
    await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId });

    expect(await worker.runOnce(NOW)).toBe(1);
    expect(await worker.runOnce(NOW)).toBe(0);

    expect(await logs()).toHaveLength(1);
  });

  it("two concurrent runOnce enqueue once", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { appointmentId } = await seedAppt();
      ids.push(await outbox(APPOINTMENT_BOOKED_EVENT, { appointmentId }));
    }

    const [a, b] = await Promise.all([worker.runOnce(NOW), worker.runOnce(NOW)]);

    expect(a + b).toBe(3);
    const rows = await logs();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.outboxEventId))).toEqual(new Set(ids));
    for (const id of ids) expect(await processedAt(id)).toEqual(NOW);
  });
});
