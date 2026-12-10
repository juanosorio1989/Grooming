import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import type { Locale } from "@grooming/contracts";
import { IdSchema } from "@grooming/contracts";
import type { NotificationStatus, Prisma } from "@prisma/client";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { ENV, type Env } from "../config/env.js";
import { MAILER, type Mailer } from "../mail/mailer.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TrackingLinkService } from "../tracking/tracking-link.service.js";
import { ConsentService } from "./consent.service.js";
import { appointmentVars } from "./notification-vars.js";
import { isRelevant, type RelevanceState } from "./relevance.js";
import { localHourAt, REMINDER_KIND_OF, reminderStillSendable, type ReminderKind } from "./reminder-window.js";
import {
  SMS_PROVIDER,
  SmsInvalidRecipientError,
  SmsOptedOutError,
  SmsRejectedError,
  SmsUnavailableError,
  type SmsProvider,
} from "./sms-provider.js";
import { renderLinkNoticeEmail, renderSms, type SmsTemplateKey, type TemplateVars } from "./templates.js";
import { trackingUrl } from "./tracking-url.js";
import { errTag } from "./err-tag.js";

const BATCH = 20;
const MIN_MS = 60_000;
/** A row older than this is dropped (`stale`), so a backlog never goes out late. */
const STALE_MS = 48 * 60 * MIN_MS;
/** The claim: `next_attempt_at = now + 2 min` before sending, so a crash mid-run does not resend at once. */
const CLAIM_MS = 2 * MIN_MS;
/**
 * No new row is started once this much real time has passed since the claim, so every send
 * (provider timeout 10 s) ends well before the claim expires and another run could take the row.
 */
const SEND_WINDOW_MS = CLAIM_MS - 30_000;
/** Retry delay after failed attempt 1, 2, 3, 4; the 5th failure is final. */
const BACKOFF_MIN = [1, 5, 15, 60] as const;
const MAX_ATTEMPTS = 5;
/** Tries of the final SENT write: a DB blip after the provider accepted the message must not cause a resend. */
const SENT_WRITE_TRIES = 3;

const TEMPLATE_KEYS: ReadonlySet<string> = new Set<SmsTemplateKey>([
  "appointment.confirmed",
  "appointment.reminder_24h",
  "appointment.reminder_2h",
  "appointment.changed",
  "appointment.cancelled",
  "visit.received",
  "visit.eta_changed",
  "visit.ready",
  "customer.identity_linked",
]);
const VISIT_TEMPLATES: ReadonlySet<SmsTemplateKey> = new Set(["visit.received", "visit.eta_changed", "visit.ready"]);
/** Templates whose times and pets are rebuilt from the current appointment at send time (ruling R21). */
const FRESH_APPOINTMENT: ReadonlySet<SmsTemplateKey> = new Set(["appointment.confirmed", "appointment.changed"]);
/** SMS templates without a tracking link. */
const NO_LINK: ReadonlySet<SmsTemplateKey> = new Set(["appointment.cancelled", "customer.identity_linked"]);

/** A claimed `notification_log` row. */
interface ClaimedRow {
  id: string;
  organization_id: string;
  customer_id: string | null;
  appointment_id: string | null;
  outbox_event_id: string | null;
  template_key: string;
  locale: string;
  channel: "SMS" | "EMAIL" | "WHATSAPP";
  vars: unknown;
  attempts: number;
  created_at: Date;
}

export interface SendRunResult {
  /** Rows marked SENT. */
  sent: number;
  /** Rows marked SKIPPED (customer deleted, stale, disabled, no consent, not relevant, superseded, start changed, window closed, no link). */
  skipped: number;
  /** Send attempts that failed: rows marked FAILED, or left QUEUED for a retry. */
  failed: number;
}

/** What happened to one row. `hold`: left as claimed (unexpected error), retried after the claim. */
type Outcome =
  | { kind: "sent"; providerMessageId: string | null }
  | { kind: "skipped"; error: string }
  | { kind: "failed"; error: string; retry: boolean }
  | { kind: "hold" };

