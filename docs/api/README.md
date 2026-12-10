# API modules

One page per area. All paths are under `/v1`.

Referencing ids in a body: one unknown referenced id is 404; invalid entries inside a list are 400.

- [Audit](audit.md) - OWNER-only audit log reader
- [Settings](settings.md) - location settings, weekly hours, closures
- [Resources](resources.md) - resource types (stations, kennels) and resources
- [Catalog](catalog.md) - service categories, services (stage/resource rule) and the size x coat price matrix
- [Staff](staff.md) - employees (profile, skills, services), working hours, time off
- [Owner sign-in](owner-sign-in.md) - Google sign-in for owners (nonce, ID token check, link ticket on phone verify, link outbox row), feature flag, cookies
- [Customers](customers.md) - staff customer search/create/edit and the owner `/me` profile
- [Pets](pets.md) - pets and vaccines for owners and staff, owner pet history, EMPLOYEE "today" scope, encrypted medical notes, duplicate merge
- [Public](public.md) - unauthenticated locations, services, employees and breeds for the booking web
- [Availability](availability.md) - `GET /availability` online slots for anonymous visitors (inline pets) and owners (saved pets), 7-day cap, engine error mapping, rate limit
- [Booking](booking.md) - `POST/GET/DELETE /holds` (slot holds with new pets, expiry, `replaceHoldId`, hold sweeper), `POST /appointments` (confirm a hold, save pending pets, `usePets`), `/me/appointments` (owner list, detail, cancel, reschedule), `/staff/appointments` and `/staff/walk-in` (staff book, read, move, cancel/no-show, walk-in) and the shared booking core: pet resolver, slot codec, verdict mapping, plan writer, hold release, active-customer check
- [Media](media.md) - presigned photo and vaccine card uploads (`POST /media/uploads`, `complete` with size, type and GPS checks), presigned downloads, `clientRef` replays, rate limits, `assertAttachable`, pet photo / vaccine card attach, staff delete of visit photos, purge worker
- [Tracking](tracking.md) - signed tracking links (`v1.<id>.<exp>.<sig>`, HMAC, 7-day expiry), public `/track/:token` view, stream and media (rate limit, `LINK_INVALID`), owner tracking (`/me/appointments/:id/tracking`), live updates: Redis pub/sub channels, SSE event shape, heartbeat, polling fallback
- [Visits](visits.md) - check-in (`POST /staff/appointments/:id/check-in`: weight and requote, kennel, vaccine policy, price adjust, initial steps, ETA baseline, `visit.received` outbox, realtime event), steps (`POST /staff/visits/:id/steps`: idempotent START/SKIP/READY, on-behalf marking, report publish at Ready, ETA notice) and corrections (`PATCH /staff/visits/:id/steps/:stage`), observations (`POST /staff/visits/:id/observations`), report edits (`PATCH /staff/visits/:id/report`, 24 h lock), visit detail (`GET /staff/visits/:id`), the caller's day (`GET /staff/my-visits`), check-out and payments (`POST /staff/appointments/:id/check-out`: pickup, kennel release, recorded payments, completion; `GET /staff/appointments/:id/payments`), the day board (`GET /staff/board`) and its SSE stream (`GET /staff/board/stream`), the per-segment move (`PATCH /staff/segments/:id`), `VisitAccess` (EMPLOYEE visit scope), staff visit view
- [Notifications](notifications.md) - SMS notifications: consent sources and views, the `notification_log` queue (dedupe key, retry schedule), configuration (`SMS_PROVIDER`, Twilio Messaging Service, kill switch, worker intervals), Twilio webhooks (inbound STOP/START, status callbacks)
