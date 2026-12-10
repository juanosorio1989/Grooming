import type { AppointmentStatus, Prisma } from "@prisma/client";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSmsProvider } from "../../../src/notifications/fake-sms.provider.js";
import { ReminderWorker } from "../../../src/notifications/reminder.worker.js";
import { SenderWorker } from "../../../src/notifications/sender.worker.js";
import { SMS_PROVIDER } from "../../../src/notifications/sms-provider.js";
import { createIntegrationApp, resetState } from "../app.js";
import { bookSegment, seedFixture, type Fixture } from "../helpers.js";

const H = 3_600_000;
const TZ = "America/New_York";
/** 12:00 in New York: inside the 08:00–21:00 sending hours. Seeded times are relative to it. */
const NOW = new Date("2026-12-01T17:00:00.000Z");
const CREATED = new Date(NOW.getTime() - 72 * H);
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe("reminder worker (BOOKED appointments → reminder notification_log rows)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let worker: ReminderWorker;

  beforeEach(async () => {
    ctx = await createIntegrationApp({ env: { SMS_NOTIFICATIONS_ENABLED: "true" } });
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    worker = ctx.app.get(ReminderWorker);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  /** A DROP_OFF appointment of the fixture's customer and pet, created 72 h before NOW unless told. */
  async function seedAppt(o: { dropOffAt: Date; status?: AppointmentStatus; createdAt?: Date }): Promise<string> {
    const appt = await ctx.prisma.appointment.create({
      data: {
        organizationId: f.orgId,
        locationId: f.locationId,
        customerId: f.customerId,
        status: o.status ?? "BOOKED",
        source: "ONLINE",
        bookingMode: "DROP_OFF",
        dropOffAt: o.dropOffAt,
        createdAt: o.createdAt ?? CREATED,
      },
    });
    await ctx.prisma.petVisit.create({
      data: {
        organizationId: f.orgId,
        appointmentId: appt.id,
        petId: f.petId,
        position: 0,
        status: "BOOKED",
        sizeClassAtBooking: "M",
        coatTypeAtBooking: "SMOOTH",
        priceCentsQuoted: 4000,
      },
    });
    return appt.id;
  }

  const logs = () => ctx.prisma.notificationLog.findMany({ orderBy: [{ createdAt: "asc" }, { dedupeKey: "asc" }] });

  it("enqueues reminder_24h once", async () => {
    const start = at(23 * H);
    const appointmentId = await seedAppt({ dropOffAt: start });

    expect(await worker.runOnce(NOW)).toBe(1);

    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: f.orgId,
      status: "QUEUED",
      channel: "SMS",
      provider: "fake",
      locale: "es",
      templateKey: "appointment.reminder_24h",
      appointmentId,
      customerId: f.customerId,
      outboxEventId: null,
      dedupeKey: `reminder_24h:${appointmentId}:${start.getTime()}`,
      nextAttemptAt: NOW,
      attempts: 0,
    });
    expect(rows[0]!.vars).toEqual({
      shop: "Main",
      timezone: TZ,
      petNames: ["Max"],
      startsAt: start.toISOString(),
      startsAtEpoch: start.getTime(),
    });
  });

  it("second run enqueues nothing", async () => {
    await seedAppt({ dropOffAt: at(23 * H) });
    expect(await worker.runOnce(NOW)).toBe(1);
    expect(await worker.runOnce(at(10 * 60_000))).toBe(0);
    expect(await logs()).toHaveLength(1);
  });

  it("reschedule creates a new dedupe key and a new reminder", async () => {
    const first = at(23 * H);
    const appointmentId = await seedAppt({ dropOffAt: first });
    expect(await worker.runOnce(NOW)).toBe(1);

    const second = at(23.5 * H);
    await ctx.prisma.appointment.update({ where: { id: appointmentId }, data: { dropOffAt: second } });
    expect(await worker.runOnce(NOW)).toBe(1);

    const keys = (await logs()).map((r) => r.dedupeKey);
    expect(keys).toEqual([`reminder_24h:${appointmentId}:${first.getTime()}`, `reminder_24h:${appointmentId}:${second.getTime()}`]);
  });

  it("cancelled appointment → nothing", async () => {
    await seedAppt({ dropOffAt: at(23 * H), status: "CANCELLED" });
    await seedAppt({ dropOffAt: at(1.5 * H), status: "CANCELLED" });
    expect(await worker.runOnce(NOW)).toBe(0);
    expect(await logs()).toHaveLength(0);
  });

  it("enqueues reminder_2h in its window, with the start from the segments in WAIT mode", async () => {
    // NOW = 17:00 UTC; the segment starts 1.5 h later.
    const seg = await bookSegment(ctx.prisma, f, { startsAt: "18:30", endsAt: "19:30", staffUserId: f.staffA });
    await ctx.prisma.appointment.update({ where: { id: seg.appointmentId }, data: { bookingMode: "WAIT", createdAt: CREATED } });

    expect(await worker.runOnce(NOW)).toBe(1);

    const rows = await logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ templateKey: "appointment.reminder_2h", dedupeKey: `reminder_2h:${seg.appointmentId}:${at(1.5 * H).getTime()}` });
    expect(rows[0]!.vars).toMatchObject({ startsAtEpoch: at(1.5 * H).getTime() });
  });

  it("nothing outside the windows, for a late booking, or after the start", async () => {
    await seedAppt({ dropOffAt: at(22 * H) }); // 24 h window just closed
    await seedAppt({ dropOffAt: at(24 * H + 1) }); // 24 h window not open yet
    await seedAppt({ dropOffAt: at(5 * H) }); // between the windows
    await seedAppt({ dropOffAt: at(23 * H), createdAt: at(-1 * H) }); // booked 22 h ahead
    await seedAppt({ dropOffAt: at(-1 * H) }); // already started
    expect(await worker.runOnce(NOW)).toBe(0);
    expect(await logs()).toHaveLength(0);
  });

  it("nothing outside 08:00–21:00 location time", async () => {
    // 21:30 in New York: a start 23 h later is in the 24 h window but outside sending hours.
    const late = new Date("2026-12-02T02:30:00.000Z");
    await seedAppt({ dropOffAt: new Date(late.getTime() + 23 * H), createdAt: new Date(late.getTime() - 72 * H) });
    expect(await worker.runOnce(late)).toBe(0);
    expect(await logs()).toHaveLength(0);
  });

  it("deleted customer → nothing", async () => {
    await seedAppt({ dropOffAt: at(23 * H) });
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: NOW } });
    expect(await worker.runOnce(NOW)).toBe(0);
    expect(await logs()).toHaveLength(0);
  });

  it("the sender sends the current reminder and drops the one queued before a reschedule", async () => {
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "BOOKING_FORM", changedAt: CREATED },
    });
    const sms = ctx.app.get<FakeSmsProvider>(SMS_PROVIDER);
    sms.reset();
    const first = at(23 * H);
    const appointmentId = await seedAppt({ dropOffAt: first });
    expect(await worker.runOnce(NOW)).toBe(1);
    await ctx.prisma.appointment.update({ where: { id: appointmentId }, data: { dropOffAt: at(23.5 * H) } });
    expect(await worker.runOnce(NOW)).toBe(1);

    expect(await ctx.app.get(SenderWorker).runOnce(NOW)).toEqual({ sent: 1, skipped: 1, failed: 0 });

    const rows = await logs();
    expect(rows.map((r) => [r.status, r.error])).toEqual([
      ["SKIPPED", "start_changed"],
      ["SENT", null],
    ]);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.body).toContain("Recordatorio");
  });

  it("a location with an unknown timezone does not stop the run; only its id and the error name are logged", async () => {
    const calls: unknown[][] = [];
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(function (this: Logger, ...args: unknown[]) {
        calls.push(args);
      });
    }
    const main = await ctx.prisma.location.findUniqueOrThrow({ where: { id: f.locationId } });
    const bad = await ctx.prisma.location.create({
      data: { organizationId: f.orgId, name: "Broken", timezone: "Mars/Olympus", settings: main.settings as Prisma.InputJsonValue },
    });
    const badIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await seedAppt({ dropOffAt: at(23 * H) });
      await ctx.prisma.appointment.update({ where: { id }, data: { locationId: bad.id } });
      badIds.push(id);
    }
    const good = await seedAppt({ dropOffAt: at(23 * H) });

    expect(await worker.runOnce(NOW)).toBe(1);

    expect((await logs()).map((r) => r.appointmentId)).toEqual([good]);
    const text = calls.map((a) => a.map(String).join(" ")).join("\n");
    for (const id of badIds) expect(text).toContain(id);
    expect(text).toContain("RangeError");
    expect(text).not.toContain("Mars/Olympus");
  });

  it("returns 0 while another transaction holds the notify-reminders lock", async () => {
    await seedAppt({ dropOffAt: at(23 * H) });
    await ctx.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('notify-reminders'))::text`;
      expect(await worker.runOnce(NOW)).toBe(0);
    });
    expect(await logs()).toHaveLength(0);
    expect(await worker.runOnce(NOW)).toBe(1);
  });
});