/**
 * Sends due `notification_log` rows (status QUEUED, `next_attempt_at <= now`) by SMS or email,
 * every `NOTIFY_SEND_INTERVAL_MS` (0 = never starts; tests call `runOnce`). Same timer pattern as
 * `DispatcherWorker`: unref'd, one tick at a time, errors logged and never thrown.
 *
 * Claim, then send: a short transaction takes `pg_try_advisory_xact_lock(hashtext('notify-send'))`,
 * picks up to 20 due rows oldest first `FOR UPDATE SKIP LOCKED`, sets `next_attempt_at = now + 2 min`
 * and commits. Rows are then rechecked and sent with no row lock held, and each result is written
 * by id `WHERE status = 'QUEUED'`. Another run cannot take a claimed row before the claim expires,
 * and no send starts later than 90 s (wall clock) after the run began, checked again right before
 * each provider or mailer call. The claim uses this process's clock: servers must be NTP-synced.
 *
 * Per row, in order: customer deleted or missing → SKIPPED (scrubbed); stale (created > 48 h ago)
 * → SKIPPED; SMS while `SMS_NOTIFICATIONS_ENABLED` is false → SKIPPED `disabled` (ruling R20: the
 * kill switch drops, never holds); SMS without consent → SKIPPED; state no longer relevant
 * (`isRelevant`), an ETA notice whose time is no longer the visit's notified ETA (`superseded`), a
 * reminder whose start changed, or a reminder past its window or outside 08:00–21:00 location time
 * (`window_closed`) → SKIPPED; no tracking link → SKIPPED; then render and send. Confirmations and
 * change notices are rendered with the appointment's current times and pets (ruling R21). Logs
 * carry the row id, template key, status and error code only: never a phone, an email, a body or `vars`.
 */
