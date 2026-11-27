# Visits

Staff visit routes live in `apps/api/src/visits/`. All paths are under `/v1`.
Every write follows the visit write order: validate outside the transaction →
lock the appointment row, then its visits in id order (`FOR UPDATE`) → writes →
outbox → commit → realtime publish (never inside the transaction).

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
