# Plan 06 — Notifications by SMS

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pet owners who opted in get SMS about their bookings and their pet's visit (confirmed,
reminders 24 h and 2 h before, changed, cancelled, received, running late, ready), in English or
Spanish, with the signed tracking link. They get the "Google account linked" security notice by
SMS and email. STOP/START replies change consent, and delivery status is recorded. Sending stays
off (`SMS_NOTIFICATIONS_ENABLED=false`) until Twilio approves the toll-free number.

**Architecture:** New API module `notifications`. Two steps:
1. **Enqueue.** The dispatcher worker reads the outbox rows that Plans 04/05 already write. It
   turns each one into `notification_log` rows (status `QUEUED`, with template key, locale and
   template variables) in the same transaction that marks the outbox row processed. The reminder
   worker enqueues the 24 h and 2 h reminders the same way. A unique `dedupe_key` stops
   duplicates.
2. **Send.** The sender worker sends `QUEUED` rows through the `SmsProvider` (Twilio Messaging
   REST, console or fake) or the existing `Mailer`. At send time it checks again for consent, a
   deleted customer and the appointment state, and retries temporary failures with backoff.

Twilio webhooks (signature-checked) handle inbound STOP/START and delivery status. Every
worker follows the existing pattern (unref'd `setInterval`, one tick at a time,
`pg_try_advisory_xact_lock`, interval 0 = off, tests call `runOnce`).

**Tech Stack:** NestJS 11, Prisma 6, Postgres 16, Zod, Vitest + supertest. Twilio Programmable
Messaging over REST with `fetch` (no SDK, like `twilio-verify.provider.ts`). Existing `Mailer`
(Resend). `@grooming/datetime` and `Intl.DateTimeFormat` for local times.

**Spec:** `docs/superpowers/specs/2026-11-18-mvp-design/`. Read `flows.md` (Notifications),
`tracking.md` (ETA notice rules), `owner-sign-in.md` (Link notice) and `owner-sign-in-api.md`
(Link notice split across plans), `security-quality.md` (Twilio signature checks, consent
history) and `README.md` (the 2026-11-27 change: SMS instead of WhatsApp). The SMS program, which
is binding for message wording, is in `docs/legal/sms.md`, `docs/legal/terms.md` and
`docs/legal/twilio-toll-free-verification.md` ("Rules for the code"). Existing API docs:
`docs/api/booking.md`, `docs/api/tracking.md`, `docs/api/visits.md`,
`docs/api/owner-sign-in.md`, `docs/api/customers.md`.

**Branch:** `feat/mvp-06-notifications`

## Routing

Main session: Opus 5.5. It orchestrates and does not implement tasks.

| Task | What | Implementer | Reviewer | Why |
|---|---|---|---|---|
| 1 | Schema (`notification_log` columns, `INBOUND_START`), env, contracts (consent fields), error codes | **implementer-opus** | reviewer-opus | schema/migration, secrets in env |
| 2 | SMS and email templates EN/ES (pure) | implementer-sonnet | reviewer-opus | pure functions, every string given |
| 3 | `SmsProvider`: Twilio Messaging, console, fake | **implementer-opus** | reviewer-opus | Twilio auth token |
| 4 | Consent service and capture (booking confirm, `/me`, staff customers), views | **implementer-opus** | reviewer-opus | production data, legal evidence |
| 5 | Dispatcher: outbox → `notification_log` (every event type, skip rules) | **implementer-opus** | reviewer-opus | production data, multi-process |
| 6 | Sender worker: send, recheck, retry, statuses | **implementer-opus** | reviewer-opus | sends real messages, money (SMS cost) |
| 7 | Reminder worker (24 h, 2 h, local-hour window) | **implementer-opus** | reviewer-opus | timer writes, duplicates cost money |
| 8 | Twilio webhooks: inbound STOP/START, status callback, signature check | **implementer-opus** | reviewer-opus | public endpoint, auth (signature), consent |
| 9 | Privacy and carry-overs: `DELETE /me` scrub, export, link-notice `notify` inside the verify transaction | **implementer-opus** | reviewer-opus | auth, deletes personal data |
| 10 | Docs sweep, spec change notes, `.env.example`, handoff | implementer-sonnet | reviewer-opus | docs only |

Final branch review: **two independent reviewer-opus reviews** (fresh context, no shared
conclusions), because this branch sends paid messages and changes consent records.

## Decisions made while writing this plan

**Owner decisions (2026-12-06):**
- **Reminders by DB polling, not BullMQ.** BeautySpa `8a778d5` has no notifications code to copy,
  and every worker here polls Postgres. Reminder dedupe uses `notification_log.dedupe_key`.
- **No separate manage link.** Every message carries the signed tracking link
  (`TrackingLinkService`, valid from booking until 7 days after the appointment day). To cancel
  or reschedule, the owner signs in.
- **Channels:** every owner message goes by SMS. Email (existing `Mailer`) is used only for the
  Google link notice, sent to `notifyEmail`. WhatsApp stays off.

**Plan decisions (the owner may override at review):**
- **Link URL:** `${WEB_ORIGIN}/t/${token}`. Plan 07 must serve `/t/:token` as the tracking page.
- **Two-step pipeline** (enqueue, then send). The outbox row and its log rows commit together.
  A crash after the provider accepted a message but before the status write can send it twice;
  that is accepted as rare.
- **One message per pet** for `visit.*` events (each pet has its own ETA and report).
  `appointment.*` events send one message per appointment.
- **Send-time rules.** Nothing goes to a customer who is deleted or has SMS consent off. An
  appointment message is skipped (`SKIPPED`, reason in `error`) when the appointment is no longer
  in the state that made it relevant (table in Task 5). The recheck at send time uses the same
  table.
