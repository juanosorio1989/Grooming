import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { MINUTE } from "@grooming/datetime";
import type { Prisma } from "@prisma/client";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { appointmentVars, jsonVars } from "./notification-vars.js";
import { isRelevant } from "./relevance.js";
import { localHourAt, reminderDue, type ReminderKind } from "./reminder-window.js";
import type { SmsTemplateKey } from "./templates.js";
import { errTag } from "./err-tag.js";

type Candidate = Awaited<ReturnType<ReminderWorker["candidates"]>>[number];

const KINDS: readonly { kind: ReminderKind; key: SmsTemplateKey }[] = [
  { kind: "24h", key: "appointment.reminder_24h" },
  { kind: "2h", key: "appointment.reminder_2h" },
];

/** Candidate appointments start in `(now, now + LOOKAHEAD]`: the 24 h window opens at `start − 24 h`. */
const LOOKAHEAD_MS = 24 * 60 * MINUTE;
/** Appointments per `findMany` / `createMany` page. */
const PAGE = 200;
const RUN_TIMEOUT_MS = 60_000;

/**
 * Queues appointment reminders (`appointment.reminder_24h` / `_2h`) as `notification_log` rows
 * (status QUEUED); `SenderWorker` sends them. Every `REMINDER_WORKER_INTERVAL_MS` (0 = never
 * starts; tests call `runOnce`). Same worker pattern as `DispatcherWorker`: unref'd timer, one
 * tick at a time, errors logged and never thrown, one run at a time across app instances
 * (`pg_try_advisory_xact_lock(hashtext('notify-reminders'))` held for the whole run).
 *
 * Reads `BOOKED` appointments of non-deleted customers whose start (`appointmentStartsAt`) is in
 * `(now, now + 24 h]`; for each kind that `reminderDue` says is due (windows and 08:00–21:00
 * location time) it inserts one row with `dedupe_key = reminder_<kind>:<appointmentId>:<startsAtEpoch>`
 * (`createMany({ skipDuplicates: true })`), so later runs in the same window insert nothing and a
 * reschedule (new start) gets a new key. No rows are claimed here, so no row locks are taken: the
 * advisory lock and the unique dedupe key are enough. Consent is not checked here: the sender
 * checks it at send time (as for the dispatcher's rows). An appointment that cannot be planned (e.g.
 * its location has an unknown timezone) is logged by id with the error name and skipped.
 */
@Injectable()
export class ReminderWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ReminderWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.REMINDER_WORKER_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Returns the reminder rows inserted (0 when another instance holds the lock). */
  async runOnce(now: Date = new Date()): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('notify-reminders')) AS locked`;
        if (rows[0]?.locked !== true) return 0;
        let inserted = 0;
        let cursor: string | undefined;
        for (;;) {
          const page = await this.candidates(tx, now, cursor);
          if (page.length === 0) break;
          cursor = page[page.length - 1]!.id;
          const data = page.flatMap((a) => this.planSafely(a, now));
          if (data.length > 0) inserted += (await tx.notificationLog.createMany({ data, skipDuplicates: true })).count;
          if (page.length < PAGE) break;
        }
        return inserted;
      },
      { timeout: RUN_TIMEOUT_MS, maxWait: RUN_TIMEOUT_MS },
    );
  }

  /** The interval body: skips while a run is in progress, logs errors and never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.runOnce();
      if (n > 0) this.logger.log(`Reminders: ${n} row(s) queued`);
    } catch (err) {
      this.logger.error(`Reminder run failed (${errTag(err)})`);
    } finally {
      this.running = false;
    }
  }

  /**
   * A page of `BOOKED` appointments of non-deleted customers with a drop-off time or a segment
   * starting in `(now, now + 24 h]`, by id. A superset of the ones whose `appointmentStartsAt`
   * is in that range (the start is the drop-off time or one segment's start); `plan` filters exactly.
   */
  private candidates(tx: Prisma.TransactionClient, now: Date, cursor: string | undefined) {
    const range = { gt: now, lte: new Date(now.getTime() + LOOKAHEAD_MS) };
    return tx.appointment.findMany({
      where: {
        status: "BOOKED",
        customer: { is: { deletedAt: null } },
        OR: [{ bookingMode: "DROP_OFF", dropOffAt: range }, { segments: { some: { startsAt: range } } }],
        ...(cursor === undefined ? {} : { id: { gt: cursor } }),
      },
      orderBy: { id: "asc" },
      take: PAGE,
      select: {
        id: true,
        organizationId: true,
        status: true,
        bookingMode: true,
        dropOffAt: true,
        createdAt: true,
        customer: { select: { id: true, locale: true, deletedAt: true } },
        location: { select: { name: true, timezone: true } },
        segments: { select: { stage: true, startsAt: true, occupies: true } },
        petVisits: { orderBy: { position: "asc" }, select: { pet: { select: { name: true } } } },
      },
    });
  }

  /** `plan`, but one bad appointment (e.g. an unknown location timezone) is logged and skipped, never stops the run. */
  private planSafely(a: Candidate, now: Date): Prisma.NotificationLogCreateManyInput[] {
    try {
      return this.plan(a, now);
    } catch (err) {
      this.logger.error(`Reminders: appointment ${a.id} skipped (${errTag(err)})`);
      return [];
    }
  }

  private plan(a: Awaited<ReturnType<ReminderWorker["candidates"]>>[number], now: Date): Prisma.NotificationLogCreateManyInput[] {
    const customer = a.customer;
    if (!customer) return [];
    const startsAt = appointmentStartsAt(a, a.segments);
    if (startsAt === null || startsAt.getTime() <= now.getTime() || startsAt.getTime() > now.getTime() + LOOKAHEAD_MS) return [];
    const hour = localHourAt(now.getTime(), a.location.timezone);
    const due = KINDS.filter(
      ({ kind, key }) =>
        reminderDue(kind, { startsAt: startsAt.getTime(), createdAt: a.createdAt.getTime() }, now.getTime(), hour) &&
        isRelevant(key, { customerDeleted: customer.deletedAt !== null, appointment: { status: a.status, startsAt } }, now),
    );
    if (due.length === 0) return [];
    const base = appointmentVars(a.location, a.petVisits, startsAt);
    if (base === null) return [];
    const startsAtEpoch = startsAt.getTime();
    return due.map(({ kind, key }) => ({
      organizationId: a.organizationId,
      appointmentId: a.id,
      customerId: customer.id,
      templateKey: key,
      locale: customer.locale,
      status: "QUEUED" as const,
      channel: "SMS" as const,
      provider: this.env.SMS_PROVIDER,
      dedupeKey: `reminder_${kind}:${a.id}:${startsAtEpoch}`,
      vars: jsonVars({ ...base, startsAtEpoch }),
      nextAttemptAt: now,
    }));
  }
}
