# Data model

Authority: [data-model.md](../superpowers/specs/2026-11-18-mvp-design/data-model.md)
(statuses: [tracking.md](../superpowers/specs/2026-11-18-mvp-design/tracking.md)).
Code: `apps/api/prisma/schema.prisma`, migrations in
`apps/api/prisma/migrations/` (the squashed `*_init`, then one folder per
change). Prisma models are PascalCase, mapped to the snake_case tables below.

Conventions: UUID v7 ids, `timestamptz(3)` in UTC, money in integer cents
(USD), weights in integer grams, translatable text as jsonb `{ "en", "es" }`,
`*_enc` columns hold AES-256-GCM ciphertext, `deleted_at` for soft deletes.
Every tenant table has `organization_id` with an `ON DELETE RESTRICT` FK.

| Area | Tables |
|---|---|
| Tenancy | `organization`, `location` (`settings` jsonb), `location_hours`, `location_closure` |
| Staff and auth | `staff_user`, `staff_recovery_code`, `staff_auth_token`, `staff_location`, `employee_profile` (`skills`), `employee_service`, `working_hours`, `time_off`, `refresh_token` |
| Customers and pets | `customer`, `customer_identity`, `notification_consent`, `pet`, `pet_vaccine`, `media` |
| Catalog and resources | `service_category`, `service`, `service_price`, `resource_type` (`kind` STATION/KENNEL), `resource` |
| Appointments and visits | `appointment`, `pet_visit`, `pet_visit_service`, `appointment_segment`, `visit_step`, `visit_write`, `visit_observation`, `visit_report`, `payment_record` |
| Notifications and audit | `notification_log`, `audit_log`, `outbox_event` |

- `customer_identity`: a Google account linked to a customer (owner sign-in);
  unique `(organization_id, provider, subject)` and `(organization_id,
  customer_id, provider)`, FKs `ON DELETE RESTRICT`.
- `outbox_event`: events written in the same transaction as the change and
  read by workers (`processed_at` null until handled); index `(processed_at, created_at)`.
- `pet_visit` booking columns (migration `*_booking_writes`): `position`
  (smallint, 0-based order of the pets in the appointment, unique
  `(appointment_id, position)`), `coat_type_at_booking` (coat snapshot; existing
  rows were backfilled from `pet.coat_type`, else `SMOOTH`, and `position` by
  visit id order) and `pending_pet` (jsonb details of a pet not saved yet, while
  the appointment is `HELD`; the pet is created on confirm). Raw SQL CHECK
  `pet_visit_pet_or_pending`: `pet_id` or `pending_pet` is set (test in
  `schema-integrity.int.test.ts`). To roll back by hand: drop the CHECK, the
  unique index `pet_visit_appointment_id_position_key` and the three columns.
- `visit_write` (migration `*_visits_media`): idempotency log of the offline
  queue, one row per accepted visit write. Primary key `(organization_id,
  client_ref)`, so a replayed `clientRef` is detected and changes nothing
  (`visit_step.client_ref` keeps only the latest write); `pet_visit_id` FK
  `ON DELETE CASCADE`, indexed. Tests in `schema-integrity.int.test.ts`.
- `pet_visit` visit columns (same migration, all nullable): `eta_notified_eta`
  (the ETA value last notified to the owner, baseline for
  `shouldNotifyEtaChange`), `kennel_conflict_at` (an overstaying kennel
  collided with the next booking of that kennel; cleared when resolved) and
  `price_adjust_reason` (reason for a manual `price_cents_final` change). The
  migration is additive: to roll back by hand, drop the table `visit_write` and
  the three columns.
- `payment_record.client_ref` (migration `*_payment_client_ref`): nullable
  text, the idempotency key of a recorded payment (check-out `clientRef`);
  unique `(organization_id, client_ref)` (NULLs never collide), so a retried
  payment is recorded once. The migration is additive: to roll back by hand,
  drop the index `payment_record_organization_id_client_ref_key` and the column.
- `appointment` hold expiry (migration `*_held_has_expiry`): raw SQL CHECK
  `appointment_held_has_expiry`: a `HELD` row has `hold_expires_at` (test in
  `schema-integrity.int.test.ts`). The migration first sets `hold_expires_at = now()`
  on any `HELD` row without one (none expected), so the next sweep releases it. To
  roll back by hand: drop the CHECK.

Raw SQL in the init migration (not modelled by Prisma; tests in
`apps/api/test/integration/booking-constraints.int.test.ts` and
`grooming-constraints.int.test.ts`):

- `appointment_segment.segment_time_order`: `starts_at < ends_at <= block_ends_at`.
- `segment_staff_matches_stage`: `KENNEL` segments have no person and a kennel
  `resource_id`; every other stage has a person.
- `no_employee_overlap`: no two occupying segments of one person overlap
  (only rows with a `staff_user_id`; kennel segments have none).
- `no_resource_overlap`: no two occupying segments on one station or kennel overlap.
  A violation of either (SQLSTATE `23P01`) is a lost booking race: the API's
  problem filter answers `409 SLOT_TAKEN`, never 500, and logs the constraint name at `warn`
  (`apps/api/src/common/pg-error.ts`; the message fallback is read only for Prisma errors).
- `service_price_any_coat`: one `NULL`-coat price row per service and size.

Seed (`pnpm --filter @grooming/api db:seed`, idempotent): organization
`demo-salon`, location `Main` (America/New_York, Mon–Sat 08:00–18:00, settings
defaults), 3 tubs, 3 tables, 2 dryers, 10 kennels, plus the demo shop:
3 categories and 15 services (EN/ES) with an S/M/L/XL price matrix (main DOG
services also have DOUBLE and CURLY rows, +15 % and +15 min), 6 staff (owner,
receptionist, 2 bathers, 2 groomers, one with both skills) with working hours
and `employee_service` per skill, 4 owners with 5 dogs and 1 cat (one dog with
allergies and `NEEDS_MUZZLE`, one expired vaccine) and 3 completed past visits
with full DONE steps, an observation each, published reports and one payment record each (no media rows). Data lives in
`apps/api/prisma/seed-data/`; the entry point is `runSeed` in `prisma/seed.ts`.
Medical notes are not seeded (no encryption key).
