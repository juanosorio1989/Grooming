# Notifications (SMS)

Code: `apps/api/src/notifications/` (later tasks). Contracts: `packages/contracts/src/customers.ts`,
`booking.ts`, `account.ts`. Schema: `NotificationLog`, `Consent` in `apps/api/prisma/schema.prisma`.

Index: [Overview](#overview), [Configuration](#configuration), [Templates](#templates).

## Overview

Transactional SMS to pet owners (booking confirmations, reminders, visit updates), in the
customer's locale (English or Spanish), sent through a Twilio Messaging Service.

- **Consent.** An SMS goes out only when the customer's latest `SMS` consent row is granted.
  Sources (`ConsentSource`): `BOOKING_FORM` (opt-in checkbox, `smsConsent` on `POST /appointments`),
  `PROFILE` (`smsConsent` on `PATCH /me`), `RECEPTION` (`smsConsent` on staff customer create/patch),
  `INBOUND_STOP` / `INBOUND_START` (the owner texts STOP or START).
  Views: `CustomerView.smsConsent` (`/me`, staff customer views) and
  `StaffAppointmentView.customerSmsConsent` (reception's "no messages" badge). Until the consent
  service lands, both read `false` and the write fields are accepted but not yet stored.
- **Queue.** Events come from the transactional outbox. A dispatcher turns each event into
  `notification_log` rows; a sender sends due rows. `dedupe_key` is unique per organization, so
  one logical message is queued once even when an event is processed again. `vars` holds the
  template variables captured at queue time; `next_attempt_at` schedules the next try;
  `outbox_event_id` points at the source event.

## Configuration

All keys are validated at boot in `apps/api/src/config/env.ts`; an invalid value stops the API
and the error names the key only.

| Key | Default | Rule |
|---|---|---|
| `SMS_PROVIDER` | `console` | `console` logs messages; `twilio` sends; `fake` is for tests and allowed only when `NODE_ENV=test` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | unset | required when `SMS_PROVIDER=twilio` (shared with OTP) |
| `TWILIO_MESSAGING_SERVICE_SID` | unset | required when `SMS_PROVIDER=twilio` |
| `API_PUBLIC_URL` | unset | public API base URL, no trailing slash; Twilio webhook signatures are checked against it; required when `SMS_PROVIDER=twilio` |
| `SMS_NOTIFICATIONS_ENABLED` | `false` | `true`/`false`; kill switch: `false` queues and sends nothing |
| `NOTIFY_DISPATCH_INTERVAL_MS` | `10000` | dispatcher interval; `0` = off |
| `NOTIFY_SEND_INTERVAL_MS` | `10000` | sender interval; `0` = off |
| `REMINDER_WORKER_INTERVAL_MS` | `60000` | reminder worker interval; `0` = off |

Production (`NODE_ENV=production`) requires `SMS_PROVIDER=twilio` (error: `production requires
twilio`), like `OTP_PROVIDER`. Tests use `SMS_PROVIDER=fake` with every notification worker off
(`apps/api/test/support/test-env.ts`). Twilio credentials live only in the gitignored `.env`.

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
`googleEmail`. `startsAtEpoch` (reminders, for the send-time recheck) and `to` (email recipient)
are stored in the log row's `vars` but never rendered. A missing required variable throws.

Rules: every SMS starts with `Wagcast:` and names the shop; the confirmation ends with the opt-out
line (`Reply STOP to opt out.` / `Responde STOP para cancelar.`); no link shorteners. Every
rendered SMS is at most 320 characters in both locales (worst case: four 12-character pet names,
a 120-character link, a ready time). Spanish uses `la` instead of `las` for 1 o'clock times, and
U+202F/U+00A0 from `Intl` output are normalized to plain spaces (they would force UCS-2).
