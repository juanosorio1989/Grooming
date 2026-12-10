# Tracking

Owner-facing tracking: signed links, the public tracking page API and stream,
owner tracking, and the live-update plumbing. Code: `apps/api/src/tracking/`
and `apps/api/src/realtime/`. Pet history is in [Pets](pets.md).

Index: [Signed links](#signed-links), [Trackable appointments](#trackable-appointments), [Public routes](#public-routes-public-token-in-the-path), [Owner routes](#owner-routes-customerauth), [Live updates](#live-updates).

## Signed links

`TrackingLinkService` (exported by `TrackingModule`).

- `linkFor(appointmentId)`: the signed token for an appointment of the request's organization;
  unknown, other organization or no start time → 404. It calls `linkForOrg`.
- `linkForOrg(orgId, appointmentId)`: the same for an explicit organization (workers have no
  request), `null` instead of 404. The notification sender builds the message URL with
  `trackingUrl(WEB_ORIGIN, token)` (`apps/api/src/notifications/tracking-url.ts`, `<origin>/t/<token>`;
  one trailing `/` on the origin is dropped).

- Format: `v1.<appointmentId>.<expSec>.<sig>`, where `sig` =
  base64url(HMAC-SHA256(`TRACKING_LINK_SECRET`, `"v1.<appointmentId>.<expSec>"`)).
  The secret is base64 of 32 bytes; the decoded bytes are the HMAC key.
- `exp` = end of the appointment's local day (location time zone) + 7 days
  (`expiryFor`), e.g. a start of 2026-03-07 15:00 ET expires at
  2026-03-14 23:59:59.999 ET (`2026-03-15T03:59:59.999Z`, after the DST change).
  The appointment start is `appointmentStartsAt` (drop-off time, else the first work segment).
- `verify` compares the base64url signature strings in constant time
  (`timingSafeEqual`; strings, not decoded bytes, so no alternative encoding of
  the same bytes is accepted). Bad format, bad signature or `exp <= now` → null;
  otherwise `{ appointmentId, exp }` (`exp` = the link expiry, whole seconds).
- Rotating `TRACKING_LINK_SECRET` invalidates every link. The secret and token
  signatures are never logged.

## Trackable appointments

An appointment is trackable when it belongs to this organization, is not `HELD`
(nor a hold-shaped row), is not `CANCELLED` before check-in (`checked_in_at`
null), and its customer is not deleted (a deleted account's visits stay for the
shop but are no longer shown). Anything else is `404 NOT_FOUND`.

## Public routes (`@Public`, token in the path)

All three share one rate limit: 120 requests per IP per minute
(`rl:track:ip:<hash>`, `429 RATE_LIMITED`), checked before the token. An
invalid, altered or expired token is `401 LINK_INVALID`.

- `GET /track/:token` → `TrackView`: `appointmentId`, `status`, `bookingMode`,
  `startsAt`, `dropOffAt`, `pollAfterSec: 30` and pets by position (`visitId`,
  `petName`, `species`, services' localized names, `status`, `etaAt`,
  `readyAt`, steps, `report`). Steps by sort: `at` = `startedAt ?? finishedAt`,
  `by` = performer's `employee_profile.display_name`, else `"Staff"`, null when
  nobody performed it. `report` is null until published; then summary,
  recommendations, `nextVisitWeeks`, `publishedAt`, observations (`kind`,
  `severity`, `note`, `mediaId`) and READY `BEFORE`/`AFTER`/`STEP` media ids.
  A soft-deleted pet is left out of `pets`.
  No owner name, phone or email and no staff email appear in the view.
- `GET /track/:token/stream` → SSE of the appointment channel (see Live
  updates). Same token and trackable checks before the stream opens. The
  stream ends at the link's expiry or after 30 min, whichever is first; a
  reconnect is checked again (an expired link gets `401`). There is no
  per-IP cap on open streams yet (Plan 09).
- `GET /track/:token/media/:mediaId` → `MediaUrl` (presigned GET, 600 s). The
  media must be `BEFORE`/`AFTER`/`STEP`, `READY`, of a live (not
  soft-deleted) pet, on a visit of this appointment whose report is
  published; else `404`. A link for one
  appointment never reads another appointment's media.

## Owner routes (`@CustomerAuth`)

- `GET /me/appointments/:id/tracking` → the same `TrackView`.
- `GET /me/appointments/:id/tracking/stream` → the same SSE, with the normal
  `Authorization` header.

The customer must be active (deleted → `401`); the appointment must be their own
and trackable, else `404`.

## Live updates

Visit changes are pushed to clients over Server-Sent Events (SSE): the staff
board stream (see [Visits](visits.md)) and the tracking streams above.

- **Transport:** writes publish a `VisitEnvelope` as JSON on Redis channels
  `org:{orgId}:appt:{appointmentId}` and
  `org:{orgId}:board:{locationId}:{date}`. One shared subscriber connection
  serves all streams; a channel is subscribed on the first listener and
  unsubscribed when the last one leaves. A failed publish is logged and never
  fails the committed write.
- **Event shape:** the SSE `event` name is the event `type` (`visit`,
  `segment`, `kennel_conflict`) and `data` is the `VisitEvent` JSON
  (`type`, `appointmentId`, `visitId`, `step`, `stepStatus`, `status`, `eta`,
  `at`). Routing fields (`orgId`, `locationId`, `date`, `staffIds`) are never
  sent to clients. Tracking streams also drop any event whose appointment is
  not the tracked one.
- **Subscribe failure:** if Redis cannot SUBSCRIBE, the stream errors (the SSE
  connection closes) instead of staying open with only pings; the client
  reconnects or falls back to polling, and a later request subscribes afresh.
- **Schema strip:** each event is re-parsed with `VisitEventSchema`, so unknown
  keys are stripped and an event failing the parse is logged and dropped.
- **Heartbeat:** every 25 s the server sends `event: ping` with `data: {}` so
  proxies keep the connection open.
- **Lifetime:** every stream (public tracking, owner tracking, staff board)
  ends after `SSE_MAX_STREAM_MS` (30 min, `realtime/sse.ts`); the public
  tracking stream ends at its link's expiry if that is sooner. Clients
  reconnect, and the reconnect re-checks the credential and access (an
  expired link, a deleted customer, a deactivated staff member).
- **Polling fallback:** clients that cannot hold an SSE connection (or lose it)
  poll the regular read endpoint every 30 s (`pollAfterSec`).
