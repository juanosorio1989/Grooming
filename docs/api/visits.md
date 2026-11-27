# Visits

Staff visit routes live in `apps/api/src/visits/`. All paths are under `/v1`.
Every write follows the visit write order: validate outside the transaction →
lock the appointment row, then its visits in id order (`FOR UPDATE`; step writes
lock only the one visit row) → writes → outbox → commit → realtime publish
(never inside the transaction).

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
   Segments are **not** re-planned: after check-in a size change is not
   re-planned automatically; reception uses the per-segment move (Plan 05
   Task 10) or the Plan 08 board. The staff move of a still `BOOKED`
   appointment rebuilds the pet with `size_class_at_checkin ?? size_class_at_booking`.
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
   `pet_visit` (`after`: appointment and pet ids, status, `weightG`,
   `sizeClass`, `sizeClassChanged`, `kennelResourceId`, verified vaccine ids,
   vaccine result; never owner names or phones).

Then the appointment becomes `IN_SHOP` (`checked_in_at` set on the first
check-in only), each visit's `eta_at` is computed (`storeEta`) and
`eta_notified_eta` is set to it (the baseline for later ETA notices). After
commit one realtime `visit` event per pet (`step: RECEIVED`, `stepStatus: DONE`,
`status: RECEIVED`) goes to the appointment and board channels (see
[Tracking](tracking.md)). A failed publish is logged, never an error.

Result: `appointmentStatus` and, per pet in body order, `visit`
(`StaffVisitView`), `sizeClassChanged`, `requote` (or null) and `vaccines`.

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
   → `200` with the current view; nothing is written and no event is sent
   (also when the visit is `READY` by now). A replayed write whose `clientRef`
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
| The step is still `PENDING` | 409 `STEP_CONFLICT` |
| A new time before the appointment's `checked_in_at` or after now + 2 min | 400 `VALIDATION_FAILED`, `detail: OUT_OF_RANGE` |
| The resulting timeline fails `validateSteps` (e.g. `finishedAt` before `startedAt`, overlap with the next step) | 400 `VALIDATION_FAILED`, `detail: INVALID_TIMELINE` |
| `performedBy` not an active staff user with a segment on the visit | 400 `VALIDATION_FAILED` |

On success (visit row locked): the step is updated (a corrected `READY`
`finishedAt` also moves `pet_visit.ready_at`; `report_published_at` keeps the
real publish time), audit `visit_step.correct` (`before`/`after`: times and
performer ids; `after` also visit id, stage, status), `storeEta`, and after
commit a realtime `visit` event for the corrected step.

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
| `visitEnvelope(db, visitId, type, step?)` | Realtime envelope after commit: location, local date of the first work segment, staff ids of the segments; `step` = the touched step or null |