- **Reminders** go out only between 08:00 and 21:00 location time. The 24 h reminder is sent in
  `[start − 24 h, start − 22 h)`, and only if the appointment was created before `start − 24 h`.
  The 2 h reminder is sent in `[start − 2 h, start − 1 h)`, and only if it was created before
  `start − 3 h`. Outside the window it is never sent late.
- **STOP is global per phone.** The toll-free number is shared by every shop, so STOP turns SMS
  consent off for every `customer` row with that phone in every organization (source
  `INBOUND_STOP`). START turns it back on only for the rows whose latest SMS consent row is
  `INBOUND_STOP` (source `INBOUND_START`). A send that Twilio rejects with error `21610`
  (recipient unsubscribed) is treated like STOP.
- **Message bodies are not stored.** The log keeps the template key, the locale and the
  variables, and the body is rendered at send time. `DELETE /me` clears `vars` and detaches
  `customer_id`.
- **Unicode:** Spanish accents make an SMS UCS-2 (70 characters per segment). The templates
  keep accents. The template tests cap every rendered sample at 320 characters (EN) and 320
  (ES, ruling R6).

## Rulings made during execution

- R1 `TemplateVars` has optional `startsAtEpoch` (ms) and `to` (email row recipient); not rendered.
- R2 `applyStop` built in Task 6, reused by Task 8 (which adds `applyStart`).
- R3 the event-table relevance rule is one pure function (`relevance.ts`) used by the dispatcher and the sender.
- R4 customer create/update audit snapshots carry no `smsConsent`; consent changes have their own `customer.consent` audit.
- R5 error codes are added by the task that uses them.
- R6-R8 Spanish template rules (see the Task 2 note).
- R9 Twilio 401/403 are retryable (`SmsUnavailableError`).
- R10 STOP writes an `INBOUND_STOP` row even for a customer with no consent rows.
- R11 a deleted customer is never relevant for any template.
- R12 a Twilio timeout stays retryable (can cause one duplicate).
- R13 the sender skips a reminder as `window_closed` past its window or outside 08:00-21:00 local.
- R14 a reschedule creates a new reminder (spec); may add an SMS (owner question).
- R15 STOP then START from a never-opted-in customer ends opted in (START is explicit opt-in) (owner question).
- R16 separate webhook rate limits: inbound 120/min, status 600/min per IP.
- R17 the sender scrubs `vars`/`customer_id` when it skips a row as `customer_deleted`.
- R18 the dispatcher strips `googleEmail`/`notifyEmail` from `customer.identity_linked` payloads when it marks them processed.
- R19 the legal sample messages (`docs/legal/sms.md`, `twilio-toll-free-verification.md`) match the real template copy (`templates.ts`).
- R20 kill switch drops, never holds: while `SMS_NOTIFICATIONS_ENABLED=false` the sender claims SMS rows and marks them `SKIPPED` `disabled` (EMAIL unaffected); replaces Task 6 step 1 "leave it `QUEUED`".
- R21 send-time freshness: `visit.received` only while the visit is `RECEIVED`/`IN_PROGRESS`/`READY`; confirmed/changed need a future start and are rendered with the current `startsAt`/`readyAt`/`petNames`; `visit.eta_changed` whose `readyAt` ≠ the current `eta_notified_eta` → `SKIPPED` `superseded`.
- R22 `appointment.changed` is written only when the appointment start or `estimated_ready_at` changed (segment move and `replaceSlot`), so staff-only moves send nothing.
- R23 the sender checks "customer deleted/missing" first (any late row is scrubbed), and clears `vars` of every final `customer.identity_linked` row.
- R24 `DELETE /me` reruns its transaction once on a deadlock (`40P01`) or serialization failure (`40001`), e.g. against the dispatcher's FK `FOR KEY SHARE`; a second abort is 409 `CONFLICT`.
- R25 since R21, a booking whose start is already past at dispatch (a staff booking for the current slot) gets no confirmation SMS; the customer is at the shop.

## Global Constraints

- English only in code, comments and docs. Templates have EN and ES strings; `Locale` is `"en" | "es"`.
- Every SMS starts with `Wagcast:` and names the shop (`location.name`). Links are on `WEB_ORIGIN`
  only, with no shorteners (`docs/legal/twilio-toll-free-verification.md`).
- The confirmation (`appointment.confirmed`) ends with `Reply STOP to opt out.` (EN) or
  `Responde STOP para cancelar.` (ES).
- No SMS without SMS consent, the link notice included. The link notice's email goes to
  `notifyEmail` without SMS consent (security message).
- Never log a phone number, an email, a message body or a Twilio auth token. Error messages carry
  only HTTP status or Twilio error codes, as in `twilio-verify.provider.ts`.
- Workers: interval env var, `0` = off, unref'd timer, `runOnce(now)` for tests, advisory lock
  `hashtext('<worker-name>')`, `FOR UPDATE SKIP LOCKED`, errors logged and never thrown from `tick`.
- Integration tests: `cd apps/api && pnpm exec dotenv -e ../../.env -- vitest run --config vitest.int.config.mts <name>`.
  Never run two integration runs at once.
- Docs change in the same commit as code: `docs/api/notifications.md` (new) grows with each task.

## Review Focus

1. **A STOP reply during a burst:** SMS rows already `QUEUED` for that phone must not go out after
   the STOP is recorded. The sender rechecks consent per row → Task 6 test `skips rows queued before a STOP`.
