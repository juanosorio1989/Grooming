import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { IdSchema } from "@grooming/contracts";
import type { Prisma } from "@prisma/client";
import { IDENTITY_LINKED_EVENT } from "../auth/google/identity-link.service.js";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { APPOINTMENT_BOOKED_EVENT, APPOINTMENT_CANCELLED_EVENT, APPOINTMENT_CHANGED_EVENT } from "../booking/appointments.service.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { VISIT_ETA_CHANGED_EVENT, VISIT_READY_EVENT } from "../visits/report-publish.js";
import { VISIT_RECEIVED_EVENT } from "../visits/visit-events.js";
import { appointmentVars, jsonVars } from "./notification-vars.js";
import { isRelevant } from "./relevance.js";
import type { SmsTemplateKey, TemplateVars } from "./templates.js";
import { errTag } from "./err-tag.js";

/** Outbox type → SMS template. Only these types are the dispatcher's (`media.purge` belongs to `MediaPurgeWorker`). */
export const DISPATCH_TEMPLATES: Readonly<Record<string, SmsTemplateKey>> = {
  [APPOINTMENT_BOOKED_EVENT]: "appointment.confirmed",
  [APPOINTMENT_CHANGED_EVENT]: "appointment.changed",
  [APPOINTMENT_CANCELLED_EVENT]: "appointment.cancelled",
  [VISIT_RECEIVED_EVENT]: "visit.received",
  [VISIT_ETA_CHANGED_EVENT]: "visit.eta_changed",
  [VISIT_READY_EVENT]: "visit.ready",
  [IDENTITY_LINKED_EVENT]: "customer.identity_linked",
};
const DISPATCH_TYPES = Object.keys(DISPATCH_TEMPLATES);

const BATCH = 50;
/** The outer (advisory lock) transaction's limit; past `RUN_TIMEOUT_MS - DEADLINE_MARGIN_MS` no new event is started. */
const RUN_TIMEOUT_MS = 60_000;
const DEADLINE_MARGIN_MS = 5_000;

interface OutboxRow {
  id: string;
  organization_id: string;
  type: string;
  payload: unknown;
}

/** Why an event wrote no row; logged with the event id only. */
type Plan = { rows: Prisma.NotificationLogCreateManyInput[] } | { skip: string };

/**
 * Turns notification outbox events into `notification_log` rows (status QUEUED), every
 * `NOTIFY_DISPATCH_INTERVAL_MS` (0 = never starts; tests call `runOnce`). Same pattern as
 * `KennelOverstayWorker`: unref'd timer, one tick at a time, errors logged and never thrown.
 * One run at a time across app instances: `pg_try_advisory_xact_lock(hashtext('notify-dispatch'))`
 * held in an outer transaction for the whole run.
 *
 * Each event is handled in its own transaction: the row is locked `FOR UPDATE SKIP LOCKED`
 * (still unprocessed), its log rows are inserted (`skipDuplicates` on `dedupe_key`) and it is
 * marked `processed_at = now` (a `customer.identity_linked` payload also loses `googleEmail` and
 * `notifyEmail`, ruling R18), so a failure on one event never blocks the others. When the
 * event table's rule (`isRelevant`) says skip, or the event is malformed or names a row that
 * does not exist in its organization, it is marked processed and nothing is written.
 * Consent is not checked here: the sender checks it at send time.
 * Holds one connection for the advisory-lock transaction and a second one per event, so the
 * Prisma pool needs at least 2 connections.
 */
/** `customer.identity_linked` payload keys removed when the event is processed. */
const LINK_PAYLOAD_EMAIL_KEYS = ["googleEmail", "notifyEmail"] as const;

