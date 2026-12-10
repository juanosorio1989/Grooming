# Handoff

Last update: 2026-12-10 · Plan 06 merged to `main`; next is Plan 07

## Done

- Plan 01 merged to `main` (see git history and `docs/provenance.md`).
- Plan 02 merged to `main`: `pricing`, `tracking` and the grooming `availability` planner
  (`docs/superpowers/plans/2026-11-18-mvp/02-domain-packages.md`). The final review fix wave
  (`513b997` kennel backtracking, `aea04fa` skip-ahead clamp) passed a scoped re-review.
- Plan 03 merged to `main` (PR #4): catalog, staff, pets, public reads, audit reader, seed.
- Plan 04 split into 04a and 04b (owner-approved 2026-11-21). The owner confirmed the three Plan 02 decisions below.
- Plan 04a merged to `main` (PR #5, `dd2f54b`)
  (`docs/superpowers/plans/2026-11-18-mvp/04a-owner-signin-availability.md`): owner Google sign-in API
  (nonce/ticket, link on OTP verify, Profile link/unlink, `/me` identities, outbox row, 90-day customer refresh),
  `OTP_CHANNELS` (owner request, default `sms`), `GET /availability` (online, 7-day cap). Every task reviewed by
  reviewer-opus; final branch review fix wave applied.
- Plan 04b done (`docs/superpowers/plans/2026-11-18-mvp/04b-booking-writes.md`, API docs `docs/api/booking.md`):
  holds with new pets + sweeper, confirm with duplicate-pet choice, owner list/cancel/reschedule, staff-mode
  `/availability`, staff booking/move/cancel/no-show/walk-in, `GET /me/export`, `DELETE /me`. Every task reviewed by
  reviewer-opus; two independent final reviews; one fix wave (lock order, deadlock → 409 CONFLICT).
  Every 04b carry-over from 04a is done except the ones moved below.
- Plan 05 merged to `main` (`docs/superpowers/plans/2026-11-18-mvp/05-visits-media-realtime.md`, API docs
  `docs/api/media.md`, `visits.md`, `tracking.md`): media lifecycle (presigned uploads, purge worker, export links),
  tracking steps and realtime (Redis pub/sub, SSE), check-in, steps, observations, report card, check-out with
  recorded payments (idempotent `client_ref`), day board with per-segment move, signed tracking links and public
  tracking page, owner pet history, ETA recompute worker, kennel overstay worker; the seed adds three past visits
  with steps, observations, published reports and payments. Every task reviewed by reviewer-opus; two
  independent final reviews; one fix wave, approved by a scoped re-review (591/591 integration tests, no drift).
- Plan 06 merged to `main` (`docs/superpowers/plans/2026-11-18-mvp/06-notifications-sms.md`, API docs
  `docs/api/notifications.md`): every task reviewed by reviewer-opus; two independent final reviews; one fix
  wave (rulings R20–R25) approved by a scoped re-review (695/695 integration tests). Sending stays off
  (`SMS_NOTIFICATIONS_ENABLED=false`) until Twilio approves the toll-free number.
  (`docs/superpowers/plans/2026-11-18-mvp/06-notifications-sms.md`, API docs `docs/api/notifications.md`): EN/ES
  templates, SMS providers (console, Twilio Messaging, fake), consent capture and views, outbox dispatcher,
  sender with rechecks and retries, reminders by DB polling, Twilio inbound (STOP/START) and status webhooks,
  Google link notice (SMS + email), privacy on `DELETE /me`. Rulings R1-R24 are in the plan.

## Next

- Plan 07, then 08 → 09. SDD ledgers (rulings, deferred minors) are in
  `.superpowers/sdd/<plan>/progress.md` (git-ignored).
- Integration tests: `pnpm --filter @grooming/api test:int -- <name>` ignores the filter (full run ~7 min).
  Targeted: `cd apps/api && pnpm exec dotenv -e ../../.env -- vitest run --config vitest.int.config.mts <name>`.
  Never run two integration runs at once (shared test DB).

## Blocked on the owner (before launch, not blocking code)

- **SMS only (owner, 2026-11-27):** no WhatsApp for now. OTP stays on SMS (`OTP_CHANNELS=sms`) and Plan 06 sends
  owner notifications by SMS. US notification SMS (not Verify) need a registered sender (A2P 10DLC or verified
  toll-free); check Twilio's sole-proprietor path (no EIN yet) before Plan 06 goes live.
  Chosen 2026-12-05: toll-free verification as Sole Proprietor. Prepared: `/terms` and `/sms` (opt-in proof) on the
  static site, and the form answers in `docs/legal/twilio-toll-free-verification.md`. Owner: deploy the site, buy the
  toll-free number, submit the form. Plan 06 must follow that file's "Rules for the code".
  Owner decision 2026-12-06: submit now under the owner's legal name, "doing business as Wagcast" (option A).
  **To do before the first shop signs:** file a Certificate of Assumed Name ("Wagcast") with the county clerk,
  then update the Twilio business name. An LLC later would replace it (and bring an EIN).
- **Twilio form sample (owner):** if the toll-free verification form was already submitted, its sample messages
  still say "Manage your booking" (#1) and end the ES "ready" sample with STOP (#3); update them in the
  Twilio console to match the file.
- **Twilio steps for Plan 06 (owner):** buy the toll-free number and submit the verification
  (`docs/legal/twilio-toll-free-verification.md`); create a Messaging Service and put its SID in
  `TWILIO_MESSAGING_SERVICE_SID`; set `API_PUBLIC_URL`; set the inbound webhook URL
  `https://<api>/v1/webhooks/twilio/inbound` in the Messaging Service (check menu names in the console;
  see `docs/api/notifications.md`); enable Advanced Opt-Out; set `TRUST_PROXY` correctly in production;
  turn on `SMS_NOTIFICATIONS_ENABLED=true` only after approval (while it is `false`, due SMS rows are dropped as
  `SKIPPED` `disabled`, never sent later: turning it on sends no backlog, ruling R20). The Prisma pool must allow at
  least 2 connections. Servers running the workers must be NTP-synced (the send claim uses each process's clock).
- **Owner questions (Plan 06):** the ES copy "reservado"/"listo" does not agree with female or plural pets;
  a reschedule inside 24 h sends "changed" plus a new reminder (R14); STOP then START from a never-opted-in
  customer ends opted in (R15); `CANCEL`/`CANCELAR` are opt-out keywords, so a customer who replies "CANCELAR"
  to cancel a booking is unsubscribed from every shop and the booking is not cancelled (copy or keyword decision);
  the first SMS a customer gets may have no STOP line (walk-in, or consent given after booking): decide on an
  opt-in confirmation SMS or appending STOP to the first message.
- **Name and domain (owner, 2026-12-03):** the product name is **Wagcast**. The owner bought `wagcast.com`
  (primary) and `wagcast.app` (redirects to the primary). Before launch: rename the "Grooming" placeholder in product
  copy (code package names stay `@grooming/*`). Both domains are on Cloudflare (2026-12-03). The static
  site `site/` (landing + `/privacy`) is the public page until Plan 07; one-time setup in `site/README.md`.
- **Google production:** needs the domain above, the privacy policy live at `https://wagcast.com/privacy` (draft in `docs/legal/`), then in Google
  Cloud: verify the domain, authorized domain, Branding (name, support email, policy URL), production origin on the
  OAuth client, Publish app.

## Spec change 2026-11-20

- Owner sign-in: Google (one tap) or phone code; phone verified once per shop;
  customer refresh 90 days. Spec page `docs/superpowers/specs/2026-11-18-mvp-design/owner-sign-in.md`.
  API goes in Plan 04, link-notice templates in Plan 06, web in Plan 07.
- Google OAuth web client created by the owner (2026-11-20, project `Grooming`,
  Testing mode, origins `http://localhost:3000` and `http://localhost`). Its ID is
  in the local `.env` (`GOOGLE_OAUTH_CLIENT_IDS`, `NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID`).
  Plan 04/07 add both to `.env.example` as placeholders. Still open for
  production: privacy-policy URL in Branding, production origin, Publish app;
  optionally a Twilio Verify custom SMS template for Android autofill.

## Carry-over for later plans

- Any plan (unchanged from before 04b):
  - org provisioning must write settings that pass `LocationSettingsSchema` (invalid stored settings make PATCH 500);
  - any future role-changing path (CLI/admin) must reuse the last-login-capable-owner guard;
  - deactivating a service/resource/employee with future bookings has no warning yet (Plan 08 UI);
  - staff vaccine edit keeps the original verifier stamp (decide: re-stamp or clear);
  - location settings cache TTL is 30 s across processes.
- Known limits from 04b: kennels never pass local midnight (a late drop-off whose pickup grace passes midnight gets
  no slot, even with override); a residual deadlock while releasing an expired hold is answered 409 `CONFLICT`
  (client retries), never 500; `/me/pets*` answers 404 (not 401) for a deleted customer's still-valid access token.
- From Plan 05 to Plans 06-09 (each follow-up names its plan):
  - Plan 06: send the `visit.received`, `visit.ready` (report published at Ready) and `visit.eta_changed` outbox rows (payload `{ visitId }`) as SMS; there is no pickup row; use
    `TrackingLinkService.linkFor` for the tracking link in messages; skip deleted customers;
  - Plans 07/08: SSE must be fetch-based (EventSource cannot send the bearer header for staff; the public tracking
    stream is token-in-path); polling fallback exists; every stream ends after 30 min (the public one at its link
    expiry if sooner), so clients reconnect;
  - Plan 07: owner pet history pagination (the history returns the list in one page);
  - Plan 08: payment void or refund (payments are record-only today);
  - Plan 08: kennel sharing between pets of one appointment;
  - Plan 08: automatic re-planning when the size class changes at check-in (today a requote only);
  - Plan 08: per-pet cancel, and with it the EMPLOYEE pet-scope revisit (a cancelled `pet_visit` inside a
    non-cancelled appointment is ignored);
  - Plan 08: stored plans whose `duration_min` drifted from their times answer `MALFORMED_PLAN` on a segment move;
    re-plan them (check-out and the overstay worker now keep kennel `duration_min` in step); a check-out less
    than 30 s after the kennel starts rounds `duration_min` to 0 (consider a minimum of 1);
  - Plan 08: a whole-request check-out replay ignores `pickedUpByName` (a retry that only fixes the name keeps
    the old one); decide how a pickup-name correction works;
  - Plan 08 UI: a 409 on a step or check-out retry means "refresh and show the current state";
  - Plan 08: the kennel conflict is re-flagged and re-published every worker tick while it lasts; the overstay
    extension publishes a `visit` event, consider event type `segment`;
  - owner decision (Plan 08): EMPLOYEE reads allergies and temperament of any `?date=` on my-visits and the board
    (decide whether to limit them to today, as pet notes are);
  - Plan 09: cap concurrent public SSE connections (per IP and per token) and key the `track:ip` rate limit
    correctly behind Cloudflare (`TRUST_PROXY`).
- Plan 09 hardening (from the Plan 05 reviews):
  - media purge worker: attempt counter and a batch transaction;
  - media complete holds its transaction during the S3 copy;
  - `uploads/` lifecycle (see below);
  - `GET /me/export` answers 500 for an appointment without segments;
  - test flake class: fixtures seeded from `Date.now()` near local midnight;
  - holds race flake: `CONFLICT` vs `SLOT_TAKEN` under concurrency;
  - workers: a session-level advisory lock instead of holding a pooled connection in an outer transaction;
  - test gaps: T4 (purge), T6 M4, T7 M4, T9 OWNER check-out, T10 M4, T12 M3; integration test of the 30-min end
    of the owner and board streams;
  - ETA worker loads every RECEIVED/IN_PROGRESS visit and filters the day in code; filter by local-day bounds in
    the query.
- Plan 06 (from the final reviews):
  - outbox rows that keep failing have no attempt cap (the dispatcher retries every tick);
  - the reminder candidate query has no dedicated index (fine at MVP size);
  - a crash after Twilio accepted a message can resend it about 2 minutes later;
  - a status callback that arrives before `providerMessageId` is stored is dropped.
  - `DELETE /me` can deadlock with the dispatcher (FK `FOR KEY SHARE` on the customer vs the outbox delete):
    Postgres aborts one side; `DELETE /me` reruns once (R24), the dispatcher retries next tick; a second abort of
    `DELETE /me` answers 409 `CONFLICT` (watch for it in logs once live);
  - the kill switch drops due SMS rows as `SKIPPED` `disabled` (R20): turning it off during an incident loses
    those notices for good, by design;
  - Plan 07 profile copy: a customer who opted out by text and re-ticks SMS in the profile is turned off again on
    the next send (Twilio still blocks); they must text START.
- Plan 07: Turnstile on anonymous `POST /holds` (security-quality.md, "(call)"; anonymous holds can squat slots at
  20 per IP per 10 min); and from 04a (accept or polish): feature-off routes answer 400/401 before 404; empty `Authorization`
  counts as anonymous on `/availability`; `"unknown"` client IPs share one rate-limit bucket.
- Plan 09: R2 lifecycle rule expiring noncurrent versions within 1 day (versioning keeps deleted media, rejected
  GPS files and overwritten or deleted staging uploads); CORS for browser PUT/GET on the bucket (local SeaweedFS too,
  for Plans 07/08; PUTs go to the `uploads/` prefix).
- Plan 09: lifecycle rule expiring `uploads/` objects after 1 day (staging leftovers from re-PUT after complete).
- Plan 09: revisit `/availability` limits with the timing logs (debug per request, warn above 1 s).
- Availability hardening (any plan that touches it):
  - add the kennel-backtrack drop-off input to `validate-plan.test.ts` "accepts every slot";
  - key the `freeKeys` memo in `search.ts` by map kind (`e:`/`r:`) as well as id.

## Decisions made during Plan 02 (owner confirmed 2026-11-21)

- In wait mode, the first pet's first segment starts exactly at the slot time. Later pets start at or after it, with no idle limit.
- `validateSteps` ignores SKIPPED steps that never started (a skip ahead is valid at any time).
- The name-leak grep excludes `*.md`, because prose docs may name the source product.

## Open questions

None.