2. **Reschedule between the reminder enqueue and the send:** the reminder carries the old time.
   The dedupe key includes the start time, and the sender drops a reminder whose `startsAtEpoch`
   no longer matches → Task 6 test `drops a reminder whose start time changed`.
3. **Two API processes running workers:** messages must not be duplicated. The advisory lock and
   the unique `dedupe_key` prevent it → Task 5 test `two concurrent runOnce enqueue once`, and Task 7
   test `second run enqueues nothing`.
4. **Forged webhook:** a POST without a valid `X-Twilio-Signature` must change nothing
   → Task 8 test `rejects a bad signature with 403 and changes no consent`.
5. **Owner deletes the account with messages still queued:** nothing is sent, and the log keeps
   no personal data → Task 9 test `DELETE /me skips queued rows and clears vars`.

---

### Task 1: Schema, env, contracts, error codes (Opus)

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (`ConsentSource`, `NotificationLog`)
- Create: `apps/api/prisma/migrations/<timestamp>_notifications/migration.sql` (via `prisma migrate dev --name notifications`)
- Modify: `apps/api/src/config/env.ts`, `apps/api/test/env.test.ts`, `apps/api/test/support/test-env.ts`, `.env.example`
- Modify: `packages/contracts/src/customers.ts`, `packages/contracts/src/booking.ts`, `packages/contracts/src/account.ts`
- Create: `docs/api/notifications.md` (sections: Overview, Configuration; later tasks add theirs)

**Interfaces:**
- Produces (schema):
  - `ConsentSource` gains `INBOUND_START`.
  - `NotificationLog` gains `dedupeKey String @map("dedupe_key")`, `vars Json @default("{}")`,
    `nextAttemptAt DateTime? @map("next_attempt_at") @db.Timestamptz(3)`, `outboxEventId String? @map("outbox_event_id") @db.Uuid`.
    Add `@@unique([organizationId, dedupeKey])` and `@@index([status, nextAttemptAt])`. Keep `provider` and `locale` as they are.
    The table is empty in every environment, so `dedupe_key` is NOT NULL without a default.
- Produces (env, all in `EnvSchema`):
  - `SMS_PROVIDER: z.enum(["twilio","console","fake"]).default("console")`. `fake` only in test, `twilio` required in production (same checks as `OTP_PROVIDER`).
  - `TWILIO_MESSAGING_SERVICE_SID: z.string().optional()`, required when `SMS_PROVIDER=twilio`.
  - `API_PUBLIC_URL: z.string().url().optional()`, required when `SMS_PROVIDER=twilio` (webhook signature URL base, no trailing slash).
  - `SMS_NOTIFICATIONS_ENABLED`: boolean from `"true"`/`"false"`, default `false`.
  - `NOTIFY_DISPATCH_INTERVAL_MS: intervalMs(10000)`, `NOTIFY_SEND_INTERVAL_MS: intervalMs(10000)`, `REMINDER_WORKER_INTERVAL_MS: intervalMs(60000)`.
  - `SMS_PROVIDER=twilio` also requires `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`.
- Produces (contracts):
  - `CustomerViewSchema` gains `smsConsent: z.boolean()`, so `/me` and the staff views have it.
  - `CustomerCreateSchema` gains `smsConsent: z.boolean().optional()`.
  - `CustomerPatchSchema` and `MePatchSchema` gain `smsConsent: z.boolean().optional()`.
  - `AppointmentCreateSchema` gains `smsConsent: z.boolean().optional()`.
  - `StaffAppointmentViewSchema` gains `customerSmsConsent: z.boolean()` (the reception "no messages" badge).
  - `account.ts`: the consent `source` enum gains `"INBOUND_START"`.

