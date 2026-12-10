# Visits

Staff visit routes live in `apps/api/src/visits/`. All paths are under `/v1`.
Index: [Check-in](#check-in), [Check-out and payments](#check-out-and-payments), [Steps](#steps), [Step corrections](#step-corrections), [Observations](#observations), [Report edits](#report-edits), [Visit detail](#staff-visit-detail), [My visits](#my-visits), [Day board](#day-board), [Board stream](#board-stream), [Segment move](#segment-move), [Workers](#workers).

Every write follows the visit write order: validate outside the transaction →
lock the appointment row, then its visits in id order (`FOR UPDATE`; step writes
lock only the one visit row) → writes → outbox → commit → realtime publish
(never inside the transaction).

Residual deadlock: check-in then locks `pet_vaccine` and `pet` rows, while
`DELETE /me` (customer → pets → appointments) and vaccine updates (pet →
vaccine) lock some of the same rows in another order. When they race,
Postgres aborts one transaction (`40P01`) and it answers 409 `CONFLICT`
(`isTxConflict`); nothing is half-written and the client retries.

## Check-in

`POST /staff/appointments/:id/check-in` (OWNER, RECEPTION; EMPLOYEE 403) →
`200 CheckInResult`.

Body (`CheckInSchema`, strict): `pets` with 1-4 entries of
`{ visitId, weightG?, kennelResourceId?, verifyVaccineIds? (max 10), priceAdjust? { cents (-100000..100000), reason (1-200) } }`.
A pet may be checked in in a later request (one pet now, another later).

Checks before any write:

| Case | Answer |
|---|---|
| The same `visitId` twice in the body | 400 `VALIDATION_FAILED` |
| Unknown appointment, another organization's, or a hold | 404 `NOT_FOUND` |
| `kennelResourceId` not an active `KENNEL` resource of the appointment's location | 404 `NOT_FOUND` |
| Appointment not `BOOKED`/`IN_SHOP`, or its local day (location time zone) is not today | 409 `CONFLICT` |
| A listed visit belongs to another appointment, or is not `BOOKED` (already received, cancelled) | 409 `CONFLICT`, nothing written for any pet |

Per pet, in one transaction (any error rolls back every pet):

1. **Vaccines.** Each `verifyVaccineIds` entry must be a vaccine of that pet
   (else 404); it is marked verified by the caller and audited
   `pet_vaccine.verify` (same as `POST /staff/pets/:id/vaccines/:vid/verify`).
   Then `checkVaccines(settings.requiredVaccines[species] ?? [], records, appointment local day)`:
   a required type counts only with a verified record that does not expire
   before that day. `BLOCK_CHECKIN` and not ok → 409 `VACCINES_REQUIRED` with
   `detail` like `missing: RABIES; unverified: DHPP`. `WARN` → the result is
   returned in `vaccines`.
2. **Weight.** `weightG` updates `pet.weight_g`, `weight_measured_at` and
   `size_class` (location `sizeThresholdsLb`), and the visit's
   `weight_g_at_checkin` / `size_class_at_checkin`. When the class changed:
   `requote` = sum over the visit's services of the matrix price and duration
   for the new class and `coat_type_at_booking` (a missing row → 400
   `NO_PRICE_FOR_PET`), and `price_cents_final = requote.priceCents`.
   Segments are **not** re-planned: after check-in a size change keeps the
   booked durations. The per-segment move ([Segment move](#segment-move))
   only re-times that stored plan (it validates with the booking size), so
   re-planning durations after a size change stays with Plan 08. The staff
   move of a still `BOOKED` appointment rebuilds the pet with
   `size_class_at_checkin ?? size_class_at_booking`.
3. **Price adjust.** `price_cents_final = (price_cents_final ?? price_cents_quoted) + cents`
   (below 0 → 400 `VALIDATION_FAILED` on `pets.<i>.priceAdjust.cents`),
   `price_adjust_reason` stored, audit `visit.price_adjust`
   (`before`: quoted and final price; `after`: final price, cents, reason).
4. **Kennel.** A pet with a kennel segment gets it moved to the chosen kennel
   (same times). A pet without one (wait mode) gets a `KENNEL` segment from now
   to its last work segment end + `pickupGraceMin` (at least one minute after
   now), `block_ends_at = ends_at`, `duration_min` = its length, `price_cents` 0.
   A taken kennel → 409 `SLOT_TAKEN` (exclusion constraint). Sets
   `pet_visit.kennel_resource_id` and clears `kennel_conflict_at`. One kennel
   per pet; sharing a kennel between pets is deferred.
5. **Steps.** `buildInitialSteps` over the visit's work stages: `RECEIVED`
   (`DONE`, now, by the caller), one `PENDING` step per work stage in stage
   order, `READY`; `sort` 0..n. Visit → `RECEIVED`.
6. Outbox `visit.received` `{ visitId }`; audit `visit.check_in` on the
   `pet_visit` (`before`: status, the previous `priceCentsFinal`, and the
   pet's previous weight and class as `petWeightG` / `petSizeClass`; `after`:
   appointment and pet ids, status, `weightG`, `sizeClass`, `sizeClassChanged`,
   `priceCentsQuoted`, `priceCentsFinal`, `requote` (or null),
   `kennelResourceId`, verified vaccine ids, vaccine result; never owner names
   or phones).

Then the appointment becomes `IN_SHOP` (`checked_in_at` set on the first
check-in only), each visit's `eta_at` is computed (`storeEta`) and
`eta_notified_eta` is set to it (the baseline for later ETA notices). After
commit one realtime `visit` event per pet (`step: RECEIVED`, `stepStatus: DONE`,
`status: RECEIVED`) goes to the appointment and board channels (see
[Tracking](tracking.md)). A failed publish is logged, never an error.

Result: `appointmentStatus` and, per pet in body order, `visit`
(`StaffVisitView`), `sizeClassChanged`, `requote` (or null) and `vaccines`.

## Check-out and payments

`POST /staff/appointments/:id/check-out` (OWNER, RECEPTION; EMPLOYEE 403) →
`200 CheckOutResult`. Code: `check-out.service.ts`.

Body (`CheckOutSchema`, strict): `pets` (0-4 entries of
`{ visitId, pickedUpByName (trimmed, 1-80) }`) and `payments` (0-5 entries of
`{ amountCents (1..10000000), method, clientRef (uuid, lower-cased by the contract, so the key is case-insensitive) }`, `method` one of
`CASH`, `CARD_EXTERNAL`, `ZELLE`, `VENMO`, `OTHER`). At least one pet or one payment
(else 400). Payments are **recorded only**: no card data is accepted or stored
and nothing is processed.

| Case | Answer |
|---|---|
| Empty body, both lists empty, unknown keys, a missing `clientRef`, or the same `visitId` or `clientRef` twice | 400 `VALIDATION_FAILED` |
| Unknown appointment, another organization's, or a hold | 404 `NOT_FOUND` |
| A whole-request replay: every listed pet is already `PICKED_UP` on this appointment and every listed payment is already recorded on it with the same `clientRef`, amount and method (at least one pet or payment listed) | 200 with the current summary (also after `COMPLETED`); nothing written, no audit, no event |
| Otherwise: appointment not `IN_SHOP` (`BOOKED`, `COMPLETED`, ...), also for payments only | 409 `CONFLICT` |
| A listed visit belongs to another appointment, or is not `READY` | 409 `CONFLICT`, nothing written (no pet, no payment) |
| A payment `clientRef` already used on another appointment of the organization, or on this one with another amount or method | 409 `CONFLICT`, nothing written |

One transaction (lock the appointment, then its visits in id order; the
whole-request replay check runs first, then the 409 checks above):

1. **Per pet.** Visit → `PICKED_UP`, `picked_up_at` = now,
   `picked_up_by_name`, `kennel_conflict_at` cleared. Its `KENNEL` segment (if
   any) gets `ends_at = block_ends_at = max(now, starts_at + 1 ms)` so the
   kennel is free for new bookings right away (`segment_time_order` holds), and
   `duration_min` = its new length in minutes (rounded).
   The end is never moved later than it already was: an overstayed kennel whose
   next booking starts right after it keeps its end, so the pickup cannot
   collide with that booking. Audit `visit.check_out` on the `pet_visit`
   (`before`: `READY`; `after`: appointment id, status, `pickedUpAt`,
   `pickedUpByNameLength` and the released kennel segments; never the name).
2. **Per payment.** Replay rule: `clientRef` is the payment's idempotency
   key (unique per organization, `payment_record.client_ref`). A payment whose
   `clientRef` this appointment already has, with the same amount and method,
   is a replay: it is not recorded again, gets no new audit, and is counted
   once in `totalPaidCents`; the request still answers 200 and any listed pets
   are processed normally. A retry of a request that committed (same pets, now
   `PICKED_UP`, and the same payments) is a whole-request replay and answers
   200 with the current summary, even when that request completed the
   appointment. A retry that mixes pets already picked up with something new
   (a new payment, a pet still `READY`) is not a replay and keeps the 409
   rules. Retries of the same appointment wait on the appointment lock, so a
   double click replays; the same `clientRef` committed in parallel for another
   appointment makes the loser answer 409 `CONFLICT` (unique violation, never
   500). There is no void yet (Plan 08). Each new payment: a `payment_record` row (amount, method, recorded by the
   caller, `recorded_at` = now, `client_ref`); audit `payment.record` on the
   `payment_record` (`after`: appointment id, amount, method, time, `clientRef`).
3. **Appointment.** `appointmentStatusAfterVisits`: when every visit that is
   not `CANCELLED`/`NO_SHOW` is `PICKED_UP`, the appointment becomes
   `COMPLETED` with `completed_at` = now; otherwise it stays `IN_SHOP`.

After commit one realtime `visit` event per picked-up pet (`status: PICKED_UP`,
`step: null`). A failed publish is logged, never an error.

Result (`CheckOutResult`, for the whole appointment): `appointmentStatus`,
`visits` (every visit as `StaffVisitView`, by position), `payments` (every
payment of the appointment, oldest first), `totalDueCents` (sum of
`price_cents_final ?? price_cents_quoted` over visits not `CANCELLED`/`NO_SHOW`)
and `totalPaidCents` (sum of the appointment's payments).

`GET /staff/appointments/:id/payments` (OWNER, RECEPTION; EMPLOYEE 403) →
`200 PaymentView[]` (`id`, `amountCents`, `method`, `recordedBy` staff id,
`recordedAt`, `clientRef` or null), oldest first. Unknown, another organization's, or a hold → 404.

## Steps

`POST /staff/visits/:id/steps` (all staff roles; EMPLOYEE only on a visit with
a segment of theirs that is not `CANCELLED`/`NO_SHOW`, else 404) →
`200 StaffVisitView`.

Body (`StepWriteSchema`, strict): `action` (`START`, `SKIP`, `READY`),
`stage` (`BATH`, `DRY`, `GROOM`, `FINISH`; required for START/SKIP, forbidden
for READY), `reason` (1-200, required for SKIP), `performedBy?`, `clientRef`
(uuid, the offline-queue idempotency key), `occurredAt?` (device time of the tap).

In one transaction, after the visit row is locked:

1. **Replay.** A `visit_write` row with this `clientRef` in the organization
   for this visit → `200` with the current view; nothing is written and no
   event is sent (also when the visit is `READY` by now). A row of another
   visit → `409 STEP_CONFLICT`, nothing written. A replayed write whose `clientRef`
   was never accepted gets the normal checks, so a queue replayed after
   reception already marked the step answers `409 STEP_CONFLICT`.
2. Visit `RECEIVED` or `IN_PROGRESS`, else `409 STEP_CONFLICT`. Steps are
   read ordered by `sort`.
3. **Performer.** Default: the caller. An EMPLOYEE may only name themselves
   (else 403 `FORBIDDEN`). OWNER/RECEPTION may name an active staff user with
   a segment on the visit (else 400 `VALIDATION_FAILED` on `performedBy`).
   `recorded_by` is always the caller.
4. **Time.** `at = effectiveOccurredAt(occurredAt, now)` (older than 12 h or
   more than 2 min ahead → now), then never before the appointment's
   `checked_in_at`; `applyStepAction` also keeps it after the latest recorded
   step time.
5. **Action** (`applyStepAction`): START closes the open work step (`DONE`,
   `finishedAt = at`) and opens the stage; SKIP marks the stage `SKIPPED`
   (from `PENDING` or `IN_PROGRESS`); READY closes the open step and needs
   every work step `DONE`/`SKIPPED`. With `requireAfterPhoto` READY also needs
   a `READY` media of kind `AFTER` whose `visit_id` is this visit (a photo of
   another visit of the same pet does not count). Errors: `409 STEP_CONFLICT`
   (step not in the needed state, visit already ready), `409 STEP_ORDER`
   (an earlier work step still `PENDING`), `409 AFTER_PHOTO_REQUIRED`.
6. **Writes.** Changed steps are updated; the touched step stores
   `client_ref` (and `skip_reason` for SKIP). The visit status follows the
   steps (`canTransitionVisit` guard). One `visit_write` row. Audits:
   `visit_step.on_behalf` when the performer is not the caller, and
   `visit_step.skip` for SKIP (`after`: visit id, stage, action, status,
   times, performer and recorder ids, `clientRef`, plus `reason` for skips).
7. **READY** → `publishReport`. **Otherwise** → `storeEta` and
   `maybeQueueEtaNotice`.

After commit one realtime `visit` event (`step`/`stepStatus` of the touched
step) on the appointment and board channels. A failed publish is logged, never
an error. Two concurrent writes on one visit serialize on the row lock: the
second sees the first's result (`409 STEP_CONFLICT` for a second START of the
same stage or a second READY). The same `clientRef` committed in parallel for
another visit → `409 STEP_CONFLICT` (never 500).

### Report publish and ETA notice (`report-publish.ts`)

| Helper | What it does |
|---|---|
| `publishReport(tx, orgId, visitId, at)` | Upserts `visit_report` with `published_at = at`, sets `pet_visit.ready_at` and `report_published_at` to `at`, writes outbox `visit.ready` `{ visitId }` |
| `maybeQueueEtaNotice(tx, orgId, visitId, eta, prev, now, thresholdMin)` | Not for `READY`/`PICKED_UP` visits. Baseline = `eta_notified_eta ?? prev` (none → nothing). When `shouldNotifyEtaChange` (move ≥ `etaNotifyThresholdMin` and the last notice at least 60 min ago, or none yet) writes outbox `visit.eta_changed` `{ visitId }` and sets `eta_notified_eta = eta`, `eta_notified_at = now`. Returns whether it queued. The ETA worker (Task 12) reuses it |

## Step corrections

`PATCH /staff/visits/:id/steps/:stage` (OWNER, RECEPTION; EMPLOYEE 403) →
`200 StaffVisitView`. Corrects a recorded step's times or performer.

Body (`StepCorrectionSchema`, strict, at least one key): `startedAt?`
(instant or null), `finishedAt?` (instant or null), `performedBy?`.

| Case | Answer |
|---|---|
| `:stage` not a step stage, or `RECEIVED` | 400 `VALIDATION_FAILED` |
| Another organization's visit, or a stage the visit does not have | 404 `NOT_FOUND` |
| The report lock applies (`report_published_at` + 24 h has passed, [Report-edit lock](#report-edit-lock-report-lockts)) | 409 `REPORT_LOCKED`, nothing written |
| The step is still `PENDING` | 409 `STEP_CONFLICT` |
| A new time before the appointment's `checked_in_at` or after now + 2 min | 400 `VALIDATION_FAILED`, `detail: OUT_OF_RANGE` |
| The resulting timeline fails `validateSteps` (e.g. `finishedAt` before `startedAt`, overlap with the next step) | 400 `VALIDATION_FAILED`, `detail: INVALID_TIMELINE` |
| `performedBy` not an active staff user with a segment on the visit | 400 `VALIDATION_FAILED` |

On success (visit row locked): the step is updated (a corrected `READY`
`finishedAt` also moves `pet_visit.ready_at`; `report_published_at` keeps the
real publish time), audit `visit_step.correct` (`before`/`after`: times and
performer ids; `after` also visit id, stage, status), `storeEta`, and after
commit a realtime `visit` event for the corrected step.

## Observations

`POST /staff/visits/:id/observations` (all staff roles; EMPLOYEE scope as for
steps, else 404) → `201 ObservationView`, or `200` with the existing row for a
replayed `clientRef`.

Body (`ObservationCreateSchema`, strict): `kind` (`MATTING`, `FLEAS`, `TICKS`,
`SKIN_IRRITATION`, `EAR_ISSUE`, `NAIL_ISSUE`, `LUMP`, `OTHER`), `severity`
(`LOW`, `MEDIUM`, `HIGH`), `note?` (trimmed, max 500; blank → null),
`mediaId?`, `clientRef` (uuid).

In one transaction, after the visit row is locked:

1. **Replay.** An observation with this `clientRef` in the organization (its
   own unique `(organization_id, client_ref)`, not `visit_write`) → `200` with
   that row, whatever the visit status now (a queue that syncs after pickup
   still lands). The `clientRef` belongs to another visit → `409 CONFLICT`.
2. Visit `RECEIVED`, `IN_PROGRESS` or `READY`, else `409 CONFLICT`.
3. `mediaId` → `MediaService.assertAttachable({ petId, visitId, kinds: [STEP, BEFORE, AFTER] })`:
   a `READY` photo of this pet **and** this visit, else `400 MEDIA_INVALID`
   (Review Focus 4: another pet's photo, another visit's photo, a `PENDING`
   photo or a `PET_PHOTO`).
4. Insert with `recorded_by_staff_id` = the caller.

No audit, outbox row or realtime event (owners see observations with the
published report). The same `clientRef` committed in parallel → `200` replay
(same visit) or `409 CONFLICT` (another visit), never 500.

`ObservationView`: id, kind, severity, note, mediaId, `recordedBy`
(`{ id, displayName }`, employee display name else `"Staff"`), `createdAt`.

## Report edits

`PATCH /staff/visits/:id/report` (all staff roles; EMPLOYEE scope) →
`200 ReportView`.

Body (`ReportPatchSchema`, strict, at least one key): `summaryNote?`,
`recommendations?` (trimmed, max 2000; null or blank clears), `nextVisitWeeks?`
(1-52 or null).

After the visit row is locked:

| Report state | Rule |
|---|---|
| No row, or a row not yet published | Visit `RECEIVED`/`IN_PROGRESS`/`READY` (else `409 CONFLICT`); the row is created (`published_at` null) or updated; no audit |
| Published, now < `report_published_at` + 24 h | Updated; audit `visit_report.edit` (entity `visit_report`, id = visit id; `before`/`after`: `summaryNoteLength`, `recommendationsLength`, `nextVisitWeeks`, `after` also `visitId` and `publishedAt`; never the text) |
| Published, 24 h or more ago | `409 REPORT_LOCKED`, nothing written |

Text written before Ready is kept: `publishReport` upserts the row and only
sets `published_at`. No outbox row or realtime event.

`ReportView`: `summaryNote`, `recommendations`, `nextVisitWeeks`,
`publishedAt`, `editableUntil` (publish time + 24 h; null while unpublished).

### Report-edit lock (`report-lock.ts`)

One rule for report edits, step corrections and `DELETE /staff/media/:id`: editable while
unpublished, and strictly before `pet_visit.report_published_at` + 24 h
(`REPORT_EDIT_WINDOW_MS`), with the app clock (`new Date()`).
`publishReport` writes the same instant to `pet_visit.report_published_at` and
`visit_report.published_at`; step corrections move neither.

| Helper | What it does |
|---|---|
| `reportEditableUntil(publishedAt)` | Publish time + 24 h, or null |
| `isReportEditable(publishedAt, now)` | True while unpublished or before publish time + 24 h |

## Staff visit detail

`GET /staff/visits/:id` (all staff roles; EMPLOYEE scope) →
`200 StaffVisitDetail`: the staff visit view plus

- `pet`: the full `PetView`, medical notes decrypted. An EMPLOYEE reaches any
  visit with a segment of theirs (no day limit), but gets the full view only
  when they may see the pet today (`PetAccessService.employeeCanSee`: a segment
  of theirs on the pet starts today, pet not deleted); otherwise
  `medicalNotes`, `vetPhone` and `behaviorNotes` are null (the notes are never
  decrypted);
- `observations`: oldest first;
- `media`: the visit's `READY` photos (`BEFORE`, `AFTER`, `STEP`), oldest first;
- `report`: `ReportView` or null when no row exists yet;
- `services`: `{ serviceId, name }` per booked service.

A visit without a saved pet (a hold) → 404.

## My visits

`GET /staff/my-visits?date=` (all staff roles; any role gets its own
segments) → `200 MyVisit[]`.

Query (`MyVisitsQuerySchema`, strict): `date?` (ISO date; default today in the
location time zone). Lists the caller's segments that start within that local
day, on visits that are not `CANCELLED`/`NO_SHOW`, have a saved pet and are not
holds, one item per visit, ordered by the caller's first segment start.

Each item: `visit` (`StaffVisitView`), `pet` (`id`, `name`, `species`, `breed`,
`sizeClass` = the visit's size at check-in, else at booking, `allergies`,
`temperament`, `hasMedicalNotes`; never the notes text), `kennelName` (the
visit's kennel resource name or null), `mySegments` (`id`, `stage`, `startsAt`,
`endsAt`) and the next tap:

| Visit | `nextAction` / `nextStage` |
|---|---|
| `RECEIVED`/`IN_PROGRESS` with a `PENDING` work step | `START` / the first `PENDING` work stage (by `sort`) |
| `RECEIVED`/`IN_PROGRESS` with no `PENDING` work step | `READY` / `READY` (READY closes an open work step) |
| Any other status (`BOOKED`, `READY`, `PICKED_UP`) or no steps | null / null |

## Day board

`GET /staff/board?date=&locationId=` (all staff roles) → `200 BoardView`
(`apps/api/src/visits/board.service.ts`).

Query (`BoardQuerySchema`, strict): `date` (local `YYYY-MM-DD`, required),
`locationId` (optional; anything other than the default location → 404
`NOT_FOUND`, also another organization's location).

- **Segments:** those starting on the local `date` (location time zone) of
  `BOOKED`/`IN_SHOP`/`COMPLETED` appointments at the location, for visits with
  a saved pet that are not `CANCELLED`/`NO_SHOW`. `HELD`, `CANCELLED` and
  `NO_SHOW` appointments are never shown.
- **Columns:** active staff with an employee profile and working hours at the
  location on that weekday, plus every staff member who has a segment that day
  (so no segment is hidden), ordered by display name (employee display name,
  else `"Staff"`), then id. A column holds that person's work segments in start order.
- **Kennels:** active `KENNEL` resources of the location, plus any kennel with
  a segment that day, ordered by name; each holds its `KENNEL` segments.
- **EMPLOYEE:** only their own column (always present, only their segments)
  and `kennels: []`.

`BoardSegment`: segment, appointment, visit and pet ids, pet name, species,
`sizeClass` (check-in size, else booking size), `stage`, `startsAt`, `endsAt`,
`appointmentStatus`, `visitStatus`, `currentStep` (the visit's `IN_PROGRESS`
step, else its last `DONE` step by sort, else null), `etaAt`, `kennelConflict`
(`kennel_conflict_at` is set) and the pet's `allergies`.

## Board stream

`GET /staff/board/stream?date=` (all staff roles; normal `Authorization`
header, so web clients use fetch streaming, not `EventSource`) → SSE
(`text/event-stream`) of `boardChannel(org, defaultLocation, date)`.

Query (`BoardStreamQuerySchema`, strict): `date` (required). Each message is
`event: <type>` (`visit` or `segment`) with `data` = the wire `VisitEvent`
only: routing fields (`orgId`, `locationId`, `date`, `staffIds`) are never
sent (`toSse` re-parses with `VisitEventSchema`). A `ping` event every 25 s.
EMPLOYEE receives only events whose visit has a segment of theirs
(`staffIds` includes them); a segment moved away from someone still reaches
their stream once (the move adds the previous employee to `staffIds`).
Clients refetch `GET /staff/board` on an event. The stream ends after 30 min
(`SSE_MAX_STREAM_MS`); the client reconnects and its token and role are checked
again.

## Segment move

`PATCH /staff/segments/:id` (OWNER, RECEPTION; EMPLOYEE 403) →
`200 StaffAppointmentView` (`apps/api/src/visits/segment-move.service.ts`).

Body (`SegmentMoveSchema`, strict): `startsAt` (new start; the duration is
kept), `staffUserId?` (absent = keep), `resourceId?` (absent = keep, `null`
clears), `override` (default false; as in staff booking: ignores working
hours, location hours and the drop-off window; pass it again for an
appointment that was booked with it).

| Case | Answer |
|---|---|
| `startsAt` more than 400 days from now | 400 `VALIDATION_FAILED` |
| Unknown segment, another organization's, a hold's | 404 `NOT_FOUND` |
| `resourceId` not an active resource of the location | 404 `NOT_FOUND` |
| Appointment not `BOOKED`/`IN_SHOP` | 409 `CONFLICT` |
| A `KENNEL` segment, a segment of a cancelled visit, or a work segment whose step is not `PENDING` (absent = not checked in = allowed) | 409 `CONFLICT` |
| New start earlier than now rounded down to the slot grid | 409 `SLOT_TAKEN` |
| `validatePlan` rejects the re-timed plan | `verdictError`: employee/resource busy → 409 `SLOT_TAKEN`; not qualified, malformed (gap rules, wait-mode 15-min gap, idle time, outside the day) → 400 `VALIDATION_FAILED` with the reason in `detail` |
| A race lost at write time (`23P01`) | 409 `SLOT_TAKEN`; nothing changes |

How the plan is re-timed (one transaction: appointment row, then its visits in
id order, `FOR UPDATE`):

1. The request is rebuilt with `fromAppointment(id, { size: "booking" })`
   (the size the stored segments were planned with) and preferred groomer
   `"ANY"` (staff pick the employee explicitly).
2. `slotFromSegments` rebuilds the engine slot from the live visits' stored
   segments (`slot-codec.ts`).
3. `retimeSlot` (`segment-retime.ts`) moves the segment, sets the new
   employee/resource, recomputes `blockEnd` for every work segment of that pet
   (`blockEndFor`: the buffer depends on the next segment), stretches or
   shrinks a drop-off `KENNEL` segment to the new last work end +
   `pickupGraceMin`, and recomputes `readyAt` (and, in wait mode, the start).
4. `validatePlan` in STAFF mode with `override`, against the context loaded
   without the appointment's own rows, with `now = min(now, slot.start)` so an
   appointment that already started is not `TOO_SOON` (the moved segment was
   checked against now above).
5. Every row whose values changed is written (normally the moved one, maybe
   its previous neighbour's `block_ends_at` and the kennel). A wait-mode
   `KENNEL` segment added at check-in also ends at the new last work end +
   `pickupGraceMin`. Changed rows stop occupying first, then are rewritten
   with their own `occupies` back, so only collisions with other bookings fail.
6. `estimated_ready_at` = the new `readyAt`, `manage_version + 1`; when the
   visit is checked in (`RECEIVED`/`IN_PROGRESS`), `storeEta` and the
   debounced `visit.eta_changed` notice (`maybeQueueEtaNotice`).
7. Audit `segment.move` on the segment: `before` = start, staff, resource,
   `estimatedReadyAt`; `after` = appointment and visit ids, stage, new start,
   staff, resource, `estimatedReadyAt`, `override`, and `segments` (each
   changed row: id, stage, before/after `startsAt`, `endsAt`, `blockEndsAt`,
   `staffUserId`, `resourceId`). Never names or phones.
8. Outbox `appointment.changed` `{ appointmentId }`, only when the appointment
   start (`appointmentStartsAt`) or `estimatedReadyAt` changed (ruling R22: a
   staff-only move, e.g. another groomer at the same time, sends the owner
   nothing). After commit a realtime
   `segment` event for the visit.

## Workers

Two background workers (`eta.worker.ts`, `kennel-overstay.worker.ts`), each on
its own interval (see `docs/development/README.md`, Background workers; `0` =
off). `tick()` skips while a run is in progress, logs errors and never throws.
`runOnce(now?)` opens one outer transaction (timeout 120 s) that only takes
`pg_try_advisory_xact_lock(hashtext('<name>'))` and holds it for the whole run;
when another app instance holds it the run returns zeros. Inside, each visit
gets its own transaction (lock the `pet_visit` row `FOR UPDATE` → writes →
outbox → commit → realtime publish), so one failing visit is logged and the run
goes on.
The lock transaction times out after 120 s, and Prisma then rolls it back and
releases the lock. So a run stops starting new visits 15 s before that
(`WORKER_DEADLINE_MARGIN_MS`), logs a warning and returns its partial counts.
The next tick picks up the rest, and the lock really is held for the whole run.

**ETA worker** (`ETA_WORKER_INTERVAL_MS`, lock `eta-worker`): every
organization's RECEIVED/IN_PROGRESS visits whose appointment's local day
(location time zone, appointment start) is today at `now`. A visit left open on
an earlier day is abandoned: it is never recomputed, gets no notice and no
event. Per visit: recheck the status,
`storeEta`, then `maybeQueueEtaNotice` with `etaNotifyThresholdMin` from the
settings of the organization's oldest location (invalid settings → logged,
organization skipped). After commit a realtime `visit` event when
`ownerPageEtaChanged(prev, eta)` (a move of 5 min or more). Returns
`{ visits, published, notices }`.

**Kennel overstay worker** (`KENNEL_OVERSTAY_INTERVAL_MS`, lock
`kennel-overstay`): READY visits with an occupying KENNEL segment ending before
now + `KENNEL_OVERSTAY_EXTEND_MIN` (15) min. Per visit: recheck READY, set
`ends_at` = `block_ends_at` = now + 15 min and `duration_min` = the new
length in minutes (rounded), clear `kennel_conflict_at`; after commit a realtime `visit` event.
When the kennel is booked by someone else in that window the exclusion
constraint answers `23P01`: nothing is extended, and a second transaction locks
this visit, then the visits owning the colliding segments in id order, and sets
`kennel_conflict_at` = now on all of them; after commit a `kennel_conflict`
event per flagged visit. The day board shows `kennelConflict: true` while the
flag is set. This visit's flag clears at its next successful extension or at
check-out; the other visit's at its own next extension, check-in with a kennel,
or check-out. While the conflict lasts, every run flags and publishes again.
PICKED_UP visits are never extended. Returns `{ extended, conflicts }`.

Plan drift: check-out and the overstay extension keep `duration_min` equal to
the kennel's new length. Other ways a stored plan can drift from its
`duration_min` values (for example rows changed before this rule) make the
next segment move of that appointment fail with 400 `VALIDATION_FAILED`
(`MALFORMED_PLAN`); re-planning such appointments is Plan 08.

## Staff visit view

`StaffVisitView`: id, appointment and pet ids, pet name, status, `sizeClass`
(check-in size, else booking size), `etaAt`, `readyAt`, `pickedUpAt`,
`kennelResourceId`, `kennelConflict`, quoted and final prices, and `steps`
ordered by `sort` (`performedBy` = `{ id, displayName }` with the employee
display name, else `"Staff"`; never an email).

## Shared helpers

| Helper | What it does |
|---|---|
| `VisitAccess.load(p, visitId, { tx?, lock? })` | Org-scoped visit row; EMPLOYEE only with a segment of theirs and the visit not `CANCELLED`/`NO_SHOW` (else 404). With `tx` + `lock`, `FOR UPDATE` on the row first |
| `VisitAccess.employeeWhere(staffId)` | The EMPLOYEE scope as a Prisma where-fragment (`employeeVisitWhere`, shared with media) |
| `staffVisitView(db, visitId)` | Builds the staff view (caller checked access) |
| `storeEta(tx, visitId, now)` | `estimateReady` over `plannedStages(segments)` and the steps; stores `eta_at`; returns `{ eta, prev }` |
| `reportEditableUntil` / `isReportEditable` | The report-edit lock (see [Report edits](#report-edits)) |
| `slotFromSegments(appt, segments, labels)` (`booking/slot-codec.ts`) | Engine slot from stored segments: pets in label order, work segments in stage order, the kennel last in drop-off mode (a wait-mode check-in kennel is left out); start = `dropOffAt` or the earliest work start |
| `retimeSlot(slot, change, opts)` | One work segment moved, then `blockEnd`, drop-off kennel, `readyAt` and wait-mode start made engine-consistent again |
| `visitEnvelope(db, visitId, type, step?)` | Realtime envelope after commit: location, local date of the first work segment, staff ids of the segments; `step` = the touched step or null |