@Injectable()
export class SenderWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SenderWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  /** Real (wall) clock in ms for the claim window. A test seam: `runOnce(now)` only fixes the business time. */
  wallClock: () => number = () => Date.now();

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    @Inject(SMS_PROVIDER) private readonly sms: SmsProvider,
    @Inject(MAILER) private readonly mailer: Mailer,
    private readonly consent: ConsentService,
    private readonly links: TrackingLinkService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.NOTIFY_SEND_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One batch. All zero when another instance holds the lock or nothing is due. */
  async runOnce(now: Date = new Date()): Promise<SendRunResult> {
    const result: SendRunResult = { sent: 0, skipped: 0, failed: 0 };
    // Taken before the claim, so the window can only be shorter than the claim, never longer.
    const deadline = this.wallClock() + SEND_WINDOW_MS;
    const rows = await this.claim(now);
    for (const row of rows) {
      if (this.wallClock() > deadline) {
        // The rest keep their claim and are retried once it expires (attempts unchanged).
        this.logger.warn("Notification send: claim window reached; the remaining rows are retried later");
        break;
      }
      let outcome: Outcome;
      try {
        outcome = await this.process(row, now, deadline);
      } catch (err) {
        this.logger.error(`Notification ${row.id} (${row.template_key}): unexpected ${(err as Error).name}; retried after the claim`);
        outcome = { kind: "hold" };
      }
      try {
        await this.finish(row, outcome, now);
      } catch (err) {
        this.logger.error(`Notification ${row.id} (${row.template_key}): could not record the result (${(err as Error).name})`);
        continue;
      }
      if (outcome.kind === "sent") result.sent += 1;
      else if (outcome.kind === "skipped") result.skipped += 1;
      else if (outcome.kind === "failed") result.failed += 1;
    }
    return result;
  }

  /** The interval body: skips while a run is in progress, logs errors and never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.runOnce();
      if (r.sent + r.skipped + r.failed > 0) {
        this.logger.log(`Notification send: ${r.sent} sent, ${r.skipped} skipped, ${r.failed} failed`);
      }
    } catch (err) {
      this.logger.error(`Notification send run failed (${errTag(err)})`);
    } finally {
      this.running = false;
    }
  }

  /** Short transaction: advisory lock, pick due rows `FOR UPDATE SKIP LOCKED`, push `next_attempt_at` by the claim, commit. */
  private claim(now: Date): Promise<ClaimedRow[]> {
    const claimUntil = new Date(now.getTime() + CLAIM_MS);
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('notify-send')) AS locked`;
      if (lock[0]?.locked !== true) return [];
      return tx.$queryRaw<ClaimedRow[]>`
        WITH due AS (
          SELECT id FROM notification_log
          WHERE status = 'QUEUED' AND next_attempt_at <= ${now}
          ORDER BY created_at, id
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE notification_log n SET next_attempt_at = ${claimUntil}, updated_at = now()
        FROM due WHERE n.id = due.id
        RETURNING n.id::text AS id, n.organization_id::text AS organization_id, n.customer_id::text AS customer_id,
          n.appointment_id::text AS appointment_id, n.outbox_event_id::text AS outbox_event_id, n.template_key,
          n.locale, n.channel::text AS channel, n.vars, n.attempts, n.created_at`;
    });
  }

  /** The rechecks, then the send. No row lock is held here. */
  private async process(row: ClaimedRow, now: Date, deadline: number): Promise<Outcome> {
    const orgId = row.organization_id;
    // First, so any late row of a deleted customer is scrubbed (ruling R23), whatever else applies.
    const customer =
      row.customer_id === null
        ? null
        : await this.prisma.customer.findFirst({
            where: { id: row.customer_id, organizationId: orgId },
            select: { id: true, phoneE164: true, deletedAt: true },
          });
    if (!customer || customer.deletedAt !== null) return { kind: "skipped", error: "customer_deleted" };
    if (row.created_at.getTime() < now.getTime() - STALE_MS) return { kind: "skipped", error: "stale" };
    // Ruling R20: the kill switch drops SMS rows, so turning it on never sends a backlog.
    if (row.channel === "SMS" && !this.env.SMS_NOTIFICATIONS_ENABLED) return { kind: "skipped", error: "disabled" };
    if (row.channel !== "SMS" && row.channel !== "EMAIL") return { kind: "failed", error: "unsupported_channel", retry: false };
    if (!TEMPLATE_KEYS.has(row.template_key)) return { kind: "failed", error: "unknown_template", retry: false };
    const key = row.template_key as SmsTemplateKey;

    if (row.channel === "SMS" && !(await this.consent.smsConsent(this.prisma, orgId, customer.id))) {
      return { kind: "skipped", error: "no_consent" };
    }

    const vars = asVars(row.vars);
    const { state, fresh, etaNotifiedEta } = await this.state(row, key);
    if (!isRelevant(key, { customerDeleted: false, ...state }, now)) return { kind: "skipped", error: "not_relevant" };
    if (FRESH_APPOINTMENT.has(key)) {
      // Ruling R21: never render a time the appointment no longer has.
      if (!fresh) return { kind: "skipped", error: "not_relevant" };
      Object.assign(vars, fresh);
    }
    if (key === "visit.eta_changed" && (etaNotifiedEta == null || vars.readyAt !== etaNotifiedEta.toISOString())) {
      return { kind: "skipped", error: "superseded" };
    }
    const reminderKind = REMINDER_KIND_OF[key];
    if (reminderKind !== undefined) {
      if (typeof vars.startsAtEpoch !== "number" || vars.startsAtEpoch !== state.appointment?.startsAt?.getTime()) {
        return { kind: "skipped", error: "start_changed" };
      }
      if (!reminderSendableNow(reminderKind, vars, now)) return { kind: "skipped", error: "window_closed" };
    }

    const locale: Locale = row.locale === "es" ? "es" : "en";
    if (row.channel === "EMAIL") return this.sendEmail(row, key, locale, vars, deadline);

    if (!NO_LINK.has(key)) {
      const token = row.appointment_id === null ? null : await this.links.linkForOrg(orgId, row.appointment_id);
      if (token === null) return { kind: "skipped", error: "no_link" };
      vars.link = trackingUrl(this.env.WEB_ORIGIN, token);
    }
    let body: string;
    try {
      body = renderSms(key, locale, vars);
    } catch {
      return { kind: "failed", error: "render_failed", retry: false };
    }
    const callback = this.env.API_PUBLIC_URL === undefined ? null : `${this.env.API_PUBLIC_URL}/v1/webhooks/twilio/status`;
    // The rechecks may have been slow: never start a send after the window (the claim may expire).
    if (this.pastWindow(row, deadline)) return { kind: "hold" };
    try {
      const res = await this.sms.send(customer.phoneE164, body, callback);
      return { kind: "sent", providerMessageId: res.providerMessageId };
    } catch (err) {
      if (err instanceof SmsOptedOutError) {
        await this.stop(row, customer.phoneE164, now);
        return { kind: "failed", error: "opted_out", retry: false };
      }
      if (err instanceof SmsInvalidRecipientError) return { kind: "failed", error: "invalid_recipient", retry: false };
      if (err instanceof SmsRejectedError) return { kind: "failed", error: "rejected", retry: false };
      // SmsUnavailableError, or any untyped error: retryable.
      if (!(err instanceof SmsUnavailableError)) {
        this.logger.warn(`Notification ${row.id} (${key}): untyped provider error ${(err as Error).name}, treated as unavailable`);
      }
      return { kind: "failed", error: "unavailable", retry: true };
    }
  }

  /** The Google-link notice email (`customer.identity_linked` is the only email template) to `vars.to`. */
  private async sendEmail(row: ClaimedRow, key: SmsTemplateKey, locale: Locale, vars: TemplateVars, deadline: number): Promise<Outcome> {
    if (key !== "customer.identity_linked") return { kind: "failed", error: "unknown_template", retry: false };
    if (!vars.to || !vars.googleEmail || !vars.shop) return { kind: "failed", error: "render_failed", retry: false };
    const profileUrl = `${this.env.WEB_ORIGIN.replace(/\/$/, "")}/me/profile`;
    const mail = renderLinkNoticeEmail(locale, { shop: vars.shop, googleEmail: vars.googleEmail, profileUrl });
    if (this.pastWindow(row, deadline)) return { kind: "hold" };
    try {
      await this.mailer.send({ to: vars.to, subject: mail.subject, text: mail.text });
    } catch (err) {
      this.logger.warn(`Notification ${row.id} (${key}): mailer error ${(err as Error).name}`);
      return { kind: "failed", error: "unavailable", retry: true };
    }
    return { kind: "sent", providerMessageId: null };
  }

  /** True (and logged) when the send window has passed: the row keeps its claim and is retried later. */
  private pastWindow(row: ClaimedRow, deadline: number): boolean {
    if (this.wallClock() <= deadline) return false;
    this.logger.warn(`Notification ${row.id} (${row.template_key}): claim window reached before sending; retried later`);
    return true;
  }

  /** `applyStop` for the phone; a failure is logged (no phone) and the next opted-out send tries again. */
  private async stop(row: ClaimedRow, phoneE164: string, now: Date): Promise<void> {
    try {
      const n = await this.consent.applyStop(phoneE164, now);
      this.logger.log(`Notification ${row.id} (${row.template_key}): recipient opted out; consent withdrawn for ${n} customer(s)`);
    } catch (err) {
      this.logger.error(`Notification ${row.id} (${row.template_key}): applying the opt-out failed (${(err as Error).name})`);
    }
  }

  /**
   * The current state `isRelevant` needs for this template, read fresh. Missing rows → null (never
   * relevant). Also, for confirmations and change notices, the vars rebuilt from the current
   * appointment (`fresh`, as the dispatcher builds them; null without a start or a named pet), and
   * for visit notices the visit's current `eta_notified_eta`.
   */
  private async state(
    row: ClaimedRow,
    key: SmsTemplateKey,
  ): Promise<{ state: Omit<RelevanceState, "customerDeleted">; fresh?: TemplateVars | null; etaNotifiedEta?: Date | null }> {
    if (key === "customer.identity_linked") return { state: {} };
    if (VISIT_TEMPLATES.has(key)) {
      const visitId = row.outbox_event_id === null ? null : await this.visitIdOf(row.outbox_event_id, row.organization_id);
      if (visitId === null) return { state: { visit: null } };
      const visit = await this.prisma.petVisit.findFirst({
        where: { id: visitId, organizationId: row.organization_id },
        select: { status: true, etaNotifiedEta: true },
      });
      return { state: { visit: visit ? { status: visit.status } : null }, etaNotifiedEta: visit?.etaNotifiedEta ?? null };
    }
    if (row.appointment_id === null) return { state: { appointment: null } };
    const appt = await this.prisma.appointment.findFirst({
      where: { id: row.appointment_id, organizationId: row.organization_id },
      select: {
        status: true,
        bookingMode: true,
        dropOffAt: true,
        estimatedReadyAt: true,
        location: { select: { name: true, timezone: true } },
        segments: { select: { stage: true, startsAt: true, occupies: true } },
        petVisits: { orderBy: { position: "asc" }, select: { pet: { select: { name: true } } } },
      },
    });
    if (!appt) return { state: { appointment: null } };
    const startsAt = appointmentStartsAt(appt, appt.segments);
    const state = { appointment: { status: appt.status, startsAt } };
    if (!FRESH_APPOINTMENT.has(key)) return { state };
    const fresh = appointmentVars(appt.location, appt.petVisits, startsAt);
    if (fresh !== null) fresh.readyAt = appt.bookingMode === "DROP_OFF" ? (appt.estimatedReadyAt?.toISOString() ?? null) : null;
    return { state, fresh };
  }

  /** The visit a visit notice is about: the source outbox event's `visitId`. */
  private async visitIdOf(outboxEventId: string, orgId: string): Promise<string | null> {
    const ev = await this.prisma.outboxEvent.findFirst({ where: { id: outboxEventId, organizationId: orgId }, select: { payload: true } });
    const p = ev?.payload;
    const v = p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>).visitId : undefined;
    return typeof v === "string" && IdSchema.safeParse(v).success ? v : null;
  }

  /** Writes the outcome by id, only while the row is still QUEUED (a concurrent skip, e.g. `DELETE /me`, wins). */
  private async finish(row: ClaimedRow, o: Outcome, now: Date): Promise<void> {
    if (o.kind === "hold") return;
    let data: {
      status: NotificationStatus;
      error: string | null;
      nextAttemptAt: Date | null;
      attempts?: number;
      sentAt?: Date;
      providerMessageId?: string | null;
      vars?: Prisma.InputJsonObject;
      customerId?: null;
    };
    switch (o.kind) {
      case "sent":
        data = { status: "SENT", error: null, nextAttemptAt: null, attempts: row.attempts + 1, sentAt: now, providerMessageId: o.providerMessageId };
        break;
      case "skipped":
        data = { status: "SKIPPED", error: o.error, nextAttemptAt: null };
        // Rulings R17 and R23: a row queued after DELETE /me (or that it missed) keeps no personal data.
        if (o.error === "customer_deleted") data = { ...data, vars: {}, customerId: null };
        break;
      case "failed": {
        const attempts = row.attempts + 1;
        const delayMin = BACKOFF_MIN[attempts - 1];
        data =
          o.retry && attempts < MAX_ATTEMPTS && delayMin !== undefined
            ? { status: "QUEUED", error: o.error, nextAttemptAt: new Date(now.getTime() + delayMin * MIN_MS), attempts }
            : { status: "FAILED", error: o.error, nextAttemptAt: null, attempts };
        break;
      }
    }
    // Ruling R23: a link notice's email addresses are not kept after use (as R18 for its outbox payload).
    if (row.template_key === "customer.identity_linked" && data.status !== "QUEUED") data = { ...data, vars: {} };
    const write = () => this.prisma.notificationLog.updateMany({ where: { id: row.id, status: "QUEUED" }, data });
    let count: number;
    if (o.kind === "sent") {
      // The message is out: retry the write so a DB blip does not leave the row to be sent again after the claim.
      count = await retry(write, SENT_WRITE_TRIES, (n, err) =>
        this.logger.warn(`Notification ${row.id} (${row.template_key}): recording SENT failed (${errTag(err)}), try ${n}/${SENT_WRITE_TRIES}`),
      ).then((r) => r.count);
    } else {
      ({ count } = await write());
    }
    if (count === 0 && o.kind === "sent") {
      // The message went out but the row changed meanwhile (e.g. skipped by DELETE /me): keep its
      // status, but record the provider id and time so the delivery status callback can match it.
      await this.prisma.notificationLog.updateMany({ where: { id: row.id }, data: { providerMessageId: o.providerMessageId, sentAt: now } });
      this.logger.warn(`Notification ${row.id} (${row.template_key}): sent, but the row was no longer QUEUED; status kept, provider id recorded`);
    } else if (count === 0) {
      this.logger.warn(`Notification ${row.id} (${row.template_key}): no longer QUEUED; result ${data.status} not recorded`);
    } else if (data.status === "QUEUED") {
      this.logger.log(`Notification ${row.id} (${row.template_key}): attempt ${data.attempts ?? 0}/${MAX_ATTEMPTS} failed (${data.error ?? ""}); retry scheduled`);
    } else {
      this.logger.log(`Notification ${row.id} (${row.template_key}): ${data.status}${data.error ? ` ${data.error}` : ""}`);
    }
  }
}

/** `fn`, tried up to `tries` times; `onError(try, err)` before each retry; the last error is thrown. */
async function retry<T>(fn: () => Promise<T>, tries: number, onError: (n: number, err: unknown) => void): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (err) {
      if (n >= tries) throw err;
      onError(n, err);
    }
  }
}

/** The stored `vars` as `TemplateVars` (a copy; `renderSms` checks what each template needs). */
function asVars(v: unknown): TemplateVars {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? ({ ...(v as object) } as TemplateVars) : ({} as TemplateVars);
}

/** A reminder's window and sending hours at `now`, in `vars.timezone`; false when the timezone is missing or unknown. */
function reminderSendableNow(kind: ReminderKind, vars: TemplateVars, now: Date): boolean {
  if (typeof vars.startsAtEpoch !== "number" || typeof vars.timezone !== "string") return false;
  let hour: number;
  try {
    hour = localHourAt(now.getTime(), vars.timezone);
  } catch {
    return false;
  }
  return reminderStillSendable(kind, vars.startsAtEpoch, now.getTime(), hour);
}