- [ ] **Step 1: Write failing env tests** in `apps/api/test/env.test.ts`:
  - `SMS_PROVIDER=twilio` without `TWILIO_MESSAGING_SERVICE_SID` fails with path `TWILIO_MESSAGING_SERVICE_SID`;
  - without `API_PUBLIC_URL` it fails with path `API_PUBLIC_URL`;
  - production with `SMS_PROVIDER=console` fails, message `production requires twilio`;
  - `SMS_PROVIDER=fake` outside test fails;
  - `SMS_NOTIFICATIONS_ENABLED` defaults to `false` and parses `"true"` to `true`;
  - `NOTIFY_DISPATCH_INTERVAL_MS` defaults to `10000`.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test -- env` → FAIL.
- [ ] **Step 3: Implement** the env fields, the schema change, and the migration
  (`cd apps/api && pnpm db:migrate --name notifications`). Add the contract fields. Make the
  views compile by returning `smsConsent: false` and `customerSmsConsent: false` for now; Task 4
  fills in the real values. Write `docs/api/notifications.md` with Overview and Configuration
  (each env var, defaults, production rules).
- [ ] **Step 4: Run** `pnpm --filter @grooming/api test -- env`, then `pnpm typecheck`, then `pnpm --filter @grooming/api db:drift` → all PASS, no drift.
- [ ] **Step 5: Commit** `feat(notifications): schema, env and consent contracts`.

### Task 2: Templates EN/ES (Sonnet)

**Files:**
- Create: `apps/api/src/notifications/templates.ts`, `apps/api/src/notifications/templates.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type SmsTemplateKey =
    | "appointment.confirmed" | "appointment.reminder_24h" | "appointment.reminder_2h"
    | "appointment.changed" | "appointment.cancelled"
    | "visit.received" | "visit.eta_changed" | "visit.ready" | "customer.identity_linked";
  export interface TemplateVars {
    shop: string;            // location.name
    timezone: string;        // IANA, for formatting
    petNames?: string[];     // appointment.* (1..4)
    petName?: string;        // visit.*
    startsAt?: string;       // ISO, appointment.*
    readyAt?: string | null; // ISO, drop-off estimate (confirmed/changed) or new ETA (eta_changed)
    link?: string;           // tracking URL; absent for cancelled and identity_linked
    googleEmail?: string;    // identity_linked
  }
  export function renderSms(key: SmsTemplateKey, locale: Locale, v: TemplateVars): string;
  export function renderLinkNoticeEmail(locale: Locale, v: { shop: string; googleEmail: string; profileUrl: string }): { subject: string; text: string };
  ```
- Time format: `Intl.DateTimeFormat(locale === "es" ? "es-US" : "en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone })`; times alone use `{ hour: "numeric", minute: "2-digit" }`. Pet names join with `", "` and `" and "` / `" y "` before the last one.

Exact copy (`{x}` = formatted variable, `[ … ]` = included only when the variable is present):

| Key | EN | ES |
|---|---|---|
| confirmed | `Wagcast: {pets} booked at {shop}, {when}.[ Ready around {ready}.] Details: {link} Reply STOP to opt out.` | `Wagcast: {pets} reservado en {shop}, {when}.[ Listo hacia las {ready}.] Detalles: {link} Responde STOP para cancelar.` |
| reminder_24h | `Wagcast: Reminder: {pets} at {shop} tomorrow, {when}. Details: {link}` | `Wagcast: Recordatorio: {pets} en {shop} mañana, {when}. Detalles: {link}` |
| reminder_2h | `Wagcast: See you soon! {pets} at {shop} today at {time}. Details: {link}` | `Wagcast: ¡Hasta pronto! {pets} en {shop} hoy a las {time}. Detalles: {link}` |
| changed | `Wagcast: Your booking at {shop} changed: {pets}, {when}.[ Ready around {ready}.] Details: {link}` | `Wagcast: Tu reserva en {shop} cambió: {pets}, {when}.[ Listo hacia las {ready}.] Detalles: {link}` |
| cancelled | `Wagcast: Your booking at {shop} for {pets} on {when} was cancelled.` | `Wagcast: Se canceló tu reserva en {shop} para {pets} el {when}.` |
| received | `Wagcast: {pet} is checked in at {shop}. Follow the visit: {link}` | `Wagcast: {pet} ya está en {shop}. Sigue la visita: {link}` |
| eta_changed | `Wagcast: {pet} is taking a bit longer at {shop}. New pickup time around {ready}. {link}` | `Wagcast: {pet} tardará un poco más en {shop}. Nueva hora de recogida: hacia las {ready}. {link}` |
| ready | `Wagcast: {pet} is ready for pickup at {shop}! See the report card: {link}` | `Wagcast: ¡{pet} está listo para recoger en {shop}! Mira el reporte: {link}` |
| identity_linked | `Wagcast: A Google account ({googleEmail}) was linked to your {shop} profile. Not you? Sign in and unlink it in Profile, or reply HELP.` | `Wagcast: Se vinculó una cuenta de Google ({googleEmail}) a tu perfil de {shop}. ¿No fuiste tú? Entra y desvincúlala en Perfil, o responde AYUDA.` |

Applied in Task 2: R6: ES cap 320 like EN; R7: `la` instead of `las` for 1 o'clock; R8: no extra period after an `a.m.`/`p.m.` time; plus U+202F/U+00A0 normalized to plain spaces.

Email (link notice): subject `Google account linked to your {shop} profile` / `Cuenta de Google vinculada a tu perfil de {shop}`; text = the SMS sentence without the `Wagcast: ` prefix and without the HELP clause, then `Open your profile: {profileUrl}` / `Abre tu perfil: {profileUrl}`, then `— Wagcast`. `profileUrl` = `${WEB_ORIGIN}/me/profile`.

- [ ] **Step 1: Write failing tests** in `templates.test.ts`, one fixture `v` (shop `Happy Paws Grooming`, timezone `America/New_York`, startsAt `2026-12-12T15:00:00Z`, petNames `["Max","Luna"]`, link `https://wagcast.com/t/v1.x.y.z`):
  - `every key and locale starts with "Wagcast:" and contains the shop`;
  - `confirmed EN renders exactly` → `"Wagcast: Max and Luna booked at Happy Paws Grooming, Sat, Dec 12, 10:00 AM. Details: https://wagcast.com/t/v1.x.y.z Reply STOP to opt out."` (the implementer fixes the exact `Intl` output in the assertion once, from a real run, then keeps it);
  - `confirmed ES ends with "Responde STOP para cancelar."`;
  - `confirmed with readyAt adds "Ready around 1:30 PM"`;
  - `cancelled has no link`;
  - `identity_linked contains the googleEmail and no link`;
  - `lengths`: every key renders at most 320 characters (EN) and 320 (ES, ruling R6) with a 120-character link and four 12-character pet names;
  - `renderLinkNoticeEmail ES subject`.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test -- templates` → FAIL.
- [ ] **Step 3: Implement** `renderSms` and `renderLinkNoticeEmail` with the copy above.
- [ ] **Step 4: Run** `pnpm --filter @grooming/api test -- templates` → PASS.
- [ ] **Step 5:** Add a "Templates" section to `docs/api/notifications.md` (keys, variables, the rule that `templates.ts` is the source). **Commit** `feat(notifications): SMS and email templates EN/ES`.

### Task 3: SMS provider (Opus)

**Files:**
- Create: `apps/api/src/notifications/sms-provider.ts`, `twilio-sms.provider.ts`, `twilio-sms.provider.test.ts`, `console-sms.provider.ts`, `fake-sms.provider.ts`
- Create: `apps/api/src/notifications/notifications.module.ts` (registers `SMS_PROVIDER` by `env.SMS_PROVIDER`; imports `MailModule`)
- Modify: `apps/api/src/app.module.ts`

**Interfaces:**
- Produces:
  ```ts
  export const SMS_PROVIDER = Symbol("SMS_PROVIDER");
  export interface SmsSendResult { providerMessageId: string }
  export interface SmsProvider {
    readonly name: "twilio" | "console" | "fake";
    send(to: string, body: string, statusCallbackUrl: string | null): Promise<SmsSendResult>;
  }
  export class SmsOptedOutError extends Error {}       // Twilio 21610
  export class SmsInvalidRecipientError extends Error {} // other 4xx with code 21211, 21614, 21408
  export class SmsUnavailableError extends Error {}    // 429, 5xx, network, timeout (retryable)
  export class SmsRejectedError extends Error {}       // any other 4xx (not retryable)
  ```
- `TwilioSmsProvider(env, fetchFn = fetch)`: `POST https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json`, form body `To`, `Body`, `MessagingServiceSid`, and `StatusCallback` when given. Basic auth, 10 s abort. It reads `code` from the JSON error body to classify the error. Error messages carry only the status and the Twilio code. `providerMessageId` = response `sid`.
- `FakeSmsProvider`: records `{ to, body, statusCallbackUrl }[]` in `sent`. `failNext(error)` makes the next send throw. `reset()`. `providerMessageId` = `fake-<n>`.
- `ConsoleSmsProvider`: logs `SMS to ***<last 2 digits>: <body length> chars` (never the body or the number); id `console-<uuid>`.

- [ ] **Step 1: Write failing tests** `twilio-sms.provider.test.ts` (fake `fetchFn`, as in `twilio-verify.provider.test.ts`):
  - `posts form fields and basic auth to the Messages URL`;
  - `returns sid`;
  - `400 code 21610 → SmsOptedOutError`;
  - `400 code 21211 → SmsInvalidRecipientError`;
  - `400 other code → SmsRejectedError`;
  - `429 → SmsUnavailableError`, `503 → SmsUnavailableError`;
  - `network error and timeout → SmsUnavailableError`;
  - `error messages never contain the number, the body or the token`;
  - `constructor throws when the SID, token or messaging service is missing`.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test -- twilio-sms` → FAIL.
- [ ] **Step 3: Implement** the interface, the three providers and the module wiring.
- [ ] **Step 4: Run** `pnpm --filter @grooming/api test -- twilio-sms`, then `pnpm typecheck` → PASS.
- [ ] **Step 5:** Add a "Providers" section to the docs. **Commit** `feat(notifications): Twilio Messaging, console and fake SMS providers`.

### Task 4: Consent service and capture (Opus)

**Files:**
- Create: `apps/api/src/notifications/consent.service.ts`
- Create: `apps/api/test/integration/notifications/consent.int.test.ts`
- Modify: `apps/api/src/booking/appointments.service.ts` (confirm), `apps/api/src/customers/customers.service.ts` (staff create/patch, `/me` patch, views), `apps/api/src/booking/appointment-view.ts` (staff view `customerSmsConsent`)
- Modify: `docs/api/customers.md`, `docs/api/booking.md`

**Interfaces:**
- Produces:
  ```ts
  @Injectable() export class ConsentService {
    /** Latest SMS consent row's `granted`, false when none. */
    smsConsent(db: Prisma.TransactionClient | PrismaService, orgId: string, customerId: string): Promise<boolean>;
    /** Many customers at once (views). */
    smsConsentMany(db, orgId: string, customerIds: string[]): Promise<Map<string, boolean>>;
    /** Appends a row only when `granted` differs from the current value. Returns whether it wrote. */
    setSms(tx: Prisma.TransactionClient, orgId: string, customerId: string, granted: boolean, source: ConsentSource): Promise<boolean>;
  }
  ```
- Capture rules:
  - `POST /appointments` with `smsConsent` → `setSms(..., "BOOKING_FORM")` inside the confirm transaction; absent → no change.
  - `PATCH /me` with `smsConsent` → source `PROFILE`.
  - `POST /staff/customers` and `PATCH /staff/customers/:id` with `smsConsent` → source `RECEPTION`.
  - Every write that changes consent also writes an audit row `customer.consent` (`after: { channel: "SMS", granted, source }`). Reuse the actor and IP of the request.

- [ ] **Step 1: Write failing integration tests** `consent.int.test.ts`:
  - `confirm with smsConsent true writes one BOOKING_FORM row and GET /me shows smsConsent true`;
  - `confirm without smsConsent writes nothing`;
  - `PATCH /me smsConsent false after true appends a PROFILE row; same value again writes nothing`;
  - `staff create with smsConsent true writes a RECEPTION row and an audit row`;
  - `staff appointment view has customerSmsConsent`;
  - `GET /me/export lists the consent rows in order`.
- [ ] **Step 2: Run** `... vitest run --config vitest.int.config.mts consent` → FAIL.
- [ ] **Step 3: Implement** `ConsentService` and the capture points; fill the view fields with `smsConsentMany` (no N+1).
- [ ] **Step 4: Run** the consent tests, then the existing `customers` and `booking` integration folders → PASS.
- [ ] **Step 5:** Docs: `smsConsent` in `customers.md` and `booking.md`, and a "Consent" section in `notifications.md`. **Commit** `feat(notifications): SMS consent capture and views`.

### Task 5: Dispatcher, outbox → notification_log (Opus)

**Files:**
- Create: `apps/api/src/notifications/dispatcher.worker.ts`, `apps/api/src/notifications/tracking-url.ts`
- Modify: `apps/api/src/tracking/tracking-link.service.ts` (add `linkForOrg`)
- Create: `apps/api/test/integration/notifications/dispatcher.int.test.ts`

**Interfaces:**
- Consumes: `renderSms` keys (Task 2), `ConsentService` (Task 4), event constants `APPOINTMENT_BOOKED_EVENT`, `APPOINTMENT_CHANGED_EVENT`, `APPOINTMENT_CANCELLED_EVENT` (`booking/appointments.service.ts`), `VISIT_RECEIVED_EVENT` (`visits/visit-events.ts`), `VISIT_READY_EVENT`, `VISIT_ETA_CHANGED_EVENT` (`visits/report-publish.ts`), `IDENTITY_LINKED_EVENT` (`auth/google/identity-link.service.ts`).
- Produces:
  - `TrackingLinkService.linkForOrg(orgId: string, appointmentId: string): Promise<string | null>`: same as `linkFor` but for an explicit org, and `null` instead of 404. `linkFor` calls it.
  - `trackingUrl(webOrigin: string, token: string): string` → `${webOrigin}/t/${token}`.
  - `DispatcherWorker.runOnce(now?: Date): Promise<number>` (outbox rows processed). Lock `hashtext('notify-dispatch')`, batch 50, only the 7 types above (`media.purge` is not its own). Each processed row gets `processed_at = now` in the same transaction as its log rows.
  - Log rows: `status QUEUED`, `channel SMS` (or `EMAIL`), `provider` = `env.SMS_PROVIDER` (or `"email"`), `locale` = `customer.locale`, `templateKey`, `vars` (TemplateVars without `link`: the link is built at send time), `appointmentId`, `customerId`, `outboxEventId`, `dedupeKey` = `outbox:<outboxId>:<channel>[:<visitId>]`, `nextAttemptAt = now`. Insert with `createMany({ skipDuplicates: true })`.

Event table (enqueue rule; when the rule says skip, mark the row processed and write nothing):

| Outbox type | Template | Enqueue when | Vars |
|---|---|---|---|
| `appointment.booked` | `appointment.confirmed` | appointment `BOOKED`, customer not deleted | petNames, startsAt, readyAt = `estimatedReadyAt` in drop-off mode |
| `appointment.changed` | `appointment.changed` | appointment `BOOKED` (not `IN_SHOP`: the ETA notice covers in-shop moves) | same as above |
| `appointment.cancelled` | `appointment.cancelled` | appointment `CANCELLED` and start still in the future | petNames, startsAt |
| `visit.received` | `visit.received` | visit not `CANCELLED` | petName |
| `visit.eta_changed` | `visit.eta_changed` | visit `RECEIVED`/`IN_PROGRESS` | petName, readyAt = `eta_notified_eta` |
| `visit.ready` | `visit.ready` | visit `READY` | petName |
| `customer.identity_linked` | `customer.identity_linked` | customer not deleted | googleEmail; SMS row + EMAIL row (`vars.to = notifyEmail`) when `notifyEmail` is non-null |

The consent check is not done here: the sender checks it at send time, so a STOP between enqueue and send applies.

- [ ] **Step 1: Write failing integration tests** `dispatcher.int.test.ts` (seed fixtures from `test/integration/helpers.ts`):
  - `booked → one QUEUED confirmed row with petNames and startsAt, outbox row processed`;
  - `booked for a walk-in IN_SHOP appointment → processed, no row`;
  - `changed while IN_SHOP → no row`;
  - `cancelled in the past → no row`;
  - `received for a 2-pet appointment → one row per visit event`;
  - `eta_changed vars.readyAt equals eta_notified_eta`;
  - `identity_linked with notifyEmail → SMS and EMAIL rows; without → SMS only`;
  - `deleted customer → processed, no row`;
  - `media.purge rows are left alone`;
  - `two concurrent runOnce enqueue once` (`Promise.all` of two `runOnce`; one row per event).
- [ ] **Step 2: Run** `... vitest run --config vitest.int.config.mts dispatcher` → FAIL.
- [ ] **Step 3: Implement** `linkForOrg`, `trackingUrl` and the worker.
- [ ] **Step 4: Run** the dispatcher tests and `tracking` → PASS.
- [ ] **Step 5:** Docs: an "Events" section with the table above. **Commit** `feat(notifications): outbox dispatcher`.

### Task 6: Sender worker (Opus)

**Files:**
- Create: `apps/api/src/notifications/sender.worker.ts`
- Create: `apps/api/test/integration/notifications/sender.int.test.ts`

**Interfaces:**
- Consumes: `SMS_PROVIDER`, `MAILER`, `ConsentService.smsConsent`, `ConsentService.setSms`, `TrackingLinkService.linkForOrg`, `trackingUrl`, `renderSms`, `renderLinkNoticeEmail`.
- Produces: `SenderWorker.runOnce(now?: Date): Promise<{ sent: number; skipped: number; failed: number }>`. Lock `hashtext('notify-send')`, batch 20 `QUEUED` rows with `next_attempt_at <= now`, oldest first, `FOR UPDATE SKIP LOCKED`.

Per row, in this order:
1. A row created more than 48 h ago → `SKIPPED`, error `stale` (so turning the flag on never sends a
   backlog). Else `SMS_NOTIFICATIONS_ENABLED=false` and channel SMS → leave it `QUEUED`, uncounted.
   (Superseded by R20: `SKIPPED` `disabled`; and by R23: the customer check runs first.)
2. Customer deleted → `SKIPPED` `customer_deleted`.
3. SMS: consent off → `SKIPPED` `no_consent`.
4. Appointment state recheck with the Task 5 table → `SKIPPED` `not_relevant`. For reminders, also `SKIPPED` `start_changed` when `vars.startsAtEpoch` ≠ the current start.
5. Build the link with `linkForOrg` (`null` → `SKIPPED` `no_link` for templates that need one). Render, then send. SMS goes to `customer.phoneE164`, with status callback `${API_PUBLIC_URL}/v1/webhooks/twilio/status` when `API_PUBLIC_URL` is set. EMAIL goes to `vars.to`.
6. Result:
   - success → `SENT`, `sentAt`, `providerMessageId`, `attempts + 1`;
   - `SmsUnavailableError` or a mailer error → `attempts + 1`, back off `next_attempt_at = now + [1, 5, 15, 60] min` by attempt, and `FAILED` after 5 attempts;
   - `SmsOptedOutError` → `FAILED` `opted_out`, and STOP is applied to the phone (same function as Task 8: `applyStop(phone, now)`, exported from `consent.service.ts`);
   - `SmsInvalidRecipientError` or `SmsRejectedError` → `FAILED` with the code.

Hold no row lock during the provider call: claim the batch, commit, send, then update each row by id where `status = 'QUEUED'`. Before sending, set `next_attempt_at = now + 2 min` in the claim, so a crash does not resend immediately.

- [ ] **Step 1: Write failing integration tests** `sender.int.test.ts` (`SMS_PROVIDER=fake`, `SMS_NOTIFICATIONS_ENABLED=true` unless stated):
  - `sends a QUEUED confirmed row: body starts with "Wagcast:", contains /t/ link, status SENT with providerMessageId`;
  - `flag off leaves rows QUEUED and sends nothing`;
  - `skips rows queued before a STOP` (consent row false added after enqueue → `SKIPPED no_consent`, nothing sent);
  - `drops a reminder whose start time changed`;
  - `deleted customer → SKIPPED`;
  - `SmsUnavailableError → QUEUED, attempts 1, next_attempt_at +1 min; fifth failure → FAILED`;
  - `SmsOptedOutError → FAILED and consent off for every customer with that phone in two orgs`;
  - `identity_linked EMAIL row goes to vars.to through the console mailer`;
  - `no message, phone or email appears in logged output` (spy on the Nest logger).
- [ ] **Step 2: Run** `... vitest run --config vitest.int.config.mts sender` → FAIL.
- [ ] **Step 3: Implement** the worker and `applyStop`.
- [ ] **Step 4: Run** the sender and dispatcher tests → PASS.
- [ ] **Step 5:** Docs: "Sending" (order of checks, retries, statuses). **Commit** `feat(notifications): sender worker with rechecks and retries`.

### Task 7: Reminder worker (Opus)

**Files:**
- Create: `apps/api/src/notifications/reminder.worker.ts`, `apps/api/src/notifications/reminder-window.ts`, `reminder-window.test.ts`
- Create: `apps/api/test/integration/notifications/reminder.int.test.ts`

**Interfaces:**
- Produces:
  - `reminderDue(kind: "24h" | "2h", a: { startsAt: number; createdAt: number }, now: number, localHour: number): boolean`. It implements the windows from "Decisions": 24 h `[start−24h, start−22h)` and created before `start−24h`; 2 h `[start−2h, start−1h)` and created before `start−3h`; both only when `8 ≤ localHour < 21`.
  - `ReminderWorker.runOnce(now?: Date): Promise<number>` (rows enqueued). Lock `hashtext('notify-reminders')`. It reads `BOOKED` appointments whose start (`appointmentStartsAt`) is in `(now, now + 24 h]`. For each due kind it inserts a log row (`appointment.reminder_24h` / `_2h`), with `dedupeKey` = `reminder_<kind>:<appointmentId>:<startsAtEpoch>` and `vars.startsAtEpoch`. Uses `skipDuplicates`.

- [ ] **Step 1: Write failing unit tests** `reminder-window.test.ts`:
  - `24h: due at start−24h, due at start−22h+1ms, not due at start−22h`;
  - `24h: not due when created 20 h before start`;
  - `2h: due at start−2h; not due at start−1h`;
  - `2h: not due when created 2.5 h before`;
  - `not due at local 07:59 or 21:00`.
- [ ] **Step 2: Write failing integration tests** `reminder.int.test.ts`:
  - `enqueues reminder_24h once`;
  - `second run enqueues nothing`;
  - `reschedule creates a new dedupe key and a new reminder`;
  - `cancelled appointment → nothing`.
- [ ] **Step 3: Run** both → FAIL. **Implement**. **Run** → PASS.
- [ ] **Step 4:** Docs: "Reminders". **Commit** `feat(notifications): reminder worker`.

### Task 8: Twilio webhooks (Opus)

**Files:**
- Create: `apps/api/src/notifications/twilio-signature.ts`, `twilio-signature.test.ts`, `twilio-webhooks.controller.ts`
- Modify: `apps/api/src/notifications/consent.service.ts` (`applyStop`, `applyStart`)
- Create: `apps/api/test/integration/notifications/webhooks.int.test.ts`

**Interfaces:**
- Produces:
  - `twilioSignature(authToken: string, url: string, params: Record<string, string>): string`: base64 HMAC-SHA1 of `url` plus each key and value, in key-sorted order. `verifyTwilioSignature(...)` compares with `timingSafeEqual`.
  - `POST /v1/webhooks/twilio/inbound` (public, `application/x-www-form-urlencoded`):
    - check the signature against `${API_PUBLIC_URL}/v1/webhooks/twilio/inbound`; bad or missing → `403`, no change;
    - keyword from `OptOutType` when present, else from `Body.trim().toUpperCase()`:
      - opt-out: `STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ALTO, PARAR, CANCELAR`;
      - opt-in: `START, UNSTOP, YES`;
      - anything else: no change;
    - opt-out → `applyStop(From, now)`, opt-in → `applyStart(From, now)`;
    - answer `200` with `<Response/>` (`text/xml`), because Twilio Advanced Opt-Out sends the replies.
  - `POST /v1/webhooks/twilio/status`: same signature check against its own URL. Maps `MessageStatus`:
    - `delivered` → `DELIVERED`;
    - `undelivered` or `failed` → `FAILED`, error `ErrorCode`;
    - anything else: ignored.
    It never moves `DELIVERED` back, and finds the row by `providerMessageId`. Answers `204`.
  - `applyStop(phoneE164, now)`: for every non-deleted `customer` with that phone in every organization whose current SMS consent is `true`, `setSms(false, "INBOUND_STOP")`, plus audit `customer.consent` with actor `SYSTEM`. `applyStart` re-grants only where the latest SMS row is `INBOUND_STOP` (source `INBOUND_START`).
  - Both routes are excluded from auth guards (`@Public()`) and rate limited per IP: 120 per minute, key `twilio:ip`.

- [ ] **Step 1: Write failing unit tests** `twilio-signature.test.ts`: Twilio's documented example (URL `https://example.com/myapp.php?foo=1&bar=2`, the params and token from Twilio's security docs) gives the documented signature; another token fails; a changed param fails.
- [ ] **Step 2: Write failing integration tests** `webhooks.int.test.ts`:
  - `rejects a bad signature with 403 and changes no consent`;
  - `STOP turns consent off for the phone in two orgs with INBOUND_STOP rows`;
  - `ALTO works like STOP`;
  - `START restores only rows stopped by INBOUND_STOP` (a row turned off from PROFILE stays off);
  - `HELP changes nothing`;
  - `status delivered → DELIVERED; a later failed does not override`;
  - `unknown MessageSid → 204, no change`.