@Injectable()
export class DispatcherWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DispatcherWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.NOTIFY_DISPATCH_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Up to 50 unprocessed notification events, oldest first. Returns the events processed (0 when another instance holds the lock). */
  async runOnce(now: Date = new Date()): Promise<number> {
    return this.prisma.$transaction(
      async (lockTx) => {
        const rows = await lockTx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('notify-dispatch')) AS locked`;
        if (rows[0]?.locked !== true) return 0;
        const ids = await lockTx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM outbox_event
          WHERE type = ANY(${DISPATCH_TYPES}::text[]) AND processed_at IS NULL
          ORDER BY created_at, id
          LIMIT ${BATCH}`;
        const deadline = Date.now() + RUN_TIMEOUT_MS - DEADLINE_MARGIN_MS;
        let done = 0;
        for (const { id } of ids) {
          if (Date.now() > deadline) {
            this.logger.warn("Notification dispatch: deadline reached; the next run picks up the remaining events");
            break;
          }
          try {
            if (await this.dispatch(id, now)) done += 1;
          } catch (err) {
            // Left unprocessed: retried next run.
            this.logger.error(`Notification dispatch failed for outbox event ${id} (${errTag(err)})`);
          }
        }
        return done;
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
      if (n > 0) this.logger.log(`Notification dispatch: ${n} event(s) processed`);
    } catch (err) {
      this.logger.error(`Notification dispatch run failed (${errTag(err)})`);
    } finally {
      this.running = false;
    }
  }

  /** One event in its own transaction. False when another transaction holds it or it is already processed. */
  private dispatch(id: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<OutboxRow[]>`
        SELECT id::text AS id, organization_id::text AS organization_id, type, payload FROM outbox_event
        WHERE id = ${id}::uuid AND processed_at IS NULL
        FOR UPDATE SKIP LOCKED`;
      if (!row) return false;
      const plan = await this.plan(tx, row, now);
      if ("skip" in plan) {
        this.logger.debug(`Outbox event ${row.id} (${row.type}): no notification (${plan.skip})`);
      } else if (plan.rows.length > 0) {
        await tx.notificationLog.createMany({ data: plan.rows, skipDuplicates: true });
      }
      // Ruling R18: the email addresses of a link notice live only until dispatch (the log rows carry
      // what the sender needs); `customerId` stays.
      await tx.$executeRaw`
        UPDATE outbox_event SET processed_at = ${now},
          payload = CASE WHEN type = ${IDENTITY_LINKED_EVENT} AND jsonb_typeof(payload) = 'object'
            THEN payload - ${[...LINK_PAYLOAD_EMAIL_KEYS]}::text[] ELSE payload END
        WHERE id = ${row.id}::uuid`;
      return true;
    });
  }

  private plan(tx: Prisma.TransactionClient, row: OutboxRow, now: Date): Promise<Plan> {
    const key = DISPATCH_TEMPLATES[row.type];
    if (key === undefined) return Promise.resolve({ skip: "unknown type" });
    switch (key) {
      case "appointment.confirmed":
      case "appointment.changed":
      case "appointment.cancelled":
        return this.planAppointment(tx, row, key, now);
      case "visit.received":
      case "visit.eta_changed":
      case "visit.ready":
        return this.planVisit(tx, row, key, now);
      case "customer.identity_linked":
        return this.planIdentityLinked(tx, row, now);
      default:
        // Reminders are queued by the reminder worker, never from the outbox.
        return Promise.resolve({ skip: "not an outbox template" });
    }
  }

  private async planAppointment(tx: Prisma.TransactionClient, row: OutboxRow, key: SmsTemplateKey, now: Date): Promise<Plan> {
    const appointmentId = idField(row.payload, "appointmentId");
    if (appointmentId === null) return { skip: "malformed payload" };
    const appt = await tx.appointment.findFirst({
      where: { id: appointmentId, organizationId: row.organization_id },
      select: {
        id: true,
        status: true,
        bookingMode: true,
        dropOffAt: true,
        estimatedReadyAt: true,
        customer: { select: { id: true, locale: true, deletedAt: true } },
        location: { select: { name: true, timezone: true } },
        segments: { select: { stage: true, startsAt: true, occupies: true } },
        petVisits: { orderBy: { position: "asc" }, select: { pet: { select: { name: true } } } },
      },
    });
    if (!appt) return { skip: "appointment not found" };
    if (!appt.customer) return { skip: "no customer" };
    const startsAt = appointmentStartsAt(appt, appt.segments);
    if (!isRelevant(key, { customerDeleted: appt.customer.deletedAt !== null, appointment: { status: appt.status, startsAt } }, now)) {
      return { skip: "not relevant" };
    }
    const vars = appointmentVars(appt.location, appt.petVisits, startsAt);
    if (vars === null) return { skip: "no start time or pets" };
    if (key !== "appointment.cancelled") {
      vars.readyAt = appt.bookingMode === "DROP_OFF" ? (appt.estimatedReadyAt?.toISOString() ?? null) : null;
    }
    return {
      rows: [this.smsRow(row, now, { key, locale: appt.customer.locale, vars, appointmentId: appt.id, customerId: appt.customer.id })],
    };
  }

  private async planVisit(tx: Prisma.TransactionClient, row: OutboxRow, key: SmsTemplateKey, now: Date): Promise<Plan> {
    const visitId = idField(row.payload, "visitId");
    if (visitId === null) return { skip: "malformed payload" };
    const visit = await tx.petVisit.findFirst({
      where: { id: visitId, organizationId: row.organization_id },
      select: {
        id: true,
        status: true,
        etaNotifiedEta: true,
        pet: { select: { name: true } },
        appointment: {
          select: {
            id: true,
            customer: { select: { id: true, locale: true, deletedAt: true } },
            location: { select: { name: true, timezone: true } },
          },
        },
      },
    });
    if (!visit) return { skip: "visit not found" };
    const customer = visit.appointment.customer;
    if (!customer) return { skip: "no customer" };
    if (!isRelevant(key, { customerDeleted: customer.deletedAt !== null, visit: { status: visit.status } }, now)) {
      return { skip: "not relevant" };
    }
    if (!visit.pet) return { skip: "no pet" };
    const loc = visit.appointment.location;
    const vars: TemplateVars = { shop: loc.name, timezone: loc.timezone, petName: visit.pet.name };
    if (key === "visit.eta_changed") {
      if (visit.etaNotifiedEta === null) return { skip: "no notified ETA" };
      vars.readyAt = visit.etaNotifiedEta.toISOString();
    }
    return {
      rows: [
        this.smsRow(row, now, { key, locale: customer.locale, vars, appointmentId: visit.appointment.id, customerId: customer.id, visitId: visit.id }),
      ],
    };
  }

  /** SMS row, plus an EMAIL row (`vars.to`) when the event carries `notifyEmail`. Shop = the organization's default (first) location. */
  private async planIdentityLinked(tx: Prisma.TransactionClient, row: OutboxRow, now: Date): Promise<Plan> {
    const customerId = idField(row.payload, "customerId");
    const googleEmail = stringField(row.payload, "googleEmail");
    if (customerId === null || googleEmail === null) return { skip: "malformed payload" };
    const notifyEmail = stringField(row.payload, "notifyEmail");
    const customer = await tx.customer.findFirst({
      where: { id: customerId, organizationId: row.organization_id },
      select: { id: true, locale: true, deletedAt: true },
    });
    if (!customer) return { skip: "customer not found" };
    const key: SmsTemplateKey = "customer.identity_linked";
    if (!isRelevant(key, { customerDeleted: customer.deletedAt !== null }, now)) return { skip: "not relevant" };
    // Same choice as `LocationService.getDefault` (the request-scoped default location).
    const loc = await tx.location.findFirst({
      where: { organizationId: row.organization_id },
      orderBy: { createdAt: "asc" },
      select: { name: true, timezone: true },
    });
    if (!loc) return { skip: "no location" };
    const vars: TemplateVars = { shop: loc.name, timezone: loc.timezone, googleEmail };
    const common = { key, locale: customer.locale, appointmentId: null, customerId: customer.id };
    const rows = [this.smsRow(row, now, { ...common, vars })];
    if (notifyEmail !== null) {
      rows.push({
        ...this.baseRow(row, now, common),
        channel: "EMAIL",
        provider: "email",
        dedupeKey: `outbox:${row.id}:EMAIL`,
        vars: jsonVars({ ...vars, to: notifyEmail }),
      });
    }
    return { rows };
  }

  private smsRow(row: OutboxRow, now: Date, m: RowMeta & { vars: TemplateVars; visitId?: string }): Prisma.NotificationLogCreateManyInput {
    return {
      ...this.baseRow(row, now, m),
      channel: "SMS",
      provider: this.env.SMS_PROVIDER,
      dedupeKey: m.visitId === undefined ? `outbox:${row.id}:SMS` : `outbox:${row.id}:SMS:${m.visitId}`,
      vars: jsonVars(m.vars),
    };
  }

  private baseRow(row: OutboxRow, now: Date, m: RowMeta) {
    return {
      organizationId: row.organization_id,
      appointmentId: m.appointmentId,
      customerId: m.customerId,
      templateKey: m.key,
      locale: m.locale,
      status: "QUEUED" as const,
      nextAttemptAt: now,
      outboxEventId: row.id,
    };
  }
}

interface RowMeta {
  key: SmsTemplateKey;
  locale: string;
  appointmentId: string | null;
  customerId: string;
}

function stringField(payload: unknown, name: string): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const v = (payload as Record<string, unknown>)[name];
  return typeof v === "string" && v !== "" ? v : null;
}

/** A UUID field of the payload, or null (a non-UUID would fail the `uuid` cast and abort the transaction). */
function idField(payload: unknown, name: string): string | null {
  const v = stringField(payload, name);
  return v !== null && IdSchema.safeParse(v).success ? v : null;
}
