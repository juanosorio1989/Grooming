# Notifications (SMS)

Code: `apps/api/src/notifications/`. Contracts: `packages/contracts/src/customers.ts`,
`booking.ts`, `account.ts`. Schema: `NotificationLog`, `NotificationConsent` in `apps/api/prisma/schema.prisma`.

Index: [Overview](#overview), [Consent](#consent), [Configuration](#configuration), [Providers](#providers),
[Templates](#templates), [Events](#events), [Sending](#sending), [Webhooks](#webhooks).

## Overview

Transactional SMS to pet owners (booking confirmations, reminders, visit updates), in the
customer's locale (English or Spanish), sent through a Twilio Messaging Service.

- **Consent.** An SMS goes out only when the customer's latest `SMS` consent row is granted.
  Sources (`ConsentSource`): `BOOKING_FORM` (opt-in checkbox, `smsConsent` on `POST /appointments`),
  `PROFILE` (`smsConsent` on `PATCH /me`), `RECEPTION` (`smsConsent` on staff customer create/patch),
  `INBOUND_STOP` / `INBOUND_START` (the owner texts STOP or START).
  Views: `CustomerView.smsConsent` (`/me`, staff customer views) and
  `StaffAppointmentView.customerSmsConsent` (reception's "no messages" badge). See [Consent](#consent).
- **Queue.** Events come from the transactional outbox. A dispatcher turns each event into
  `notification_log` rows; a sender sends due rows. `dedupe_key` is unique per organization, so
  one logical message is queued once even when an event is processed again. `vars` holds the
  template variables captured at queue time; `next_attempt_at` schedules the next try;
  `outbox_event_id` points at the source event.

## Consent

`apps/api/src/notifications/consent.service.ts` (`ConsentService`, exported by `NotificationsModule`).
Consent rows (`notification_consent`) are append-only legal evidence: never updated or deleted, and
they stay after `DELETE /me`.

- **Current value:** the latest `SMS` row's `granted`, ordered by `changed_at desc, id desc`; `false`
  when there is none. Other channels never count.
- `smsConsent(db, orgId, customerId)`: one customer. `smsConsentMany(db, orgId, customerIds)`: one
  query (`DISTINCT ON`) for lists; every id is in the map.
- `setSms(tx, orgId, customerId, granted, source)`: locks the customer row `FOR UPDATE`, then
  appends a row only when `granted` differs from the current value (so `false` without any row
  writes nothing). Returns whether it wrote. Concurrent calls for one customer serialize on the
  lock and the later one writes nothing. `changed_at` is set after the lock and strictly after the
  latest row's, so the newest row always sorts last.
- `captureSms(..., by)`: `setSms` plus, when it wrote, audit `customer.consent` (entity `customer`,
  `after: { channel: "SMS", granted, source }`) with the request's actor and IP.

Capture points (the field is optional everywhere; absent = no change):

| Route | Source | Actor |
|---|---|---|
| `POST /appointments` (confirm) `smsConsent` | `BOOKING_FORM` | CUSTOMER, in the confirm transaction |
| `PATCH /me` `smsConsent` | `PROFILE` | CUSTOMER |
| `POST /staff/customers`, `PATCH /staff/customers/:id` `smsConsent` | `RECEPTION` | STAFF |

`customer.create` / `customer.update` audit snapshots never carry `smsConsent`; consent changes are
audited only as `customer.consent`. Views: staff customer search uses `smsConsentMany`; `/me`, staff
customer get/create/patch and every `StaffAppointmentView` read the current value; `GET /me/export`
derives `customer.smsConsent` from its own `consents` list, so the two always agree.

## Configuration

All keys are validated at boot in `apps/api/src/config/env.ts`; an invalid value stops the API
and the error names the key only.

| Key | Default | Rule |
|---|---|---|
| `SMS_PROVIDER` | `console` | `console` logs messages; `twilio` sends; `fake` is for tests and allowed only when `NODE_ENV=test` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | unset | required when `SMS_PROVIDER=twilio` (shared with OTP) |
| `TWILIO_MESSAGING_SERVICE_SID` | unset | required when `SMS_PROVIDER=twilio` |
| `API_PUBLIC_URL` | unset | public API base URL, no trailing slash; Twilio webhook signatures are checked against it; required when `SMS_PROVIDER=twilio` |
| `SMS_NOTIFICATIONS_ENABLED` | `false` | `true`/`false`; kill switch: `false` sends no SMS (the dispatcher still queues; the sender drops SMS rows as `SKIPPED` `disabled`, ruling R20) |
| `NOTIFY_DISPATCH_INTERVAL_MS` | `10000` | dispatcher interval; `0` = off |
| `NOTIFY_SEND_INTERVAL_MS` | `10000` | sender interval; `0` = off |
| `REMINDER_WORKER_INTERVAL_MS` | `60000` | reminder worker interval; `0` = off |

Production (`NODE_ENV=production`) requires `SMS_PROVIDER=twilio` (error: `production requires
twilio`), like `OTP_PROVIDER`. Tests use `SMS_PROVIDER=fake` with every notification worker off
(`apps/api/test/support/test-env.ts`). Twilio credentials live only in the gitignored `.env`.

## Providers

`apps/api/src/notifications/sms-provider.ts` defines `SmsProvider`
(`send(to, body, statusCallbackUrl) → { providerMessageId }`) and the Nest token `SMS_PROVIDER`.
`NotificationsModule` picks the implementation from `SMS_PROVIDER` and exports the token.

- **twilio** (`twilio-sms.provider.ts`): Twilio Programmable Messaging over REST (no SDK).
  `POST https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json` with Basic auth and a
  form body `To`, `Body`, `MessagingServiceSid`, plus `StatusCallback` when given; aborted after
  10 s. `providerMessageId` is the response `sid`.
- **console** (`console-sms.provider.ts`, dev only): sends nothing, logs
  `SMS to ***<last 2 digits>: <n> chars`; id `console-<uuid>`.
- **fake** (`fake-sms.provider.ts`, tests only): records `{ to, body, statusCallbackUrl }` in
  `sent`; `failNext(error)` makes the next send throw; `reset()`; ids `fake-<n>`. Integration
  tests get it with `app.get<FakeSmsProvider>(SMS_PROVIDER)`.

Twilio errors are typed so the sender can decide whether to retry:

| Response | Error | Retry |
|---|---|---|
| 4xx with code 21610 (recipient replied STOP) | `SmsOptedOutError` | no |
| 4xx with code 21211, 21614 or 21408 | `SmsInvalidRecipientError` | no |
| any other 4xx (not 401, 403 or 429), or a 2xx without `sid` | `SmsRejectedError` | no |
| 401, 403 (bad or rotated credentials, code 20003), 429, 5xx, network error, timeout | `SmsUnavailableError` | yes |

A network error or timeout after Twilio accepted the request is retried and can duplicate a
message (Twilio Messages has no idempotency key); the sender accepts that (ruling R12, see [Sending](#sending)) and keeps its retry cap at 5 attempts.

Error messages carry only the HTTP status and the Twilio code (for example
`Twilio Messaging send failed: 400 (21610)`) or `network`/`timeout`. No provider logs or throws
a phone number, a message body, the response text or the auth token.

## Templates

`apps/api/src/notifications/templates.ts` is the source of truth for all copy; this page does not
repeat it. Two pure functions, no I/O:

- `renderSms(key, locale, vars)` for the keys `appointment.confirmed`, `appointment.reminder_24h`,
  `appointment.reminder_2h`, `appointment.changed`, `appointment.cancelled`, `visit.received`,
  `visit.eta_changed`, `visit.ready`, `customer.identity_linked`. Locale is `en` or `es`.
- `renderLinkNoticeEmail(locale, { shop, googleEmail, profileUrl })` returns `{ subject, text }`
  for the Google-link notice email (`profileUrl` = `${WEB_ORIGIN}/me/profile`).

Variables (`TemplateVars`): `shop`, `timezone` (IANA, used for date and time formatting),
`petNames` (appointments, 1 to 4) or `petName` (visits), `startsAt`, `readyAt`, `link`,
`googleEmail`. `startsAtEpoch` (reminders, for the send-time recheck; milliseconds since the epoch,
`startsAt.getTime()`) and `to` (email recipient)
are stored in the log row's `vars` but never rendered. A missing required variable throws.

Rules: every SMS starts with `Wagcast:` and names the shop; the confirmation ends with the opt-out
line (`Reply STOP to opt out.` / `Responde STOP para cancelar.`); no link shorteners. Every
rendered SMS is at most 320 characters in both locales (worst case: four 12-character pet names,
a 120-character link, a ready time). Spanish uses `la` instead of `las` for 1 o'clock times, and
U+202F/U+00A0 from `Intl` output are normalized to plain spaces (they would force UCS-2). A sentence
period after an `a.m.`/`p.m.` time is not doubled.

## Events

`apps/api/src/notifications/dispatcher.worker.ts` (`DispatcherWorker`, in `NotificationsModule`)
turns outbox events into `notification_log` rows. Every `NOTIFY_DISPATCH_INTERVAL_MS` (`0` = off;
tests call `runOnce(now)`), one instance at a time (`pg_try_advisory_xact_lock(hashtext('notify-dispatch'))`),
it reads up to 50 unprocessed events of the seven types below, oldest first. `media.purge` events
belong to `MediaPurgeWorker` and are never touched.

Each event is handled in its own transaction: the event row is locked `FOR UPDATE SKIP LOCKED`,
its log rows are inserted with `createMany({ skipDuplicates: true })`, and it is marked
`processed_at = now`. In that same update a `customer.identity_linked` payload loses `googleEmail`
and `notifyEmail` (other keys stay; ruling R18), whether or not a row was enqueued, so those
addresses live in the outbox only until dispatch. When the rule says skip, or the payload is
malformed, or it names a row that does not exist in the event's organization, the event is marked
processed and nothing is written. An error leaves the event unprocessed for the next run; other
events go on. The run holds one connection for the advisory-lock transaction and opens a second one
for each event in turn, so the Prisma connection pool needs at least 2 connections.

Log rows: `status QUEUED`, `channel SMS` with `provider` = `SMS_PROVIDER` (or `EMAIL` with
`provider` `email`), `locale` = `customer.locale` (always set), `template_key`, `vars` (no `link`:
the sender builds it with `TrackingLinkService.linkForOrg` and `trackingUrl`), `appointment_id`,
`customer_id`, `outbox_event_id`, `next_attempt_at = now`, and
`dedupe_key` = `outbox:<outboxId>:<channel>[:<visitId>]` (the visit id for visit events).
Every row's `vars` also has `shop` (location name) and `timezone`.

| Outbox type | Template | Enqueue when | Vars |
|---|---|---|---|
| `appointment.booked` | `appointment.confirmed` | appointment `BOOKED` with its start in the future, customer not deleted | petNames, startsAt, readyAt = `estimatedReadyAt` in drop-off mode |
| `appointment.changed` | `appointment.changed` | appointment `BOOKED` with its start in the future (not `IN_SHOP`: the ETA notice covers in-shop moves) | same as above |
| `appointment.cancelled` | `appointment.cancelled` | appointment `CANCELLED` and start still in the future | petNames, startsAt |
| `visit.received` | `visit.received` | visit `RECEIVED`/`IN_PROGRESS`/`READY` (ruling R21) | petName |
| `visit.eta_changed` | `visit.eta_changed` | visit `RECEIVED`/`IN_PROGRESS` | petName, readyAt = `eta_notified_eta` |
| `visit.ready` | `visit.ready` | visit `READY` | petName |
| `customer.identity_linked` | `customer.identity_linked` | customer not deleted | googleEmail; SMS row + EMAIL row (`vars.to = notifyEmail`) when `notifyEmail` is non-null |

Details:

- The rule lives in one pure function, `isRelevant(key, state, now)` in
  `apps/api/src/notifications/relevance.ts`; the sender calls it again at send time. A deleted
  customer is never relevant, for every template. Reminders (queued by the reminder worker, not
  from the outbox) are relevant while the appointment is `BOOKED` and its start is in the future.
- `startsAt` is `appointmentStartsAt` (drop-off time, or the first working segment); pet names
  follow the visits' `position`. `readyAt` is `null` in wait mode.
- `visit.eta_changed` reads the visit's current `eta_notified_eta` at dispatch time, not a value
  carried by the event. Two pending ETA events for one visit can therefore both carry the latest
  ETA (rare: the producer debounces ETA notices).
- `customer.identity_linked` has no appointment: `shop` and `timezone` come from the
  organization's default location (the oldest, as `LocationService.getDefault`).
- Consent is not checked here: the sender checks it at send time, so a STOP between queueing and
  sending applies (see [Sending](#sending)).
- Tracking links: `TrackingLinkService.linkForOrg(orgId, appointmentId)` returns the signed token
  or `null` (unknown, other organization, no start time); `linkFor` is the request-scoped variant
  that answers 404. `trackingUrl(webOrigin, token)` = `${webOrigin}/t/${token}` (one trailing `/` on the origin is
  dropped).

## Reminders

`apps/api/src/notifications/reminder.worker.ts` (`ReminderWorker`, in `NotificationsModule`)
queues `appointment.reminder_24h` and `appointment.reminder_2h` rows; the sender sends them. Every
`REMINDER_WORKER_INTERVAL_MS` (`0` = off; tests call `runOnce(now)`, which returns the rows
inserted), one instance at a time (`pg_try_advisory_xact_lock(hashtext('notify-reminders'))`,
one transaction for the run).

It reads `BOOKED` appointments of non-deleted customers whose start (`appointmentStartsAt`) is in
`(now, now + 24 h]` (pages of 200; the query matches a drop-off time or a segment start in that
range, then the exact start is checked). No index is dedicated to segment start or
`drop_off_at` alone; that is fine at MVP size and worth an index if the run gets slow.
For each kind, `reminderDue` in `reminder-window.ts` decides (all times in ms; `localHour` = the
hour of `now` in the location's timezone):

| Kind | Sent while | Only if the appointment was created before |
|---|---|---|
| `24h` | `[start − 24 h, start − 22 h)` | `start − 24 h` |
| `2h` | `[start − 2 h, start − 1 h)` | `start − 3 h` |

Both only while `8 ≤ localHour < 21` (08:00 to 21:00 location time). Outside its window a
reminder is never sent late: a window that falls entirely outside those hours queues nothing
(for example a 09:00 start never gets a 2 h reminder, its window being 07:00 to 08:00), and the
sender rechecks a queued reminder with `reminderStillSendable(kind, startsAtEpoch, now, localHour)`
(`now < start − 22 h` or `start − 1 h`, and the same hours, in `vars.timezone`). A reminder held
up past that (retries) is skipped as `window_closed`, never sent.

Rows are like the dispatcher's (`QUEUED`, `SMS`, `provider` = `SMS_PROVIDER`, customer locale,
`next_attempt_at = now`, `vars` = `shop`, `timezone`, `petNames`, `startsAt`) plus
`vars.startsAtEpoch` (`startsAt.getTime()`, ms), no `outbox_event_id`, and
`dedupe_key` = `reminder_<kind>:<appointmentId>:<startsAtEpoch>`, inserted with
`createMany({ skipDuplicates: true })`. A run that finds a reminder already queued inserts
nothing; a reschedule gives a new start, so a new key and a new reminder, and the sender drops the
old row as `start_changed`. Consent is not checked when queueing (same as the dispatcher): the
sender skips the row as `no_consent`. No rows are claimed, so no row locks are taken. An
appointment that cannot be planned (for example its location has an unknown timezone) is logged
by appointment id and error name and skipped; the run goes on with the others.

## Sending

`apps/api/src/notifications/sender.worker.ts` (`SenderWorker`, in `NotificationsModule`) sends
due rows. Every `NOTIFY_SEND_INTERVAL_MS` (`0` = off; tests call `runOnce(now)`, which returns
`{ sent, skipped, failed }`).

**Claim, then send.** A short transaction takes `pg_try_advisory_xact_lock(hashtext('notify-send'))`,
picks up to 20 rows with `status = QUEUED` and `next_attempt_at <= now`, oldest first
(`created_at, id`), `FOR UPDATE SKIP LOCKED`, sets `next_attempt_at = now + 2 min` and commits.
The rechecks and the provider call then run with no row lock held, and each result is written by
id `WHERE status = 'QUEUED'` (a row skipped meanwhile, for example by `DELETE /me`, keeps that
status). Another run cannot take a claimed row before the 2 min claim ends, and no send starts
more than 90 s (wall clock) after the run began: the window is checked before each row and again
right before each provider or mailer call (slow rechecks hold the row), so two runs never send the
same row. A held row keeps its claim and `attempts` and is retried after the claim. A crash
mid-run leaves the row `QUEUED` and it is retried 2 min later: a crash after the provider accepted
the message but before the result is written can send it twice. When the message went out but the
row is no longer `QUEUED` (for example `DELETE /me` skipped it meanwhile), its status is kept and
only `provider_message_id` and `sent_at` are recorded, so the delivery status callback can match it.

**Privacy on `DELETE /me`.** In the deletion transaction the customer's `QUEUED` rows become
`SKIPPED` `customer_deleted`, and every row of the customer gets `vars = {}` and
`customer_id = null`; a row with no customer is always skipped (recheck 2 below). A row queued
after the deletion (a dispatch that read the customer before `DELETE /me` committed) is caught by
that recheck: its `SKIPPED` `customer_deleted` write also sets `vars = {}` and `customer_id = null`
(ruling R17). The dispatcher takes no explicit customer lock, but its log insert takes an FK
`FOR KEY SHARE` lock on the customer row while it holds the outbox event, and `DELETE /me` locks the
customer and deletes that event: the two can deadlock. Postgres then aborts one side: an aborted
dispatch leaves the event for the next run, and `DELETE /me` reruns its transaction once (ruling
R24; a second abort answers 409 `CONFLICT`). See [account deletion](customers.md#account-deletion-delete-me).

**Clocks.** The claim (`next_attempt_at`), the 90 s send window and `stale` use each process's own
clock, so every server running the workers must be NTP-synced (drift well under 30 s).

**Duplicates on timeout (ruling R12).** A Twilio timeout or network error is retryable
(`SmsUnavailableError`). If Twilio had already accepted the message, the retry sends one
duplicate: a duplicate costs cents, while a missed confirmation is worse.

**Kill switch (ruling R20).** While `SMS_NOTIFICATIONS_ENABLED=false`, SMS rows are claimed like
any row and dropped as `SKIPPED` `disabled` (check 3 below): the switch drops, never holds, so
turning the flag on never sends a backlog. EMAIL rows are not affected by the switch.

Per row, in this order (`error` holds the code):

| # | Check | Result |
|---|---|---|
| 1 | customer deleted (or the row has no customer); first, so a late row is always scrubbed (ruling R23) | `SKIPPED` `customer_deleted`, with `vars = {}` and `customer_id = null` |
| 2 | created more than 48 h before `now` | `SKIPPED` `stale` |
| 3 | SMS while `SMS_NOTIFICATIONS_ENABLED=false` | `SKIPPED` `disabled` |
| 3 | SMS only: current SMS consent is not granted | `SKIPPED` `no_consent` |
| 4 | `isRelevant(key, current state, now)` is false (appointment status and start; visit status, the visit read from the source outbox event's `visitId`) | `SKIPPED` `not_relevant` |
| 4 | `appointment.confirmed` / `appointment.changed`: `startsAt`, `readyAt` and `petNames` are rebuilt from the current appointment (`appointmentVars`, as the dispatcher does), so a stale time is never rendered (ruling R21) | (no pets left: `SKIPPED` `not_relevant`) |
| 4 | `visit.eta_changed`: `vars.readyAt` is not the visit's current `eta_notified_eta` (a newer notice exists) | `SKIPPED` `superseded` |
| 4 | reminders: `vars.startsAtEpoch` missing or not the current start | `SKIPPED` `start_changed` |
| 4 | reminders: past the window's end (24 h: `start − 22 h`; 2 h: `start − 1 h`) or outside 08:00–21:00 in `vars.timezone` (missing or unknown timezone included) | `SKIPPED` `window_closed` |
| 5 | templates with a link: `TrackingLinkService.linkForOrg` returns `null` | `SKIPPED` `no_link` |

Then the message is rendered and sent. SMS: `renderSms` with `vars.link =
trackingUrl(WEB_ORIGIN, token)`, to `customer.phone_e164`, with status callback
`${API_PUBLIC_URL}/v1/webhooks/twilio/status` when `API_PUBLIC_URL` is set (else none).
EMAIL (only `customer.identity_linked`, no SMS consent needed): `renderLinkNoticeEmail` with
`profileUrl = ${WEB_ORIGIN}/me/profile`, to `vars.to`, through the configured mailer. The dev-only
console mailer prints the recipient and the text to the log; production refuses `EMAIL_PROVIDER=console`.

| Send result | Row |
|---|---|
| success | `SENT`, `sent_at = now`, `provider_message_id` (null for email), `attempts + 1` |
| `SmsUnavailableError`, any untyped provider error, or a mailer error | `attempts + 1`, `error` `unavailable`; stays `QUEUED` with `next_attempt_at = now + 1, 5, 15, 60 min` after attempt 1, 2, 3, 4; `FAILED` after the 5th |
| `SmsOptedOutError` (Twilio 21610) | `FAILED` `opted_out`, and `ConsentService.applyStop(phone, now)` |
| `SmsInvalidRecipientError` / `SmsRejectedError` | `FAILED` `invalid_recipient` / `rejected` |
| render error (a missing variable) or an unknown template | `FAILED` `render_failed` / `unknown_template` |

Any other error while handling a row (for example the database) leaves it `QUEUED` with its
claim and `attempts` unchanged; it is retried after the claim, and the `stale` check ends it after 48 h.
The `SENT` write is tried up to 3 times, so a short database error after the provider accepted
the message does not leave the row to be sent again after the claim. Every final status
(`SENT`, `FAILED`, `SKIPPED`) of a `customer.identity_linked` row also sets `vars = {}`: the
link notice's email addresses are not kept after use (ruling R23, as R18 for the outbox payload).

`applyStop(phoneE164, now)` (`consent.service.ts`, shared with the inbound STOP webhook): for
every non-deleted customer with that phone in every organization, appends `granted = false`
(`INBOUND_STOP`, `changed_at = now` or 1 ms after the latest row) plus audit `customer.consent`
(actor `SYSTEM`) when the current consent is `true` or the customer has no SMS consent row (opt-out
evidence). A customer whose latest row is already `false` is left alone. Customers are resolved
first, then each one is handled in its own transaction (customer row `FOR UPDATE`, as `setSms`).
Returns the number of customers changed. A failing customer does not stop the others: after trying
all of them it throws `ApplyStopError` (an `AggregateError` with `changed` and `total`; its message
has counts only, never the phone), so the inbound webhook can still answer with an error.

Logs name the row id, template key, status and error code only; never a phone number, an email
address, a message body or `vars` (provider errors are logged by class name, never by message).

## Webhooks

`apps/api/src/notifications/twilio-webhooks.controller.ts`, signature in `twilio-signature.ts`.
Both routes are `@Public()` (no auth guard), excluded from OpenAPI, take
`application/x-www-form-urlencoded`, and are rate limited per IP in separate buckets (ruling R16),
so a burst of status callbacks can never turn an inbound STOP into a `429`: inbound 120 per minute,
key `twilio:ip:inbound:<hash(ip)>`; status 600 per minute, key `twilio:ip:status:<hash(ip)>`. The
limit runs before the signature check, so production behind a proxy must set `TRUST_PROXY`
correctly; otherwise every request shares the proxy's IP (or a client can spoof
`X-Forwarded-For`).

**Signature.** `X-Twilio-Signature` must equal base64 HMAC-SHA1 (key `TWILIO_AUTH_TOKEN`) of
`${API_PUBLIC_URL}/v1/webhooks/twilio/<route>` followed by every POST param's key and value, keys
sorted; compared with `timingSafeEqual`. Missing or bad signature → `403` and nothing changes. When
`API_PUBLIC_URL` or `TWILIO_AUTH_TOKEN` is unset (console/fake development), every request gets
`403`: a webhook that cannot verify changes nothing. Form bodies are parsed flat (`extended: false`
in `configureApp`) so the params are exactly what Twilio signed; a repeated key is refused with `403`.

**`POST /v1/webhooks/twilio/inbound`** (owner replies). Keyword from `OptOutType` when present, else
`Body.trim().toUpperCase()`:

| Keyword | Action |
|---|---|
| `STOP`, `STOPALL`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`, `OPTOUT`, `REVOKE`, `ALTO`, `PARAR`, `CANCELAR` | `applyStop(From, now)` |
| `START`, `UNSTOP`, `YES` | `applyStart(From, now)` |
| anything else (`HELP` included) | nothing |

STOP is global per phone: the toll-free number is shared, so it applies in every organization.
STOP writes an opt-out row (`INBOUND_STOP`) even for a customer with no consent row, as evidence
(ruling R10). `applyStart` re-grants (`INBOUND_START`, audit `customer.consent`, actor `SYSTEM`)
only customers whose latest SMS consent row is `INBOUND_STOP`; a consent turned off from the
profile or by reception stays off, and a customer never stopped gets nothing. A customer with no
consent row who texts STOP and then START ends opted in (`INBOUND_START`): START is an explicit
opt-in to our number (ruling R15). It has the same per-customer transactions and error handling as
`applyStop` (`ApplyStartError`). The answer is `200` `<Response/>` (`text/xml`): Twilio Advanced
Opt-Out sends the STOP/START/HELP replies itself. If applying the change fails the answer is
`500`; the log has the error class name only. Twilio does not retry it, but Twilio Advanced
Opt-Out still blocks sends to that phone, and the sender treats error 21610 as a STOP
(`applyStop`), so the opt-out is recorded on the next send.

Note for Plan 07 (profile copy): a customer who opted out by text and then ticks SMS again in the
profile gets consent `true`, but Twilio still blocks the phone; the next send fails with 21610 and
turns consent off again. They must text START to the shop number. The profile should say so.

**`POST /v1/webhooks/twilio/status`** (set per message by the sender as the status callback). Finds
the `notification_log` row by `provider_message_id` = `MessageSid`:

| `MessageStatus` | Row |
|---|---|
| `delivered` | `SENT` or `FAILED` → `DELIVERED`, `error` cleared |
| `undelivered`, `failed` | `SENT` → `FAILED`, `error` = `ErrorCode` (digits; else the status) |
| anything else | ignored |

`DELIVERED` never moves back; `QUEUED` rows (owned by the sender) and `SKIPPED` rows keep their
status. An unknown sid answers `204` and changes nothing. A verified request answers `204` (or
`500` if the update fails). A status callback that arrives before the sender stored
`provider_message_id` finds no row and is dropped: the row stays `SENT` (rare, harmless).

Logs never carry `From`, `To`, `Body`, the signature or error causes (they can hold the phone).

**Twilio console setup (owner).** In the Messaging Service used for notifications
(`TWILIO_MESSAGING_SERVICE_SID`): Integration → Incoming messages → "Send a webhook", request URL
`https://<api>/v1/webhooks/twilio/inbound`, method `POST`, where `<api>` is `API_PUBLIC_URL`
exactly (same scheme, host and no trailing slash, or signatures fail). Keep Advanced Opt-Out on
(Opt-out management) so Twilio answers the keywords. Leave the service's status callback empty:
the API sets `${API_PUBLIC_URL}/v1/webhooks/twilio/status` on each message.