- [ ] **Step 3: Run** both → FAIL. **Implement**. **Run** → PASS.
- [ ] **Step 4:** Docs: "Webhooks". Add the Twilio console setup the owner does: Messaging Service inbound URL `https://<api>/v1/webhooks/twilio/inbound`, and the status callback set per message. **Commit** `feat(notifications): Twilio inbound and status webhooks`.

### Task 9: Privacy and carry-overs (Opus)

**Files:**
- Modify: `apps/api/src/customers/account.service.ts` (`DELETE /me`)
- Modify: `apps/api/src/auth/otp/otp.service.ts` and `apps/api/src/auth/google/identity-link.service.ts` (decide `notify` inside the verify transaction)
- Create: `apps/api/test/integration/notifications/privacy.int.test.ts`
- Modify: `docs/api/owner-sign-in.md`, `docs/api/customers.md`

**Interfaces:**
- `DELETE /me`, in its transaction:
  - `notification_log` rows of the customer with status `QUEUED` → `SKIPPED` `customer_deleted`;
  - every row of the customer: `vars = {}`, `customer_id = null`;
  - consent rows stay as evidence (spec: "Consents stay as evidence").
- Link notice: `notify` (whether the customer existed before this verify) is read inside the
  transaction that links the identity, under the customer row lock. Today it is a read just
  before the transaction (04a carry-over).

