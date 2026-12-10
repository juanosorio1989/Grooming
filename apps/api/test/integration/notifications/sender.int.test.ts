import { Logger } from "@nestjs/common";
import type { AppointmentStatus, NotificationChannel, PetVisitStatus, Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VISIT_ETA_CHANGED_EVENT, VISIT_READY_EVENT } from "../../../src/visits/report-publish.js";
import { VISIT_RECEIVED_EVENT } from "../../../src/visits/visit-events.js";
import { ConsoleMailer } from "../../../src/mail/console.mailer.js";
import { MAILER } from "../../../src/mail/mailer.js";
import { FakeSmsProvider } from "../../../src/notifications/fake-sms.provider.js";
import { SenderWorker } from "../../../src/notifications/sender.worker.js";
import {
  SMS_PROVIDER,
  SmsInvalidRecipientError,
  SmsOptedOutError,
  SmsRejectedError,
  SmsUnavailableError,
} from "../../../src/notifications/sms-provider.js";
import { TrackingLinkService } from "../../../src/tracking/tracking-link.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { seedFixture, type Fixture } from "../helpers.js";

const TZ = "America/New_York";
const PHONE = "+13055550100";
const API = "https://api.example.test";
/** The `now` passed to the worker; seeded times are relative to it, never to the real clock. */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DROP_OFF = new Date("2026-12-02T14:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ENABLED = { SMS_NOTIFICATIONS_ENABLED: "true", API_PUBLIC_URL: API };

describe("notification sender (notification_log → SMS / email)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let worker: SenderWorker;
  let sms: FakeSmsProvider;
  let mailer: ConsoleMailer;

  async function boot(env: Record<string, string>): Promise<void> {
    ctx = await createIntegrationApp({ env });
    worker = ctx.app.get(SenderWorker);
    sms = ctx.app.get<FakeSmsProvider>(SMS_PROVIDER);
    sms.reset();
    mailer = ctx.app.get<ConsoleMailer>(MAILER);
    mailer.sent.length = 0;
  }

  beforeEach(async () => {
    await boot(ENABLED);
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  /** Appends an SMS consent row for a customer (default: the fixture's), `at` defaults to 2 h before NOW. */
  async function consent(granted: boolean, o: { orgId?: string; customerId?: string; at?: Date } = {}): Promise<void> {
    await ctx.prisma.notificationConsent.create({
      data: {
        organizationId: o.orgId ?? f.orgId,
        customerId: o.customerId ?? f.customerId,
        channel: "SMS",
        granted,
        source: granted ? "BOOKING_FORM" : "INBOUND_STOP",
        changedAt: o.at ?? new Date(NOW.getTime() - 2 * HOUR),
      },
    });
  }

  /** A DROP_OFF appointment of the fixture's customer with one visit (the fixture's pet). */
  async function seedAppt(o: { status?: AppointmentStatus; visitStatus?: PetVisitStatus; dropOffAt?: Date | null } = {}) {
    const appt = await ctx.prisma.appointment.create({
      data: {
        organizationId: f.orgId,
        locationId: f.locationId,
        customerId: f.customerId,
        status: o.status ?? "BOOKED",
        source: "ONLINE",
        bookingMode: "DROP_OFF",
        dropOffAt: o.dropOffAt === undefined ? DROP_OFF : o.dropOffAt,
      },
    });
    const visit = await ctx.prisma.petVisit.create({
      data: {
        organizationId: f.orgId,
        appointmentId: appt.id,
        petId: f.petId,
        position: 0,
        status: o.visitStatus ?? "BOOKED",
        sizeClassAtBooking: "M",
        coatTypeAtBooking: "SMOOTH",
        priceCentsQuoted: 4000,
      },
    });
    return { appointmentId: appt.id, visitId: visit.id };
  }

  interface RowOpts {
    templateKey?: string;
    channel?: NotificationChannel;
    appointmentId?: string | null;
    customerId?: string | null;
    vars?: Prisma.InputJsonObject;
    createdAt?: Date;
    nextAttemptAt?: Date;
    outboxEventId?: string | null;
    dedupeKey?: string;
    orgId?: string;
  }

  let seq = 0;
  /** A QUEUED log row, created 1 min before NOW and due at NOW unless overridden. */
  async function queue(o: RowOpts = {}): Promise<string> {
    seq += 1;
    const channel = o.channel ?? "SMS";
    const row = await ctx.prisma.notificationLog.create({
      data: {
        organizationId: o.orgId ?? f.orgId,
        appointmentId: o.appointmentId ?? null,
        customerId: o.customerId === undefined ? f.customerId : o.customerId,
        templateKey: o.templateKey ?? "appointment.confirmed",
        locale: "en",
        channel,
        provider: channel === "SMS" ? "fake" : "email",
        status: "QUEUED",
        dedupeKey: o.dedupeKey ?? `test:${seq}:${channel}`,
        vars: o.vars ?? { shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: DROP_OFF.toISOString(), readyAt: null },
        nextAttemptAt: o.nextAttemptAt ?? NOW,
        outboxEventId: o.outboxEventId ?? null,
        createdAt: o.createdAt ?? new Date(NOW.getTime() - MIN),
      },
    });
    return row.id;
  }

  const log = (id: string) => ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id } });

  async function queueConfirmed(): Promise<{ id: string; appointmentId: string }> {
    const { appointmentId } = await seedAppt();
    return { id: await queue({ appointmentId }), appointmentId };
  }

  it('sends a QUEUED confirmed row: body starts with "Wagcast:", contains /t/ link, status SENT with providerMessageId', async () => {
    await consent(true);
    const { id } = await queueConfirmed();

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });

    expect(sms.sent).toHaveLength(1);
    const msg = sms.sent[0]!;
    expect(msg.to).toBe(PHONE);
    expect(msg.body.startsWith("Wagcast:")).toBe(true);
    expect(msg.body).toMatch(/http:\/\/localhost:3000\/t\/v1\.[0-9a-f-]{36}\.\d+\.[A-Za-z0-9_-]{43}/);
    expect(msg.statusCallbackUrl).toBe(`${API}/v1/webhooks/twilio/status`);
    expect(await log(id)).toMatchObject({ status: "SENT", providerMessageId: "fake-1", attempts: 1, sentAt: NOW, error: null, nextAttemptAt: null });
  });

  it("no status callback when API_PUBLIC_URL is unset", async () => {
    await ctx.close();
    await boot({ SMS_NOTIFICATIONS_ENABLED: "true" });
    await consent(true);
    await queueConfirmed();

    await worker.runOnce(NOW);

    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.statusCallbackUrl).toBeNull();
  });

  it("flag off drops SMS rows as SKIPPED disabled (ruling R20); turning it on later sends no backlog", async () => {
    await ctx.close();
    await boot({ SMS_NOTIFICATIONS_ENABLED: "false" });
    await consent(true);
    const { id } = await queueConfirmed();
    const stale = await queue({ createdAt: new Date(NOW.getTime() - 49 * HOUR) });
    const email = await queue({
      channel: "EMAIL",
      templateKey: "customer.identity_linked",
      vars: { shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" },
    });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 2, failed: 0 });

    expect(sms.sent).toEqual([]);
    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "disabled", attempts: 0, nextAttemptAt: null });
    // Stale is checked before the kill switch (the customer check runs first).
    expect(await log(stale)).toMatchObject({ status: "SKIPPED", error: "stale" });
    // The SMS kill switch does not touch email.
    expect(await log(email)).toMatchObject({ status: "SENT" });
    expect(mailer.sent).toHaveLength(1);

    // The flag turns on: nothing old goes out.
    await ctx.close();
    await boot(ENABLED);
    expect(await worker.runOnce(new Date(NOW.getTime() + MIN))).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(sms.sent).toEqual([]);
  });

  it("a row created more than 48 h ago is SKIPPED stale and not sent", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt();
    const id = await queue({ appointmentId, createdAt: new Date(NOW.getTime() - 48 * HOUR - 1) });
    const fresh = await queue({ appointmentId, createdAt: new Date(NOW.getTime() - 48 * HOUR) });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 1, failed: 0 });

    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "stale", attempts: 0 });
    expect(await log(fresh)).toMatchObject({ status: "SENT" });
    expect(sms.sent).toHaveLength(1);
  });

  it("skips rows queued before a STOP", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const second = await queue({ appointmentId: (await seedAppt()).appointmentId });
    await consent(false, { at: new Date(NOW.getTime() - MIN / 2) });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 2, failed: 0 });

    expect(sms.sent).toEqual([]);
    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "no_consent", attempts: 0, nextAttemptAt: null });
    expect(await log(second)).toMatchObject({ status: "SKIPPED", error: "no_consent" });
  });

  it("a customer without any consent row gets no SMS, the link notice SMS included", async () => {
    const { id } = await queueConfirmed();
    const notice = await queue({ templateKey: "customer.identity_linked", vars: { shop: "Main", timezone: TZ, googleEmail: "g@example.com" } });

    await worker.runOnce(NOW);

    expect(sms.sent).toEqual([]);
    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "no_consent" });
    expect(await log(notice)).toMatchObject({ status: "SKIPPED", error: "no_consent" });
  });

  it("drops a reminder whose start time changed", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt();
    const vars = (start: Date) => ({ shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: start.toISOString(), startsAtEpoch: start.getTime() });
    const old = new Date(DROP_OFF.getTime() - HOUR);
    const changed = await queue({ templateKey: "appointment.reminder_24h", appointmentId, vars: vars(old) });
    const current = await queue({ templateKey: "appointment.reminder_24h", appointmentId, vars: vars(DROP_OFF) });
    const noEpoch = await queue({ templateKey: "appointment.reminder_2h", appointmentId, vars: { shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: DROP_OFF.toISOString() } });

    // 10:00 in New York, inside the 24 h window of DROP_OFF (NOW itself is 07:00 local).
    expect(await worker.runOnce(new Date(DROP_OFF.getTime() - 23 * HOUR))).toEqual({ sent: 1, skipped: 2, failed: 0 });

    expect(await log(changed)).toMatchObject({ status: "SKIPPED", error: "start_changed" });
    expect(await log(noEpoch)).toMatchObject({ status: "SKIPPED", error: "start_changed" });
    expect(await log(current)).toMatchObject({ status: "SENT" });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.body).toContain("Reminder");
  });

  it("never sends a reminder late: after its window or outside 08:00–21:00 location time → window_closed", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt();
    const vars = { shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: DROP_OFF.toISOString(), startsAtEpoch: DROP_OFF.getTime() };
    const twoH = await queue({ templateKey: "appointment.reminder_2h", appointmentId, vars });
    // DROP_OFF − 30 min = 08:30 New York: in sending hours, but past start − 1 h.
    expect(await worker.runOnce(new Date(DROP_OFF.getTime() - 30 * MIN))).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(twoH)).toMatchObject({ status: "SKIPPED", error: "window_closed" });

    const { appointmentId: lateId } = await seedAppt({ dropOffAt: new Date("2026-12-03T02:30:00.000Z") }); // 21:30 New York
    const lateStart = new Date("2026-12-03T02:30:00.000Z");
    const day = await queue({
      templateKey: "appointment.reminder_24h",
      appointmentId: lateId,
      vars: { ...vars, startsAt: lateStart.toISOString(), startsAtEpoch: lateStart.getTime() },
    });
    // 22:00 New York the day before: inside [start − 24 h, start − 22 h) but after 21:00.
    expect(await worker.runOnce(new Date("2026-12-02T03:00:00.000Z"))).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(day)).toMatchObject({ status: "SKIPPED", error: "window_closed" });
    expect(sms.sent).toEqual([]);
  });

  it("sends a reminder inside its window and sending hours", async () => {
    await consent(true);
    const start = new Date("2026-12-02T18:00:00.000Z"); // 13:00 New York
    const { appointmentId } = await seedAppt({ dropOffAt: start });
    const id = await queue({
      templateKey: "appointment.reminder_2h",
      appointmentId,
      vars: { shop: "Main", timezone: TZ, petNames: ["Max"], startsAt: start.toISOString(), startsAtEpoch: start.getTime() },
    });

    expect(await worker.runOnce(new Date(start.getTime() - 90 * MIN))).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(await log(id)).toMatchObject({ status: "SENT" });
  });

  it("deleted customer → SKIPPED", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const email = await queue({
      channel: "EMAIL",
      templateKey: "customer.identity_linked",
      vars: { shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" },
    });
    const orphan = await queue({ customerId: null });
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: new Date(NOW.getTime() - MIN) } });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 3, failed: 0 });

    expect(sms.sent).toEqual([]);
    expect(mailer.sent).toEqual([]);
    for (const r of [id, email, orphan]) expect(await log(r)).toMatchObject({ status: "SKIPPED", error: "customer_deleted" });
  });

  it("appointment or visit state changed → SKIPPED not_relevant; a READY visit's notice is sent", async () => {
    await consent(true);
    const cancelled = await seedAppt({ status: "CANCELLED", visitStatus: "CANCELLED" });
    const confirmed = await queue({ appointmentId: cancelled.appointmentId });
    const ready = await seedAppt({ status: "IN_SHOP", visitStatus: "READY" });
    const notReady = await seedAppt({ status: "IN_SHOP", visitStatus: "IN_PROGRESS" });
    const outbox = async (visitId: string) =>
      (await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type: VISIT_READY_EVENT, payload: { visitId }, processedAt: NOW } })).id;
    const visitVars = { shop: "Main", timezone: TZ, petName: "Max" };
    const sent = await queue({ templateKey: "visit.ready", appointmentId: ready.appointmentId, outboxEventId: await outbox(ready.visitId), vars: visitVars });
    const stale = await queue({ templateKey: "visit.ready", appointmentId: notReady.appointmentId, outboxEventId: await outbox(notReady.visitId), vars: visitVars });
    const noEvent = await queue({ templateKey: "visit.ready", appointmentId: ready.appointmentId, vars: visitVars });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 3, failed: 0 });

    expect(await log(confirmed)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
    expect(await log(stale)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
    expect(await log(noEvent)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
    expect(await log(sent)).toMatchObject({ status: "SENT" });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.body).toContain("/t/");
  });

  it("no tracking link (appointment without a start time) → SKIPPED no_link", async () => {
    await consent(true);
    const { appointmentId, visitId } = await seedAppt({ dropOffAt: null, status: "IN_SHOP", visitStatus: "READY" });
    const ev = await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type: VISIT_READY_EVENT, payload: { visitId }, processedAt: NOW } });
    const id = await queue({ templateKey: "visit.ready", appointmentId, outboxEventId: ev.id, vars: { shop: "Main", timezone: TZ, petName: "Max" } });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 1, failed: 0 });

    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "no_link" });
    expect(sms.sent).toEqual([]);
  });

  it("SmsUnavailableError → QUEUED, attempts 1, next_attempt_at +1 min; fifth failure → FAILED", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const backoffMin = [1, 5, 15, 60];
    let t = NOW;
    for (let attempt = 1; attempt <= 4; attempt++) {
      // A non-typed error counts as unavailable too.
      sms.failNext(attempt === 2 ? new Error("socket hang up") : new SmsUnavailableError("Twilio Messaging send failed: 503"));
      expect(await worker.runOnce(t)).toEqual({ sent: 0, skipped: 0, failed: 1 });
      const next = new Date(t.getTime() + backoffMin[attempt - 1]! * MIN);
      expect(await log(id)).toMatchObject({ status: "QUEUED", attempts: attempt, nextAttemptAt: next, error: "unavailable", sentAt: null });
      // Not due before the backoff ends.
      expect(await worker.runOnce(new Date(next.getTime() - 1))).toEqual({ sent: 0, skipped: 0, failed: 0 });
      t = next;
    }
    sms.failNext(new SmsUnavailableError("Twilio Messaging send failed: 429"));
    expect(await worker.runOnce(t)).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(await log(id)).toMatchObject({ status: "FAILED", attempts: 5, nextAttemptAt: null, error: "unavailable" });
    expect(sms.sent).toEqual([]);
  });

  it("a retried row is sent on the next attempt", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    sms.failNext(new SmsUnavailableError("Twilio Messaging send failed: 503"));
    await worker.runOnce(NOW);

    expect(await worker.runOnce(new Date(NOW.getTime() + MIN))).toEqual({ sent: 1, skipped: 0, failed: 0 });

    expect(await log(id)).toMatchObject({ status: "SENT", attempts: 2, error: null, sentAt: new Date(NOW.getTime() + MIN) });
    expect(sms.sent).toHaveLength(1);
  });

  it("SmsInvalidRecipientError and SmsRejectedError → FAILED with the code, no retry", async () => {
    await consent(true);
    const invalid = (await queueConfirmed()).id;
    sms.failNext(new SmsInvalidRecipientError("Twilio Messaging send failed: 400 (21211)"));
    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 1 });
    const rejected = (await queueConfirmed()).id;
    sms.failNext(new SmsRejectedError("Twilio Messaging send failed: 400 (30007)"));
    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 1 });

    expect(await log(invalid)).toMatchObject({ status: "FAILED", error: "invalid_recipient", attempts: 1, nextAttemptAt: null });
    expect(await log(rejected)).toMatchObject({ status: "FAILED", error: "rejected", attempts: 1, nextAttemptAt: null });
    expect(await worker.runOnce(new Date(NOW.getTime() + 2 * HOUR))).toEqual({ sent: 0, skipped: 0, failed: 0 });
  });

  it("SmsOptedOutError → FAILED and consent off for every customer with that phone in two orgs", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const third = await seedFixture(ctx.prisma, { slug: "third-salon" });
    const fourth = await seedFixture(ctx.prisma, { slug: "fourth-salon" });
    await consent(true);
    await consent(true, { orgId: other.orgId, customerId: other.customerId });
    // `third` has no consent row at all (gets an opt-out row as evidence); `fourth` already opted out.
    await consent(false, { orgId: fourth.orgId, customerId: fourth.customerId });
    const { id } = await queueConfirmed();
    sms.failNext(new SmsOptedOutError("Twilio Messaging send failed: 400 (21610)"));

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 1 });

    expect(await log(id)).toMatchObject({ status: "FAILED", error: "opted_out", attempts: 1, nextAttemptAt: null });
    const latest = (orgId: string, customerId: string) =>
      ctx.prisma.notificationConsent.findFirst({ where: { organizationId: orgId, customerId, channel: "SMS" }, orderBy: [{ changedAt: "desc" }, { id: "desc" }] });
    for (const [orgId, customerId] of [
      [f.orgId, f.customerId],
      [other.orgId, other.customerId],
      [third.orgId, third.customerId],
    ] as const) {
      expect(await latest(orgId, customerId)).toMatchObject({ granted: false, source: "INBOUND_STOP" });
    }
    expect(await ctx.prisma.notificationConsent.count({ where: { customerId: fourth.customerId } })).toBe(1);
    const audits = await ctx.prisma.auditLog.findMany({ where: { action: "customer.consent" } });
    expect(audits).toHaveLength(3);
    for (const a of audits) {
      expect(a).toMatchObject({ actorType: "SYSTEM", actorId: null, entity: "customer" });
      expect(a.after).toEqual({ channel: "SMS", granted: false, source: "INBOUND_STOP" });
    }
  });

  it("identity_linked EMAIL row goes to vars.to through the console mailer", async () => {
    // No SMS consent: the email channel does not need it.
    const id = await queue({
      channel: "EMAIL",
      templateKey: "customer.identity_linked",
      vars: { shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" },
    });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });

    expect(sms.sent).toEqual([]);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: "ana@example.com", subject: "Google account linked to your Main profile" });
    expect(mailer.sent[0]!.text).toContain("g@example.com");
    expect(mailer.sent[0]!.text).toContain("http://localhost:3000/me/profile");
    expect(await log(id)).toMatchObject({ status: "SENT", attempts: 1, sentAt: NOW, providerMessageId: null });
  });

  it("a mailer error is retried with backoff", async () => {
    const id = await queue({
      channel: "EMAIL",
      templateKey: "customer.identity_linked",
      vars: { shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" },
    });
    vi.spyOn(mailer, "send").mockRejectedValueOnce(new Error("Resend send failed: 503"));

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 1 });

    expect(await log(id)).toMatchObject({ status: "QUEUED", attempts: 1, nextAttemptAt: new Date(NOW.getTime() + MIN), error: "unavailable" });
  });

  it("an unexpected error during the rechecks leaves the row QUEUED with the 2 min claim, attempts unchanged", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const ok = (await queueConfirmed()).id;
    vi.spyOn(ctx.app.get(TrackingLinkService), "linkForOrg").mockRejectedValueOnce(new Error("db down"));

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });

    expect(await log(id)).toMatchObject({ status: "QUEUED", attempts: 0, nextAttemptAt: new Date(NOW.getTime() + 2 * MIN) });
    expect(await log(ok)).toMatchObject({ status: "SENT" });
  });

  it("no message, phone or email appears in logged output", async () => {
    const calls: unknown[][] = [];
    for (const level of ["log", "warn", "error", "debug", "verbose", "fatal"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(function (this: Logger, ...args: unknown[]) {
        calls.push(args);
      });
    }
    await consent(true);
    const sentId = (await queueConfirmed()).id;
    const retry = (await queueConfirmed()).id;
    const optedOut = (await queueConfirmed()).id;
    const rejected = (await queueConfirmed()).id;
    const broken = (await queueConfirmed()).id;
    const realSend = sms.send.bind(sms);
    const failures = new Map<number, Error>([
      [2, new SmsUnavailableError("Twilio Messaging send failed: 503")],
      [3, new SmsOptedOutError("Twilio Messaging send failed: 400 (21610)")],
      [4, new SmsRejectedError("Twilio Messaging send failed: 400 (30007)")],
      // An untyped provider error whose message carries the phone must not be logged.
      [5, new Error(`connect failed for ${PHONE}`)],
    ]);
    let n = 0;
    vi.spyOn(sms, "send").mockImplementation(async (to, body, cb) => {
      n += 1;
      const err = failures.get(n);
      if (err) throw err;
      return realSend(to, body, cb);
    });

    await worker.runOnce(NOW);

    expect(sms.sent).toHaveLength(1);
    const body = sms.sent[0]!.body;
    const text = calls.map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(" ")).join("\n");
    // The spy saw the worker's own lines (row ids), so the absence checks below mean something.
    for (const id of [sentId, retry, optedOut, rejected, broken]) expect(text).toContain(id);
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain("3055550100");
    expect(text).not.toContain(body);
    expect(text).not.toContain("Wagcast:");
    expect(text).not.toContain("/t/");
    expect(text).not.toContain("Max");
  });

  it("a second run during the first run's sends claims nothing (the claim itself prevents a double send)", async () => {
    await consent(true);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await queueConfirmed()).id);
    const realSend = sms.send.bind(sms);
    let inSend!: () => void;
    const aSending = new Promise<void>((r) => (inSend = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let calls = 0;
    vi.spyOn(sms, "send").mockImplementation(async (to, body, cb) => {
      calls += 1;
      if (calls === 1) {
        inSend();
        await released;
      }
      return realSend(to, body, cb);
    });

    // A is inside its first send: its claim transaction has committed and released the advisory lock.
    const a = worker.runOnce(NOW);
    await aSending;
    for (const id of ids) expect(await log(id)).toMatchObject({ status: "QUEUED", nextAttemptAt: new Date(NOW.getTime() + 2 * MIN) });
    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(calls).toBe(1);
    release();

    expect(await a).toEqual({ sent: 3, skipped: 0, failed: 0 });
    expect(sms.sent).toHaveLength(3);
    for (const id of ids) expect(await log(id)).toMatchObject({ status: "SENT", attempts: 1 });
  });

  it("two concurrent runOnce send each row once", async () => {
    await consent(true);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await queueConfirmed()).id);

    const [a, b] = await Promise.all([worker.runOnce(NOW), worker.runOnce(NOW)]);

    expect(a.sent + b.sent).toBe(5);
    expect(sms.sent).toHaveLength(5);
    for (const id of ids) expect(await log(id)).toMatchObject({ status: "SENT", attempts: 1 });
  });

  it("no send starts after the claim window: slow rechecks hold the row with its claim", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    let t = 1_000_000;
    worker.wallClock = () => t;
    // The rechecks take longer than the window (90 s) before the provider call.
    const links = ctx.app.get(TrackingLinkService);
    const realLink = links.linkForOrg.bind(links);
    vi.spyOn(links, "linkForOrg").mockImplementation(async (orgId, apptId) => {
      t += 91_000;
      return realLink(orgId, apptId);
    });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 0, failed: 0 });

    expect(sms.sent).toEqual([]);
    expect(await log(id)).toMatchObject({ status: "QUEUED", attempts: 0, nextAttemptAt: new Date(NOW.getTime() + 2 * MIN), error: null });
  });

  it("no email starts after the claim window either; later rows of the batch keep their claim", async () => {
    let t = 1_000_000;
    worker.wallClock = () => t;
    const emailVars = { shop: "Main", timezone: TZ, googleEmail: "g@example.com", to: "ana@example.com" };
    const first = await queue({ channel: "EMAIL", templateKey: "customer.identity_linked", vars: emailVars, createdAt: new Date(NOW.getTime() - 3 * MIN) });
    const second = await queue({ channel: "EMAIL", templateKey: "customer.identity_linked", vars: emailVars, createdAt: new Date(NOW.getTime() - 2 * MIN) });
    // The first email's send is slow: the window ends while it runs.
    const realMail = mailer.send.bind(mailer);
    vi.spyOn(mailer, "send").mockImplementation(async (m) => {
      t += 91_000;
      return realMail(m);
    });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });

    expect(await log(first)).toMatchObject({ status: "SENT" });
    expect(await log(second)).toMatchObject({ status: "QUEUED", attempts: 0, nextAttemptAt: new Date(NOW.getTime() + 2 * MIN) });
    expect(mailer.sent).toHaveLength(1);
  });

  it("a row skipped while its SMS was being sent keeps its status but records the provider id and time", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const realSend = sms.send.bind(sms);
    vi.spyOn(sms, "send").mockImplementation(async (to, body, cb) => {
      // e.g. DELETE /me skips the queued rows meanwhile.
      await ctx.prisma.notificationLog.update({ where: { id }, data: { status: "SKIPPED", error: "customer_deleted", nextAttemptAt: null } });
      return realSend(to, body, cb);
    });

    await worker.runOnce(NOW);

    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "customer_deleted", attempts: 0, providerMessageId: "fake-1", sentAt: NOW });
  });

  /** A processed outbox event naming the visit (visit notices read their visit from it). */
  const visitEvent = async (type: string, visitId: string) =>
    (await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type, payload: { visitId }, processedAt: NOW } })).id;

  it("ruling R21: visit.received for a picked-up visit → SKIPPED not_relevant", async () => {
    await consent(true);
    const { appointmentId, visitId } = await seedAppt({ status: "COMPLETED", visitStatus: "PICKED_UP" });
    const id = await queue({ templateKey: "visit.received", appointmentId, outboxEventId: await visitEvent(VISIT_RECEIVED_EVENT, visitId), vars: { shop: "Main", timezone: TZ, petName: "Max" } });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
    expect(sms.sent).toEqual([]);
  });

  it("ruling R21: a confirmation for a start already past → SKIPPED not_relevant", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt({ dropOffAt: new Date(NOW.getTime() - HOUR) });
    const id = await queue({ appointmentId });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(id)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
  });

  it("ruling R21: a confirmation queued before a move shows the current time, ready time and pets", async () => {
    await consent(true);
    const { id, appointmentId } = await queueConfirmed(); // vars: 9:00 AM, no ready time
    const moved = new Date("2026-12-02T16:00:00.000Z"); // 11:00 AM New York
    await ctx.prisma.appointment.update({
      where: { id: appointmentId },
      data: { dropOffAt: moved, estimatedReadyAt: new Date("2026-12-02T18:30:00.000Z") },
    });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });

    const body = sms.sent[0]!.body;
    expect(body).toContain("11:00 AM");
    expect(body).toContain("Ready around 1:30 PM.");
    expect(body).not.toContain("9:00 AM");
    expect(await log(id)).toMatchObject({ status: "SENT" });
  });

  it("ruling R21: an ETA notice whose time is no longer the visit's notified ETA → SKIPPED superseded", async () => {
    await consent(true);
    const eta = new Date("2026-12-01T15:00:00.000Z");
    const { appointmentId, visitId } = await seedAppt({ status: "IN_SHOP", visitStatus: "IN_PROGRESS" });
    await ctx.prisma.petVisit.update({ where: { id: visitId }, data: { etaNotifiedEta: eta } });
    const ev = await visitEvent(VISIT_ETA_CHANGED_EVENT, visitId);
    const vars = (readyAt: Date) => ({ shop: "Main", timezone: TZ, petName: "Max", readyAt: readyAt.toISOString() });
    const old = await queue({ templateKey: "visit.eta_changed", appointmentId, outboxEventId: ev, vars: vars(new Date(eta.getTime() - 30 * MIN)) });
    const current = await queue({ templateKey: "visit.eta_changed", appointmentId, outboxEventId: ev, vars: vars(eta) });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 1, failed: 0 });
    expect(await log(old)).toMatchObject({ status: "SKIPPED", error: "superseded" });
    expect(await log(current)).toMatchObject({ status: "SENT" });
  });

  it("ruling R23: a late row of a deleted customer is scrubbed even when stale or while the switch is off", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt();
    const stale = await queue({ appointmentId, createdAt: new Date(NOW.getTime() - 49 * HOUR) });
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: new Date(NOW.getTime() - MIN) } });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(stale)).toMatchObject({ status: "SKIPPED", error: "customer_deleted", customerId: null });
    expect((await log(stale)).vars).toEqual({});

    await ctx.close();
    await boot({ SMS_NOTIFICATIONS_ENABLED: "false" });
    const off = await queue({ appointmentId });
    expect(await worker.runOnce(NOW)).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(await log(off)).toMatchObject({ status: "SKIPPED", error: "customer_deleted", customerId: null });
    expect((await log(off)).vars).toEqual({});
  });

  it("ruling R23: a link notice keeps no emails once final (sent, skipped or failed)", async () => {
    await consent(true);
    const linkVars = { shop: "Main", timezone: TZ, googleEmail: "g@example.com" };
    const smsSent = await queue({ templateKey: "customer.identity_linked", vars: linkVars });
    const emailSent = await queue({ channel: "EMAIL", templateKey: "customer.identity_linked", vars: { ...linkVars, to: "ana@example.com" } });
    const emailFailed = await queue({ channel: "EMAIL", templateKey: "customer.identity_linked", vars: { shop: "Main", timezone: TZ, to: "ana@example.com" } });
    const skipped = await queue({ templateKey: "customer.identity_linked", vars: linkVars, createdAt: new Date(NOW.getTime() - 49 * HOUR) });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 2, skipped: 1, failed: 1 });

    expect(await log(smsSent)).toMatchObject({ status: "SENT" });
    expect(await log(emailSent)).toMatchObject({ status: "SENT" });
    expect(await log(emailFailed)).toMatchObject({ status: "FAILED", error: "render_failed" });
    expect(await log(skipped)).toMatchObject({ status: "SKIPPED", error: "stale" });
    for (const r of [smsSent, emailSent, emailFailed, skipped]) expect((await log(r)).vars).toEqual({});
    expect(sms.sent[0]!.body).toContain("g@example.com");
  });

  it("a reminder whose vars have a missing or unknown timezone → SKIPPED window_closed", async () => {
    await consent(true);
    const start = new Date("2026-12-02T18:00:00.000Z");
    const { appointmentId } = await seedAppt({ dropOffAt: start });
    const base = { shop: "Main", petNames: ["Max"], startsAt: start.toISOString(), startsAtEpoch: start.getTime() };
    const unknown = await queue({ templateKey: "appointment.reminder_2h", appointmentId, vars: { ...base, timezone: "Mars/Olympus" } });
    const missing = await queue({ templateKey: "appointment.reminder_2h", appointmentId, vars: base });

    expect(await worker.runOnce(new Date(start.getTime() - 90 * MIN))).toEqual({ sent: 0, skipped: 2, failed: 0 });
    expect(await log(unknown)).toMatchObject({ status: "SKIPPED", error: "window_closed" });
    expect(await log(missing)).toMatchObject({ status: "SKIPPED", error: "window_closed" });
  });

  it("the SENT write is retried after a database error, so the row is not sent again", async () => {
    await consent(true);
    const { id } = await queueConfirmed();
    const real = ctx.prisma.notificationLog.updateMany.bind(ctx.prisma.notificationLog);
    vi.spyOn(ctx.prisma.notificationLog, "updateMany").mockRejectedValueOnce(new Error("connection reset")).mockImplementation(real);

    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(await log(id)).toMatchObject({ status: "SENT", attempts: 1 });
    expect(sms.sent).toHaveLength(1);
  });

  it("takes at most 20 due rows per run, oldest first; rows not yet due wait", async () => {
    await consent(true);
    const { appointmentId } = await seedAppt();
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await queue({ appointmentId, createdAt: new Date(NOW.getTime() - (30 - i) * MIN) }));
    const later = await queue({ appointmentId, nextAttemptAt: new Date(NOW.getTime() + MIN) });

    expect(await worker.runOnce(NOW)).toEqual({ sent: 20, skipped: 0, failed: 0 });

    expect(await log(ids[20]!)).toMatchObject({ status: "QUEUED" });
    expect(await log(later)).toMatchObject({ status: "QUEUED", attempts: 0 });
    expect(await worker.runOnce(NOW)).toEqual({ sent: 1, skipped: 0, failed: 0 });
  });
});