- [ ] **Step 1: Write failing integration tests** `privacy.int.test.ts`:
  - `DELETE /me skips queued rows and clears vars`;
  - `sent rows keep status but lose vars and customer_id`;
  - `a customer created by the same verify gets no identity_linked row` (existing behaviour, kept);
  - `notify is true for a customer that existed before the verify`.
- [ ] **Step 2: Run** → FAIL (the first two). **Implement**. **Run** the new tests and the `customers` and `auth` integration folders → PASS.
- [ ] **Step 3:** Docs updated. **Commit** `fix(notifications): scrub logs on delete; link notice decided in the verify transaction`.

### Task 10: Docs sweep (Sonnet)

**Files:**
- Modify: `docs/api/README.md` (add Notifications), `docs/api/notifications.md` (overview complete), `.env.example` (placeholders only: `SMS_PROVIDER=console`, `TWILIO_MESSAGING_SERVICE_SID=`, `API_PUBLIC_URL=`, `SMS_NOTIFICATIONS_ENABLED=false`, the three intervals)
- Modify: `docs/superpowers/specs/2026-11-18-mvp-design/architecture.md` (Notifications) and `flows.md` (Notifications) — one dated note each: "Change 2026-12-06 (owner): reminders by DB polling, no manage link (tracking link), SMS only plus email for the link notice."
- Modify: `docs/superpowers/plans/2026-11-18-mvp/README.md` (row 06 → done, link), `docs/handoff.md` (Plan 06 done, carry-overs, owner Twilio steps: messaging service SID, webhook URL, turn on `SMS_NOTIFICATIONS_ENABLED` after approval)
- Modify: `docs/legal/sms.md` and `docs/legal/twilio-toll-free-verification.md`: sample links `/m/…` → `/t/…` (no manage link).

- [ ] **Step 1:** Make the edits.
- [ ] **Step 2: Run** `pnpm lint`, `pnpm typecheck`, `pnpm --filter @grooming/api test`, the full integration run, `git grep -n -i -E 'beautyspa|bs_refresh|\bbs_' -- ':!*.md'` → all PASS, grep empty.
- [ ] **Step 3: Commit** `docs: Plan 06 close-out`.
