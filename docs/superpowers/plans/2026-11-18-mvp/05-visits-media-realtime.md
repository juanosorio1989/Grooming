# Plan 05 — Visits, media, realtime API

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reception checks pets in (weight, kennel, vaccines, price adjust) and out
(pickup, payments recorded). Groomers mark steps and observations from their phone,
idempotently through an offline queue. Marking Ready publishes the report card. Photos go
straight to S3 (SeaweedFS locally, R2 in production) through presigned URLs. The day board,
the owner tracking page and the owner history read it all, and the board and tracking page
update live over SSE. Workers recompute the ETA, extend kennel holds for pets not picked up,
and delete purged media files.

**Architecture:** New API modules: `media` (S3 storage, presigned uploads and downloads, purge
worker), `realtime` (Redis pub/sub and the SSE helper), `visits` (check-in, steps,
observations, report, check-out, board, segment move, ETA and kennel workers) and `tracking`
(signed tracking links, `/track`, owner tracking and pet history). Step rules and the ETA come
from `@grooming/tracking`, and the API re-checks them under a `pet_visit` row lock. Every visit
write follows the 04b order: validate outside → transaction → row locks → writes →
outbox rows → commit → publish the realtime event. Notifications (`visit.received`,
`visit.ready`, `visit.eta_changed`) are outbox rows with their debounce already applied. Plan 06
sends them.

**Tech Stack:** NestJS 11, Prisma 6, Postgres 16, ioredis 5 (pub/sub), `@aws-sdk/client-s3` +
`@aws-sdk/s3-request-presigner` 3.x, `exifr` 7.x (GPS tag check), Zod + nestjs-zod, Vitest +
supertest, `@grooming/tracking`, `@grooming/availability` (`validatePlan`), `@grooming/pricing`,
`@grooming/datetime`.

**Spec:** `docs/superpowers/specs/2026-11-18-mvp-design/`. Read `tracking.md` (all of it),
`architecture.md` (Realtime, Photos and files), `flows.md` (Check-in, Day board, Check-out),
`data-model.md` (Appointments and visits, `media`), `api.md` (Public `/track`, Media, Staff,
RBAC additions), `security-quality.md` (media rules, audit additions, privacy, testing),
`availability.md` (Kennel overstay). Existing API docs: `docs/api/booking.md`, `docs/api/pets.md`.

**Branch:** `feat/mvp-05-visits-media-realtime`

## Routing

Main session: Opus 5.5. It orchestrates and does not implement tasks.

| Task | What | Implementer | Reviewer | Why |
|---|---|---|---|---|
| 1 | Schema (`visit_write`, ETA baseline, kennel conflict, price adjust reason), env (S3, tracking secret, worker intervals), error codes, CI SeaweedFS | **implementer-opus** | reviewer-opus | schema/migration, secrets |
| 2 | `@grooming/tracking` additions: planned stages from segments, vaccine status, untested step paths | implementer-sonnet | reviewer-opus | pure package, every case named |
| 3 | Media core: storage service, `POST /media/uploads`, `complete` (type, size, GPS check), `GET /media/:id/url`, rate limits | **implementer-opus** | reviewer-opus | access control on private photos |
| 4 | Media lifecycle: pet photo / vaccine card attach, staff delete of visit media, purge worker, export download links | **implementer-opus** | reviewer-opus | deletes production files |
| 5 | Realtime module: publisher, Redis subscriber hub, SSE helper with heartbeat | implementer-sonnet | reviewer-opus | infrastructure, no data writes, interfaces fixed here |
| 6 | Check-in | **implementer-opus** | reviewer-opus | production data, kennel races, price |
| 7 | Steps: START/SKIP/READY, idempotency, on-behalf, corrections, report publish, ETA store, outbox, realtime | **implementer-opus** | reviewer-opus | production data, concurrency, RBAC |
| 8 | Observations, report edit, staff visit detail, `my-visits` | **implementer-opus** | reviewer-opus | production data, EMPLOYEE scope |
| 9 | Check-out and payments | **implementer-opus** | reviewer-opus | money records, frees kennels |
| 10 | Board read, board stream, per-segment move | **implementer-opus** | reviewer-opus | moves bookings, RBAC |
| 11 | Tracking links, `/track` + stream + media, owner tracking, pet history | **implementer-opus** | reviewer-opus | signed links (secrets), public reads of private data |
| 12 | ETA worker, kennel overstay worker | **implementer-opus** | reviewer-opus | writes production data on a timer, multi-process |
| 13 | Seed past visits, docs sweep, handoff | implementer-sonnet | reviewer-opus | seed and docs only |

Final branch review: **two independent reviewer-opus reviews** (fresh context, no shared
conclusions), because this branch writes production data and deletes files.

## Decisions made while writing this plan (owner may override at review)

- **Idempotency log:** a new table `visit_write (organization_id, client_ref)` records every
  accepted step write. `visit_step.client_ref` only kept the latest write. A replayed
  `clientRef` answers `200` with the current visit and changes nothing. Observations and media
  dedupe on their own unique `(organization_id, client_ref)`.
- **Size class change at check-in** stores `size_class_at_checkin`, answers the new quote and
  sets `price_cents_final` to it (plus any adjustment). It **does not move segments**: when
  durations change, reception moves the appointment (staff move), which now rebuilds the pet
  request with `size_class_at_checkin ?? size_class_at_booking`. Automatic re-planning goes to
  Plan 08 with the board UI.
- **Kennels at check-in:** one kennel per pet. Choosing another kennel moves the pet's kennel
  segment (same times; taken → `409 SLOT_TAKEN`). A wait-mode pet with no kennel segment gets
  one from now to its last segment end + `pickupGraceMin`. **Sharing a kennel between pets of one
  appointment is deferred** (the exclusion constraint forbids it today).
- **Vaccines at check-in:** a required vaccine counts only when a record exists, is **verified**
  and does not expire before the appointment's local day. Verifications sent in the same
  check-in count. `WARN` returns warnings; `BLOCK_CHECKIN` answers `409 VACCINES_REQUIRED`
  listing the missing types.
- **Before photo at check-in:** `BEFORE` uploads are allowed while the visit is still `BOOKED`
  (appointment `BOOKED`/`IN_SHOP`), so reception can take it before marking Received.
- **Pickup only from `READY`** (state machine). An owner taking a pet early means reception marks
  Ready first (skipping steps with a reason).
- **Report edits:** `PATCH /staff/visits/:id/report` works before publish without audit, and for
  24 h after publish with audit. Later → `409 REPORT_LOCKED` (new error code).
- **Notifications:** Plan 05 writes outbox rows `visit.received`, `visit.ready` and
  `visit.eta_changed` (payload `{ visitId }`), the last one already debounced
  (`shouldNotifyEtaChange` against a new `pet_visit.eta_notified_eta` baseline). Plan 06 only sends.
- **Tracking links are built here** (Plan 06 puts them in messages): `v1.<appointmentId>.<expSec>.<sig>`,
  HMAC-SHA256 with `TRACKING_LINK_SECRET`, `exp` = end of the appointment's local day + 7 days.
  Rotating the secret invalidates every link. The manage link stays in Plan 06.
- **SSE auth:** staff and owner streams take the normal `Authorization` header (web uses fetch
  streaming in Plans 07/08; `EventSource` cannot send headers). The public stream uses the token
  in the path.
- **EMPLOYEE visit scope:** the visit has a segment with `staff_user_id = me` and is not
  `CANCELLED`/`NO_SHOW`. No day limit, so a queue that syncs late still lands.
- **Per-segment move** is allowed only for a segment whose step is still `PENDING`, in a `BOOKED`
  or `IN_SHOP` appointment. The whole appointment plan is re-checked with `validatePlan` (staff
  mode, optional override).
- **Workers** follow the `HoldSweeper` pattern (unref'd `setInterval`, `0` = off, `runOnce` for
  tests) and take `pg_try_advisory_xact_lock(hashtext('<worker>'))` so only one process works
  per tick.
- **Stale uploads:** the purge worker also deletes `PENDING` media older than 24 h (row and any
  object).

## Global Constraints

- Paths under `/v1`. Every query filters by `organizationId = await tenancy.getOrgId()`; another organization's row is `404 NOT_FOUND`.
- Request bodies are `.strict()` Zod objects; errors are `application/problem+json` with `code` from `ErrorCode`.
- Write order (visits): validate outside the transaction → `prisma.$transaction` → `SELECT … FROM pet_visit WHERE id IN (…) ORDER BY id FOR UPDATE` (appointment-level writes lock the appointment row first, then its visits in id order) → writes → outbox → commit → `realtime.publish` (never inside the transaction). `23P01` → `409 SLOT_TAKEN`, `40P01`/`40001`/`P2034` → `409 CONFLICT` (existing global mapping).
- `occurredAt` from clients goes through `effectiveOccurredAt` (12 h back, 2 min skew).
- Staff names shown to owners are `employee_profile.display_name`, else `"Staff"`; never emails.
- Media: object key `org/{orgId}/pets/{petId}/{mediaId}`; types `image/jpeg`, `image/png`, `image/webp`, `image/heic`; size ≤ 10 485 760 bytes; PUT URL 300 s; GET URL 600 s; never a public URL. Rate limits: 60 uploads per staff user per hour, 20 per customer per day.
- Audit actions (new): `visit.check_in`, `visit.price_adjust`, `visit_step.on_behalf`, `visit_step.skip`, `visit_step.correct`, `visit_report.edit`, `visit.check_out`, `payment.record`, `segment.move`, `media.delete`. `after` holds ids, statuses, times, amounts and reasons, never owner names or phones.
- Every task: `pnpm turbo run lint typecheck test build` and `pnpm --filter @grooming/api test:int` exit 0 (needs `docker compose up -d` incl. `s3`); `git grep -n -i -E 'beautyspa|bs_refresh|\bbs_' -- ':!*.md'` prints nothing. Docs in the same commit: `docs/api/media.md`, `docs/api/visits.md`, `docs/api/tracking.md` (new, linked from `docs/api/README.md`), `docs/data/README.md` (Task 1), `docs/development/` (S3 and workers). One commit per task, plus fix commits after review.
- Code, comments, docs and commits in English.

## Review Focus

1. **A groomer's phone replays its queue after reception already marked the same step** → the replayed write answers `409 STEP_CONFLICT` (or `200` if its `clientRef` was accepted), never a second change, never 500. Test in Task 7.
2. **Two people tap Ready / Start on the same pet at the same moment** → one wins, the other gets `409 STEP_CONFLICT`; exactly one `IN_PROGRESS` step and at most one `visit.ready` outbox row. Test in Task 7.
3. **An upload's `complete` is called for a file that is not an image, is over 10 MB, or still carries GPS EXIF** → `400 MEDIA_INVALID`, the object is deleted and the row is not `READY`. Test in Task 3.
4. **A photo of one pet attached to another pet's visit or observation** (wrong pet in a report card) → `400 MEDIA_INVALID`. Test in Tasks 7 and 8.
5. **A tracking link for appointment A used to read media or stream events of appointment B, or used after expiry** → `404` / `401 LINK_INVALID`. Test in Task 11.

---

### Task 1: Schema, env, error codes, CI storage

**Files:**
- Modify: `apps/api/prisma/schema.prisma`, migration `<timestamp>_visits_media` (generated)
- Modify: `apps/api/src/config/env.ts`, `apps/api/test/support/test-env.ts`, `.env.example`, `apps/api/scripts/secrets.ts`
- Modify: `packages/contracts/src/errors.ts`
- Modify: `.github/workflows/ci.yml`
  (`apps/api/test/integration/helpers.ts` needs no change: `truncateAll` truncates every public table dynamically, so `visit_write` is covered)
- Test: `apps/api/test/env.test.ts`, `apps/api/test/secrets.test.ts`, `apps/api/test/integration/schema-integrity.int.test.ts`
- Docs: `docs/data/README.md`, `docs/development/` (S3 env, how CI starts SeaweedFS)

**Interfaces:**
- Produces (Prisma):
  - `model VisitWrite { organizationId; clientRef String; petVisitId (FK Cascade); createdAt; @@id([organizationId, clientRef]); @@index([petVisitId]); @@map("visit_write") }`
  - `PetVisit`: `etaNotifiedEta DateTime? @map("eta_notified_eta")` (ETA value last notified, the baseline for `shouldNotifyEtaChange`), `kennelConflictAt DateTime? @map("kennel_conflict_at")`, `priceAdjustReason String? @map("price_adjust_reason")`.
- Produces (env): `S3_ENDPOINT` (http(s) url, optional; unset = AWS default, set for SeaweedFS/R2), `S3_REGION` (default `"auto"`; `auto` without `S3_ENDPOINT` is rejected), `S3_BUCKET` (default `"pet-media"`), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (required strings), `S3_FORCE_PATH_STYLE` (bool, default `true`), `TRACKING_LINK_SECRET` (base64 of 32 bytes, `key32B64`), `ETA_WORKER_INTERVAL_MS` (default `300000`), `KENNEL_OVERSTAY_INTERVAL_MS` (default `300000`), `MEDIA_PURGE_INTERVAL_MS` (default `60000`); the three intervals use the same rule as `HOLD_SWEEPER_INTERVAL_MS` (int 0 … 2 147 483 647, 0 = off). `testEnv` sets the three intervals to `"0"`, a random `TRACKING_LINK_SECRET`, and the S3 values from `process.env` (`S3_*`, falling back to `http://localhost:9010`, bucket `pet-media`).
- Produces (secrets): `defaultGenerators()` gains `TRACKING_LINK_SECRET: () => randomBytes(32).toString("base64")`.
- Produces (`ErrorCode`): `STEP_CONFLICT`, `STEP_ORDER`, `AFTER_PHOTO_REQUIRED`, `VACCINES_REQUIRED`, `MEDIA_INVALID`, `REPORT_LOCKED`.
- CI `integration` job: before `test:int`, a step runs `docker compose up -d --wait s3` then `docker compose run --rm s3-init` (`--wait` treats the exiting one-shot container as a failure), with `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` set to fixed throwaway CI values in the job `env`, and `S3_ENDPOINT: http://localhost:9010`.

- [x] **Step 1: Write the failing tests**
  - `env.test.ts`: `TRACKING_LINK_SECRET` missing → throws naming it; 16-byte value → throws; `ETA_WORKER_INTERVAL_MS` unset → `300000`; `S3_FORCE_PATH_STYLE` unset → `true`; `S3_ACCESS_KEY_ID` missing → throws naming it.
  - `secrets.test.ts`: a fresh `.env` text gets `TRACKING_LINK_SECRET` (32 bytes base64); an existing value is kept.
  - `schema-integrity.int.test.ts`: two `visit_write` rows with the same `(organization_id, client_ref)` → `23505`; deleting the `pet_visit` cascades its `visit_write` rows.
- [x] **Step 2: Run them.** Run: `pnpm --filter @grooming/api test && pnpm --filter @grooming/api test:int -- schema-integrity`. Expected: the new cases FAIL.
- [x] **Step 3: Implement the schema** and run `pnpm --filter @grooming/api db:migrate --name visits_media`.
- [x] **Step 4: Implement env, secrets, error codes, `.env.example`** (`TRACKING_LINK_SECRET=` empty with comment "filled by secrets:gen; rotating it invalidates every tracking link", the three intervals with "0 = off", `S3_FORCE_PATH_STYLE=true`), CI step and helpers.
- [x] **Step 5: Run every check** (Global Constraints) plus `pnpm --filter @grooming/api db:drift`. Expected: exit 0, no drift.
- [x] **Step 6: Commit** `feat(api): visit write log, ETA baseline, kennel conflict, S3 and tracking env, visit error codes`.

---

### Task 2: `@grooming/tracking` additions

**Files:**
- Create: `packages/tracking/src/planned.ts`, `packages/tracking/src/planned.test.ts`, `packages/tracking/src/vaccines.ts`, `packages/tracking/src/vaccines.test.ts`
- Modify: `packages/tracking/src/index.ts`, `packages/tracking/src/eta.ts` (doc comment only), `packages/tracking/src/steps.test.ts`
- Docs: `packages/tracking/README.md` (create if missing; one section per export)

**Interfaces:**
- Produces:
  ```ts
  // planned.ts
  export interface SegmentLike { stage: WorkStage | "KENNEL"; startsAt: Ms; durationMin: number }
  /** One PlannedStage per work stage, in WORK_STAGE_ORDER; KENNEL ignored. Two segments of one stage → throws Error("DUPLICATE_STAGE"). */
  export function plannedStages(segments: SegmentLike[]): PlannedStage[]
  /** The work stages present, in order (input for buildInitialSteps). */
  export function workStagesOf(segments: SegmentLike[]): WorkStage[]
  // vaccines.ts
  export type VaccineType = "RABIES" | "DHPP" | "BORDETELLA" | "FVRCP" | "OTHER";
  export interface VaccineRecord { type: VaccineType; expiresOn: string /* YYYY-MM-DD */; verified: boolean }
  export interface VaccineCheck { ok: boolean; missing: VaccineType[]; expired: VaccineType[]; unverified: VaccineType[] }
  /** For each required type: no record → missing; every record expires before `onDate` → expired; only unverified valid records → unverified. ok = all three empty. A record expiring on `onDate` is valid. */
  export function checkVaccines(required: readonly VaccineType[], records: readonly VaccineRecord[], onDate: string): VaccineCheck
  ```
- `eta.ts`: doc comment on `PlannedStage` says "one entry per work stage (the stage rule merges a pet's services of one stage into one segment)".

- [x] **Step 1: Write the failing tests**
  - `planned.test.ts`: segments `[GROOM 10:00 60, BATH 09:00 30, KENNEL 08:50 300]` → `plannedStages` = `[BATH 09:00 30, GROOM 10:00 60]`, `workStagesOf` = `["BATH","GROOM"]`; two BATH segments → throws `DUPLICATE_STAGE`; only KENNEL → `[]`.
  - `vaccines.test.ts`: required `[RABIES]`, none → `missing: ["RABIES"]`; RABIES expiring `2026-12-01` checked on `2026-12-01` → ok; on `2026-12-02` → `expired`; valid but unverified → `unverified: ["RABIES"]`, ok false; one expired verified + one valid verified → ok; required `[]` → ok.
  - `steps.test.ts` (carry-overs): SKIP on a `DONE` step → `STEP_CONFLICT`; SKIP on a `SKIPPED` step → `STEP_CONFLICT`; START on a stage the visit has no step for (steps built with `["BATH"]`, START `GROOM`) → `STEP_CONFLICT`; READY with nothing open and every work step `DONE` → ok, no step changes besides READY; READY when READY is already `DONE` → `STEP_CONFLICT`.
- [x] **Step 2: Run** `pnpm --filter @grooming/tracking test`. Expected: new cases FAIL (the step cases may already pass; keep them, they pin behavior).
- [x] **Step 3: Implement** `planned.ts`, `vaccines.ts`, exports, doc comment, README.
- [x] **Step 4: Run** `pnpm turbo run lint typecheck test build --filter=@grooming/tracking`. Expected: exit 0.
- [x] **Step 5: Commit** `feat(tracking): planned stages from segments, vaccine check, step path tests`.

---

### Task 3: Media core

**Files:**
- Create: `apps/api/src/media/media.module.ts` (registered in `app.module.ts`), `storage.service.ts`, `media-check.ts`, `media-check.test.ts`, `media.service.ts`, `media.controller.ts`, `media-access.ts`
- Create: `packages/contracts/src/media.ts` (+ export), `packages/contracts/src/media.test.ts`
- Modify: `apps/api/package.json` (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `exifr`)
- Create: `apps/api/test/fixtures/media/` (tiny `photo.jpg` without EXIF, `gps.jpg` with GPS tags, `photo.png`, `not-image.txt`; generated by a checked-in script `apps/api/test/fixtures/media/make-fixtures.ts` so their origin is clear)
- Test: `apps/api/test/integration/media/media.int.test.ts`
- Docs: `docs/api/media.md`

**Interfaces:**
- Consumes: Task 1 env and error codes; `PetAccessService.employeeCanSee`; `RateLimitService.enforce`; `assertActiveCustomer`.
- Produces (contracts):
  ```ts
  export const MediaKindSchema = z.enum(["PET_PHOTO","VACCINE_CARD","BEFORE","AFTER","STEP"]);
  export const MediaContentTypeSchema = z.enum(["image/jpeg","image/png","image/webp","image/heic"]);
  export const MEDIA_MAX_BYTES = 10_485_760;
  export const MediaUploadSchema = z.object({ kind: MediaKindSchema, petId: IdSchema, visitId: IdSchema.optional(),
    contentType: MediaContentTypeSchema, bytes: z.number().int().min(1).max(MEDIA_MAX_BYTES), clientRef: z.string().uuid().optional() }).strict();
    // refine: BEFORE/AFTER/STEP require visitId; PET_PHOTO/VACCINE_CARD forbid it (issue on "visitId")
  export const MediaViewSchema = z.object({ id: IdSchema, kind: MediaKindSchema, status: z.enum(["PENDING","READY"]),
    contentType: MediaContentTypeSchema, bytes: z.number().int().nullable(), petId: IdSchema, visitId: IdSchema.nullable(), createdAt: IsoInstantSchema });
  export const MediaUploadResponseSchema = z.object({ media: MediaViewSchema, uploadUrl: z.string().url().nullable(),
    uploadHeaders: z.record(z.string()), expiresAt: IsoInstantSchema.nullable() });   // uploadUrl null when the clientRef replay is already READY
  export const MediaUrlSchema = z.object({ url: z.string().url(), expiresAt: IsoInstantSchema });
  ```
- Produces (API):
  ```ts
  // storage.service.ts — the only S3 user
  @Injectable() export class StorageService {
    presignPut(key: string, contentType: string, bytes: number): Promise<{ url: string; headers: Record<string, string>; expiresAt: Date }> // 300 s, signs Content-Type and Content-Length
    presignGet(key: string): Promise<{ url: string; expiresAt: Date }>   // 600 s
    head(key: string): Promise<{ bytes: number; contentType: string | undefined } | null>   // null on 404
    readStart(key: string, n?: number): Promise<Buffer>   // Range GET of the first n (default 131072) bytes
    copy(fromKey: string, toKey: string): Promise<void>   // server-side CopyObject (staging → final key)
    deleteMany(keys: string[]): Promise<void>   // DeleteObjects in batches of 1000; missing keys are fine
  }
  export function mediaObjectKey(orgId: string, petId: string, mediaId: string): string   // final key, only presigned GETs
  export function mediaStagingKey(orgId: string, mediaId: string): string   // uploads/{orgId}/{mediaId}, the only key with a presigned PUT
  // media-check.ts — pure
  export function sniffImageType(head: Buffer): "image/jpeg" | "image/png" | "image/webp" | "image/heic" | null  // magic bytes; HEIC = ftyp brand heic/heix/mif1
  export async function hasGpsTags(file: Buffer): Promise<boolean>   // EXIF GPS IFD or XMP GPS; fails closed: EXIF present (`Exif\0` marker or PNG/WebP EXIF chunk) but unreadable → true
  // media-access.ts
  export type MediaActor = { type: "CUSTOMER"; sub: string } | { type: "STAFF"; sub: string; role: StaffRole };
  @Injectable() export class MediaAccess {
    // Review fix round 1 replaced assertPet/assertVisitUpload with one check (docs/api/media.md "Who may call"):
    /** create/complete/url; 404 unless allowed. Pet live for all. Customer → own pet; visit kinds only for "read" after report publish.
     *  OWNER/RECEPTION → org pet/visit. EMPLOYEE → PET_PHOTO/VACCINE_CARD via employeeCanSee, visit kinds via employeeVisitWhere
     *  (apps/api/src/visits/employee-visit-scope.ts), "read" via either. "upload" of a visit kind: visit of petId and status window
     *  (BEFORE: BOOKED/RECEIVED/IN_PROGRESS; AFTER, STEP: RECEIVED/IN_PROGRESS/READY), else 400 MEDIA_INVALID. */
    assertMedia(actor: MediaActor, target: { kind: MediaKind; petId: string; visitId: string | null }, op: "upload" | "complete" | "read"): Promise<void>
  }
  // PUTs go to mediaStagingKey(orgId, mediaId) = uploads/{orgId}/{mediaId} (top-level prefix: one lifecycle rule, Plan 09); complete locks the row, copies to the final key, checks the copy.
  // media.service.ts
  @Injectable() export class MediaService {
    createUpload(actor: MediaActor, body: MediaUpload): Promise<MediaUploadResponse>
    complete(actor: MediaActor, mediaId: string): Promise<MediaView>
    url(actor: MediaActor, mediaId: string): Promise<MediaUrl>
    /** Used by Tasks 4, 7, 8: a READY media of this org whose petId (and visitId when given) match and whose kind is in `kinds`; else 400 MEDIA_INVALID. */
    assertAttachable(tx: Prisma.TransactionClient, orgId: string, mediaId: string, want: { petId: string; visitId?: string; kinds: MediaKind[] }): Promise<void>
  }
  ```
- Routes: `POST /media/uploads` (customer: `PET_PHOTO`/`VACCINE_CARD` of own pets, else 403; any staff role: any kind) → `201`; replay of the same `clientRef` by the same uploader → `200` with the same media (fresh PUT URL if still `PENDING`). `POST /media/:id/complete` (uploader only, else 404) → `200 MediaView`; already `READY` → `200` unchanged. `GET /media/:id/url` (anyone `assertMedia(…, "read")` allows; `PENDING` → 404) → `200 MediaUrl`.
- `complete` order (review fix rounds 1–2; see `docs/api/media.md`): uploader check and `assertMedia(…, "complete")` on an unlocked read, before the transaction (already `READY` → `200` unchanged) → transaction: `SELECT … FOR UPDATE` on the row and re-read its status (gone → 404, `READY` → unchanged) → `head(staging)` (missing → `400 MEDIA_INVALID` "upload not found", row stays `PENDING`) → staging bytes ≤ max and equal to the declared bytes (before any copy) → `copy(staging, final)` → on the final object: `head` size again → `readStart` → `sniffImageType` equals the declared type → `hasGpsTags` false. Any failure after the object exists: `deleteMany([final, staging])`, delete the row, `400 MEDIA_INVALID` with `detail` naming the reason (`size`, `type`, `gps`). Success: `status READY`, verified `bytes`; the staging object is dropped after commit (best effort).
- Rate limits on `createUpload` (new rows only, not replays): key `media:staff:{sub}` 60 per 3600 s; `media:customer:{sub}` 20 per 86400 s → `429 RATE_LIMITED`.

- [x] **Step 1: Write the failing tests**
  - `media.test.ts` (contracts): `BEFORE` without `visitId` → issue on `visitId`; `PET_PHOTO` with `visitId` → issue; `bytes: 10_485_761` → rejected; `contentType: "image/gif"` → rejected.
  - `media-check.test.ts`: fixtures sniffed as `image/jpeg`, `image/png`; text → `null`; a 12-byte `ftypheic` header → `image/heic`; `hasGpsTags(gps.jpg)` → true, `photo.jpg` → false, random bytes → false.
  - `media.int.test.ts` (real SeaweedFS, uploads with `fetch(uploadUrl, { method: "PUT", headers: uploadHeaders, body })`):
    - customer uploads a `PET_PHOTO` for an own pet → PUT → complete → `READY`, `bytes` set; `GET /media/:id/url` returns a URL whose GET answers 200 with the same bytes.
    - customer asks for `BEFORE` → 403; for another customer's pet → 404.
    - complete on a PNG declared as `image/jpeg` → 400 `MEDIA_INVALID`, row gone, `head` → null.
    - complete on `gps.jpg` → 400 `MEDIA_INVALID` detail `gps`, row gone.
    - complete before the PUT → 400, row still `PENDING`.
    - complete by another staff user → 404.
    - `AFTER` for a visit of a different pet → 400 `MEDIA_INVALID`; `AFTER` for a `BOOKED` visit → 400; `BEFORE` for a `BOOKED` visit → 201.
    - EMPLOYEE without a segment on the visit → 404.
    - same `clientRef` twice → second answers 200 with the same `media.id`; 21st customer upload in a day → 429.
- [x] **Step 2: Run** `pnpm --filter @grooming/contracts test && pnpm --filter @grooming/api test && pnpm --filter @grooming/api test:int -- media`. Expected: FAIL.
- [x] **Step 3: Implement** contracts, storage, checks, access, service, controller.
- [x] **Step 4: Run every check.** Expected: exit 0.
- [x] **Step 5: Commit** `feat(api): presigned media uploads with type, size and GPS checks`.

---

### Task 4: Media lifecycle

**Files:**
- Create: `apps/api/src/media/media-purge.worker.ts`, `apps/api/src/media/staff-media.controller.ts`
- Modify: `packages/contracts/src/pets.ts` (`PetPatchSchema` only gains `photoMediaId: IdSchema.nullable().optional()` (not `PetInputBase`: a new pet has no photo of itself yet; upload, then PATCH); `VaccineInputSchema` and patch gain `cardMediaId: IdSchema.nullable().optional()`), `apps/api/src/pets/pets.service.ts`
- Modify: `apps/api/src/customers/account.service.ts` (export: media links), `packages/contracts/src/account.ts`
- Test: `apps/api/test/integration/media/media-lifecycle.int.test.ts`, existing pets and export tests stay green
- Docs: `docs/api/media.md`, `docs/api/pets.md`, `docs/api/customers.md`

**Interfaces:**
- Consumes: Task 3 `StorageService`, `MediaService.assertAttachable`; `MEDIA_PURGE_EVENT` from `account.service.ts`.
- Produces:
  ```ts
  export const MEDIA_STALE_PENDING_MS = 24 * 3600_000;
  @Injectable() export class MediaPurgeWorker {   // HoldSweeper pattern, MEDIA_PURGE_INTERVAL_MS, advisory lock hashtext('media-purge')
    /** Up to 50 unprocessed `media.purge` outbox rows (FOR UPDATE SKIP LOCKED, oldest first): deleteMany(payload.objectKeys) then processed_at = now.
     *  A storage error leaves the row unprocessed (retried next tick). Then PENDING media older than MEDIA_STALE_PENDING_MS: delete objects and rows (max 200).
     *  Stale cleanup deletes both keys of each row: the final `objectKey` and the staging key `mediaStagingKey(orgId, id)` (`uploads/{orgId}/{id}`, Task 3 fix); READY rows' staging leftovers are left to the Plan 09 `uploads/` lifecycle rule.
     *  Returns { events, stale }. */
    runOnce(now?: Date): Promise<{ events: number; stale: number }>
  }
  ```
- Pet photo / vaccine card: setting `photoMediaId` (customer or staff) calls `assertAttachable(tx, orgId, id, { petId, kinds: ["PET_PHOTO"] })`; `cardMediaId` uses `["VACCINE_CARD"]`. Replacing or clearing a photo/card does not delete the old media (history); `null` clears.
- `DELETE /staff/media/:id` (OWNER, RECEPTION; EMPLOYEE only for media they uploaded) — visit kinds only (`BEFORE`, `AFTER`, `STEP`), and only before the report is published or up to 24 h after `report_published_at` (the report-edit lock, whatever the visit status); later `409 REPORT_LOCKED`. Clears `visit_observation.media_id` that point to it (FK is `SetNull`), deletes the row, writes one `media.purge` outbox row, audits `media.delete` → `204`.
- Export (`GET /me/export`): every media item gains `url` and `urlExpiresAt` from `presignGet` (`READY` media only; `PENDING` omitted; `BEFORE`/`AFTER`/`STEP` only once the visit's report is published, the owner rule of `GET /media/:id/url`). `MeExportSchema` media entries: `{ id, kind, petId, visitId, createdAt, url, urlExpiresAt }`.

- [ ] **Step 1: Write the failing tests** (`media-lifecycle.int.test.ts`)
  - owner sets `photoMediaId` to a READY `PET_PHOTO` of the same pet → 200, `GET /me/pets/:id` shows it; to a photo of another pet → 400 `MEDIA_INVALID`; to a `PENDING` media → 400; to a `VACCINE_CARD` → 400.
  - staff vaccine `cardMediaId` set to a READY `VACCINE_CARD` → 200.
  - `DELETE /staff/media/:id` on an `AFTER` of a `READY` visit → 204, row gone, one `media.purge` outbox row with its key, an observation that pointed at it now has `mediaId: null`; on a `PET_PHOTO` → 400 `VALIDATION_FAILED`; 25 h after publish → 409 `REPORT_LOCKED` (READY and PICKED_UP alike); EMPLOYEE deleting someone else's upload → 403.
  - purge worker: an outbox row with two uploaded keys → `runOnce` → both `head` null, `processed_at` set, `events: 1`; a `PENDING` row created 25 h ago (object PUT to its staging key) → row deleted and staging `head` null, `stale: 1`; a `PENDING` row 1 h old → kept; a storage failure (override `StorageService.deleteMany` to throw) → `processed_at` stays null.
  - `DELETE /me` then `runOnce` → the customer's pet photo object is gone from storage (end-to-end of the 04b carry-over).
  - export lists a READY photo with a `url` that answers 200; an AFTER photo of an unpublished visit is left out, and listed with a `url` once `report_published_at` is set.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- media-lifecycle`. Expected: FAIL.
- [ ] **Step 3: Implement** the contract fields, pet/vaccine attach checks, staff delete, worker (registered in `MediaModule`), export links.
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): attach pet photos and vaccine cards, delete visit media, media purge worker, export media links`.

---

### Task 5: Realtime module

**Files:**
- Create: `apps/api/src/realtime/realtime.module.ts` (global, registered in `app.module.ts`), `realtime.service.ts`, `channels.ts`, `sse.ts`, `sse.test.ts`
- Create: `packages/contracts/src/realtime.ts` (+ export)
- Test: `apps/api/test/integration/realtime/realtime.int.test.ts`
- Docs: `docs/api/tracking.md` (create; section "Live updates": event shape, heartbeat, polling fallback 30 s)

**Interfaces:**
- Produces (contracts):
  ```ts
  export const VisitEventSchema = z.object({ type: z.enum(["visit","segment","kennel_conflict"]), appointmentId: IdSchema, visitId: IdSchema,
    step: z.enum(["RECEIVED","BATH","DRY","GROOM","FINISH","READY"]).nullable(), stepStatus: z.enum(["PENDING","IN_PROGRESS","DONE","SKIPPED"]).nullable(),
    status: z.enum(["BOOKED","RECEIVED","IN_PROGRESS","READY","PICKED_UP","CANCELLED","NO_SHOW"]), eta: IsoInstantSchema.nullable(), at: IsoInstantSchema });
  ```
- Produces (API):
  ```ts
  // channels.ts
  export const apptChannel = (orgId: string, appointmentId: string) => `org:${orgId}:appt:${appointmentId}`;
  export const boardChannel = (orgId: string, locationId: string, date: string) => `org:${orgId}:board:${locationId}:${date}`;
  /** Internal envelope on Redis: the wire event plus routing fields that are never sent to clients. */
  export interface VisitEnvelope { orgId: string; locationId: string; date: string /* local YYYY-MM-DD of the segment day */; staffIds: string[]; event: VisitEvent }
  // realtime.service.ts
  @Injectable() export class RealtimeService implements OnModuleDestroy {
    /** PUBLISH the envelope JSON on apptChannel and boardChannel. Errors are logged, never thrown (a lost live update must not fail a committed write). */
    publish(env: VisitEnvelope): Promise<void>
    /** One shared subscriber connection (`redis.duplicate()`), SUBSCRIBE on first listener, UNSUBSCRIBE when the last one leaves. */
    stream(channel: string): Observable<VisitEnvelope>
  }
  // sse.ts
  export const SSE_HEARTBEAT_MS = 25_000;
  /** Maps envelopes to `{ type: env.event.type, data: env.event }` (filter applied first) and merges a heartbeat `{ type: "ping", data: {} }` every heartbeatMs. */
  export function toSse(source: Observable<VisitEnvelope>, filter?: (e: VisitEnvelope) => boolean, heartbeatMs?: number): Observable<MessageEvent>
  ```
  Endpoints use Nest `@Sse()`; Tasks 10 and 11 add them.

- [ ] **Step 1: Write the failing tests**
  - `sse.test.ts` (fake timers): two envelopes, filter drops one → one message whose `data` has no `orgId`/`staffIds`; after 25 000 ms a `ping` is emitted.
  - `realtime.int.test.ts`: `stream(apptChannel(o, a))` subscribed, `publish` → envelope received; two listeners on one channel share one Redis subscription (`PUBSUB NUMSUB` = 1) and after both unsubscribe it is 0; `publish` with Redis `PUBLISH` failing (spy throws) resolves without throwing.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test -- sse && pnpm --filter @grooming/api test:int -- realtime`. Expected: FAIL.
- [ ] **Step 3: Implement** module, service, helpers.
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): realtime pub/sub and SSE helper`.

---

### Task 6: Check-in

**Files:**
- Create: `apps/api/src/visits/visits.module.ts` (registered in `app.module.ts`), `visit-access.ts`, `visit-view.ts`, `check-in.service.ts`, `staff-visits.controller.ts`, `visit-events.ts`
- Create: `packages/contracts/src/visits.ts` (+ export), `packages/contracts/src/visits.test.ts`
- Modify: `apps/api/src/booking/pet-requests.ts` (`fromAppointment` uses `sizeClassAtCheckin ?? sizeClassAtBooking`)
- Test: `apps/api/test/integration/visits/check-in.int.test.ts`
- Docs: `docs/api/visits.md` (create)

**Interfaces:**
- Consumes: Task 2 `checkVaccines`, `workStagesOf`, `plannedStages`, `buildInitialSteps`, `estimateReady`; Task 5 `RealtimeService`; `PetsService.verifyVaccine` logic (call it inside the transaction or reuse its update + audit); `lookupPrice`, `sizeClassFromWeight`.
- Produces (contracts, `visits.ts`):
  ```ts
  export const CheckInSchema = z.object({ pets: z.array(z.object({ visitId: IdSchema, weightG: z.number().int().min(1).max(150_000).optional(),
    kennelResourceId: IdSchema.optional(), verifyVaccineIds: z.array(IdSchema).max(10).default([]),
    priceAdjust: z.object({ cents: z.number().int().min(-100_000).max(100_000), reason: z.string().trim().min(1).max(200) }).strict().optional() }).strict()).min(1).max(4) }).strict();
  export const VisitStepViewSchema = z.object({ stage, sort: z.number().int(), status, startedAt: IsoInstantSchema.nullable(), finishedAt: IsoInstantSchema.nullable(),
    performedBy: z.object({ id: IdSchema, displayName: z.string() }).nullable(), skipReason: z.string().nullable() });
  export const StaffVisitViewSchema = z.object({ id, appointmentId, petId: IdSchema, petName: z.string(), status, sizeClass, etaAt: IsoInstantSchema.nullable(),
    readyAt, pickedUpAt, kennelResourceId: IdSchema.nullable(), kennelConflict: z.boolean(), priceCentsQuoted, priceCentsFinal: MoneyCentsSchema.nullable(),
    steps: z.array(VisitStepViewSchema) });
  export const CheckInResultSchema = z.object({ appointmentStatus: AppointmentStatusSchema, pets: z.array(z.object({ visit: StaffVisitViewSchema,
    sizeClassChanged: z.boolean(), requote: z.object({ priceCents: MoneyCentsSchema, durationMin: z.number().int() }).nullable(),
    vaccines: z.object({ ok: z.boolean(), missing: z.array(VaccineTypeSchema), expired: z.array(VaccineTypeSchema), unverified: z.array(VaccineTypeSchema) }) })) });
  ```
- Produces (API):
  ```ts
  // visit-access.ts
  @Injectable() export class VisitAccess {
    /** Org-scoped; EMPLOYEE also needs a segment with staffUserId = sub and visit status not CANCELLED/NO_SHOW; else 404. With tx+lock: FOR UPDATE on pet_visit. */
    load(p: AccessClaims, visitId: string, opts?: { tx?: Prisma.TransactionClient; lock?: boolean }): Promise<PetVisitRow>
    /** Prisma where-fragment for EMPLOYEE scope, reused by lists. */
    employeeWhere(staffId: string): Prisma.PetVisitWhereInput
  }
  // visit-view.ts
  export async function staffVisitView(db: PrismaService | Prisma.TransactionClient, visitId: string): Promise<StaffVisitView>  // steps ordered by sort
  /** Recompute and store eta_at from segments (plannedStages) and steps. Returns the new ETA and the previous one. */
  export async function storeEta(tx: Prisma.TransactionClient, visitId: string, now: Date): Promise<{ eta: Date; prev: Date | null }>
  // visit-events.ts
  /** Builds the envelope for a visit after commit (locationId, local date of its first work segment, staffIds of its segments). */
  export async function visitEnvelope(db: PrismaService, visitId: string, type: VisitEvent["type"]): Promise<VisitEnvelope>
  export const VISIT_RECEIVED_EVENT = "visit.received";
  ```
- Route: `POST /staff/appointments/:id/check-in` (OWNER, RECEPTION) → `200 CheckInResult`.
- Rules, all in one transaction (lock appointment → visits in id order):
  - Appointment `BOOKED` or `IN_SHOP`, and its local day is today in the location timezone; else `409 CONFLICT`. Each listed visit belongs to it and is `BOOKED`, else `409 CONFLICT` (a visit already `RECEIVED` → `409 CONFLICT`, no partial writes).
  - Vaccine verifications first (each id must be a vaccine of that pet, else 404; audited `pet_vaccine.verify` as today), then `checkVaccines(settings.requiredVaccines[species] ?? [], records, apptLocalDate)`. `BLOCK_CHECKIN` and not ok → `409 VACCINES_REQUIRED` with `detail` = missing/expired/unverified types; `WARN` → returned in `vaccines`.
  - `weightG`: updates `pet.weight_g`, `weight_measured_at`, `size_class` (per `sizeThresholdsLb`), `pet_visit.weight_g_at_checkin`, `size_class_at_checkin`. Changed class → `requote` = sum of `lookupPrice` over the visit's services for the new class and `coat_type_at_booking` (no price row → `400 NO_PRICE_FOR_PET`), `price_cents_final = requote.priceCents`.
  - `priceAdjust`: `price_cents_final = (price_cents_final ?? price_cents_quoted) + cents` (never below 0 → `400 VALIDATION_FAILED`), `price_adjust_reason`, audit `visit.price_adjust`.
  - `kennelResourceId`: must be an active `KENNEL` resource of the location (else 404). Has a kennel segment → update its `resource_id`; none → insert a `KENNEL` segment `[now, lastWorkSegmentEnd + pickupGraceMin)` (`blockEnd = end`, `duration_min` = length, `price_cents` 0). Taken → `23P01` → `409 SLOT_TAKEN`. Sets `pet_visit.kennel_resource_id`, clears `kennel_conflict_at`.
  - Steps: `buildInitialSteps({ stages: workStagesOf(segments), at: now, actor: sub })` inserted; visit `RECEIVED`; appointment `IN_SHOP`, `checked_in_at` (first check-in only); `storeEta`; `eta_notified_eta = eta` (baseline).
  - Outbox `visit.received` `{ visitId }` per pet; audit `visit.check_in` (`after`: weightG, sizeClass, kennelResourceId, vaccines result).
  - After commit: `realtime.publish(visitEnvelope(visit, "visit"))` per pet.

- [ ] **Step 1: Write the failing tests** (`visits.test.ts` for the schema: `priceAdjust` without reason rejected, 5 pets rejected; `check-in.int.test.ts`):
  - happy path, two-pet appointment, check in one pet → visit `RECEIVED`, steps `RECEIVED(DONE) BATH GROOM READY` sorted 0..3, appointment `IN_SHOP`, `checked_in_at` set, `eta_at` and `eta_notified_eta` set, one `visit.received` outbox row; second pet later → `checked_in_at` unchanged.
  - same visit twice → second `409 CONFLICT`, nothing duplicated.
  - weight crossing M→L → `sizeClassChanged: true`, `requote` equals the L matrix sum, pet `size_class` L; then staff move (`PATCH /staff/appointments/:id`) is validated with class L (assert via the plan's durations in the response).
  - `BLOCK_CHECKIN` with RABIES unverified → 409 `VACCINES_REQUIRED`, nothing written; same request with `verifyVaccineIds: [rabiesId]` → 200. `WARN` with RABIES missing → 200, `vaccines.missing: ["RABIES"]`.
  - kennel: choose kennel K2 for a drop-off pet → its KENNEL segment now on K2; K2 already held by another appointment overlapping → 409 `SLOT_TAKEN`, nothing written; wait-mode pet with K1 → new KENNEL segment ending at last segment end + `pickupGraceMin`.
  - `priceAdjust: { cents: 1500, reason: "matting" }` → `price_cents_final = quoted + 1500`, audit row `visit.price_adjust`.
  - appointment of tomorrow → 409 `CONFLICT`; `CANCELLED` appointment → 409; EMPLOYEE → 403.
  - a subscriber on `apptChannel` receives one `visit` event per checked-in pet, with `status: "RECEIVED"`.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- check-in`. Expected: FAIL.
- [ ] **Step 3: Implement** module, access, views, service, controller, resolver change.
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): check-in with weight, kennel, vaccine policy and price adjust`.

---

### Task 7: Steps

**Files:**
- Create: `apps/api/src/visits/steps.service.ts`, `apps/api/src/visits/report-publish.ts`
- Modify: `apps/api/src/visits/staff-visits.controller.ts`, `packages/contracts/src/visits.ts`
- Test: `apps/api/test/integration/visits/steps.int.test.ts`
- Docs: `docs/api/visits.md`

**Interfaces:**
- Consumes: Task 6 `VisitAccess`, `staffVisitView`, `storeEta`, `visitEnvelope`; Task 3 `MediaService`; `applyStepAction`, `validateSteps`, `effectiveOccurredAt`, `canTransitionVisit`, `shouldNotifyEtaChange` (Task 12 reuses the same helper below).
- Produces (contracts):
  ```ts
  export const StepWriteSchema = z.object({ action: z.enum(["START","SKIP","READY"]), stage: z.enum(["BATH","DRY","GROOM","FINISH"]).optional(),
    reason: z.string().trim().min(1).max(200).optional(), performedBy: IdSchema.optional(), clientRef: z.string().uuid(), occurredAt: IsoInstantSchema.optional() }).strict();
    // refine: START/SKIP need stage, READY forbids it; SKIP needs reason
  export const StepCorrectionSchema = z.object({ startedAt: IsoInstantSchema.nullable().optional(), finishedAt: IsoInstantSchema.nullable().optional(),
    performedBy: IdSchema.optional() }).strict();   // refine: at least one key
  ```
- Produces (API):
  ```ts
  // report-publish.ts
  export const VISIT_READY_EVENT = "visit.ready";
  export const VISIT_ETA_CHANGED_EVENT = "visit.eta_changed";
  /** Upserts visit_report (published_at = at), sets pet_visit.ready_at and report_published_at, writes the visit.ready outbox row. */
  export async function publishReport(tx: Prisma.TransactionClient, orgId: string, visitId: string, at: Date): Promise<void>
  /** After storeEta: when shouldNotifyEtaChange(baseline = eta_notified_eta ?? prev, lastNotifiedAt = eta_notified_at, threshold = settings.etaNotifyThresholdMin)
   *  writes a visit.eta_changed outbox row and sets eta_notified_eta = eta, eta_notified_at = now. Never for READY/PICKED_UP visits. */
  export async function maybeQueueEtaNotice(tx: Prisma.TransactionClient, orgId: string, visitId: string, eta: Date, prev: Date | null, now: Date, thresholdMin: number): Promise<boolean>
  ```
- Routes:
  - `POST /staff/visits/:id/steps` (all staff roles; EMPLOYEE via `VisitAccess`) → `200 StaffVisitView`.
    1. Transaction, lock visit. A `visit_write` row with this `clientRef` → return the current view, no changes.
    2. Visit must be `RECEIVED` or `IN_PROGRESS` (else `409 STEP_CONFLICT`). Load steps **ordered by `sort`**.
    3. `performedBy`: EMPLOYEE may only send their own id (else 403). OWNER/RECEPTION may name an active staff user with a segment on the visit (else 400 `VALIDATION_FAILED`); `recordedBy` = caller. Different person → audit `visit_step.on_behalf`.
    4. `at = effectiveOccurredAt(occurredAt, now)`, then never before `appointment.checked_in_at`.
    5. `applyStepAction` with `requireAfterPhoto` from settings and `hasAfterPhoto` = a READY `AFTER` media with this `visitId`. Error codes map 1:1 to 409 (`STEP_CONFLICT`, `STEP_ORDER`, `AFTER_PHOTO_REQUIRED`).
    6. Persist changed steps (`client_ref` on the touched step), visit status (`canTransitionVisit` guard), `visit_write` row. SKIP stores `skip_reason` and audits `visit_step.skip` (reason in `after`).
    7. READY → `publishReport`. Otherwise `storeEta` + `maybeQueueEtaNotice`.
    8. After commit publish a `visit` event (`step`/`stepStatus` of the touched step).
  - `PATCH /staff/visits/:id/steps/:stage` (OWNER, RECEPTION) — correct a non-`PENDING` step's times or performer. `:stage` is a `StepStage`; `RECEIVED` → 400. New times must be ≥ `checked_in_at` and ≤ now + 2 min, and `validateSteps` on the result must pass; else `400 VALIDATION_FAILED` (`detail: INVALID_TIMELINE` or `OUT_OF_RANGE`). Audit `visit_step.correct` (before/after times, performer ids). Recompute ETA, publish.

- [ ] **Step 1: Write the failing tests** (`steps.int.test.ts`; fixture: checked-in visit with BATH and GROOM, groomer G has the GROOM segment, bather B the BATH segment)
  - B: START BATH → `IN_PROGRESS`, visit `IN_PROGRESS`, step `performedBy` B; START GROOM (G) → BATH `DONE` with `finishedAt` = GROOM `startedAt`.
  - same `clientRef` sent again → 200, identical view, one `visit_write` row, no new audit rows.
  - **Review Focus 1:** reception marks START BATH on behalf of B, then B's queued START BATH (new `clientRef`) → 409 `STEP_CONFLICT`.
  - **Review Focus 2:** two concurrent START BATH requests (different `clientRef`, `Promise.all`) → one 200, one 409 `STEP_CONFLICT`; exactly one `IN_PROGRESS` row. Two concurrent READY (after an AFTER photo) → one 200; exactly one `visit.ready` outbox row.
  - START GROOM while BATH is `PENDING` → 409 `STEP_ORDER`.
  - READY without an AFTER photo (`requireAfterPhoto` true) → 409 `AFTER_PHOTO_REQUIRED`; with a READY AFTER photo → 200, visit `READY`, `ready_at`, `report_published_at`, `visit_report.published_at` set; with `requireAfterPhoto` false and no photo → 200.
  - **Review Focus 4:** an AFTER photo uploaded for another visit of the same pet does not count → 409 `AFTER_PHOTO_REQUIRED`.
  - SKIP without reason → 400; SKIP GROOM with reason → `SKIPPED`, `skip_reason` stored, audit `visit_step.skip`.
  - EMPLOYEE G sending `performedBy: B` → 403; EMPLOYEE with no segment on the visit → 404.
  - `occurredAt` 13 h ago → stored time is now; `occurredAt` before `checked_in_at` → stored as `checked_in_at` (or later steps' bound).
  - a step on a `READY` visit → 409 `STEP_CONFLICT`.
  - ETA notice: settings threshold 30; force a START that moves the ETA 40 min past the baseline → one `visit.eta_changed` row, `eta_notified_eta` updated; another 40-min move within the hour → no new row.
  - corrections: reception moves BATH `startedAt` 5 min earlier → 200, audit `visit_step.correct`; a time before `checked_in_at` → 400 `OUT_OF_RANGE`; a `finishedAt` before `startedAt` → 400 `INVALID_TIMELINE`; EMPLOYEE → 403.
  - a subscriber on `boardChannel` receives the step events.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- steps`. Expected: FAIL.
- [ ] **Step 3: Implement** contracts, service, report publish, routes.
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): idempotent step writes, on-behalf marking, corrections, report publish at Ready`.

---

### Task 8: Observations, report edit, visit detail, my-visits

**Files:**
- Create: `apps/api/src/visits/observations.service.ts`, `apps/api/src/visits/report.service.ts`, `apps/api/src/visits/my-visits.service.ts`
- Modify: `apps/api/src/visits/staff-visits.controller.ts`, `packages/contracts/src/visits.ts`
- Test: `apps/api/test/integration/visits/observations-report.int.test.ts`
- Docs: `docs/api/visits.md`

**Interfaces:**
- Consumes: Task 6 `VisitAccess`, `staffVisitView`; Task 3 `MediaService.assertAttachable`; `PetsService` pet view (allergies, temperament, medical notes decrypt — EMPLOYEE sees them for pets they work on, per RBAC).
- Produces (contracts):
  ```ts
  export const ObservationCreateSchema = z.object({ kind: z.enum(["MATTING","FLEAS","TICKS","SKIN_IRRITATION","EAR_ISSUE","NAIL_ISSUE","LUMP","OTHER"]),
    severity: z.enum(["LOW","MEDIUM","HIGH"]), note: z.string().trim().max(500).optional(), mediaId: IdSchema.optional(), clientRef: z.string().uuid() }).strict();
  export const ObservationViewSchema = z.object({ id, kind, severity, note: z.string().nullable(), mediaId: IdSchema.nullable(),
    recordedBy: z.object({ id: IdSchema, displayName: z.string() }), createdAt: IsoInstantSchema });
  export const ReportPatchSchema = z.object({ summaryNote: z.string().trim().max(2000).nullable().optional(), recommendations: z.string().trim().max(2000).nullable().optional(),
    nextVisitWeeks: z.number().int().min(1).max(52).nullable().optional() }).strict();   // refine: at least one key
  export const ReportViewSchema = z.object({ summaryNote: z.string().nullable(), recommendations: z.string().nullable(), nextVisitWeeks: z.number().int().nullable(),
    publishedAt: IsoInstantSchema.nullable(), editableUntil: IsoInstantSchema.nullable() });
  export const StaffVisitDetailSchema = StaffVisitViewSchema.extend({ pet: PetViewSchema, observations: z.array(ObservationViewSchema),
    media: z.array(MediaViewSchema), report: ReportViewSchema.nullable(), services: z.array(z.object({ serviceId: IdSchema, name: LocalizedTextSchema })) });
  export const MyVisitsQuerySchema = z.object({ date: IsoDateSchema.optional() }).strict();   // default: today in the location timezone
  export const MyVisitSchema = z.object({ visit: StaffVisitViewSchema, pet: z.object({ id, name, species, breed, sizeClass, allergies: z.array(z.string()),
    temperament: z.array(TemperamentSchema), hasMedicalNotes: z.boolean() }), kennelName: z.string().nullable(),
    mySegments: z.array(z.object({ id: IdSchema, stage: z.string(), startsAt: IsoInstantSchema, endsAt: IsoInstantSchema })), nextAction: StepWriteSchema.shape.action.nullable(), nextStage: z.string().nullable() });
  ```
  `LocalizedTextSchema`, `IsoDateSchema`, `MoneyCentsSchema` come from `common.ts`; `SizeClassSchema`, `BookingModeSchema` from `catalog.ts`.
- Routes:
  - `POST /staff/visits/:id/observations` (all staff, scope) → `201 ObservationView`; replayed `clientRef` → `200` with the existing row. Visit `RECEIVED`/`IN_PROGRESS`/`READY`, else 409 `CONFLICT`. `mediaId` → `assertAttachable({ petId, visitId, kinds: ["STEP","BEFORE","AFTER"] })`.
  - `PATCH /staff/visits/:id/report` (all staff, scope) → `200 ReportView`. No report row yet → create it unpublished (visit must be `RECEIVED`/`IN_PROGRESS`/`READY`). Published: allowed until `published_at + 24 h`, audited `visit_report.edit` (before/after text lengths and `nextVisitWeeks`, not the text); later → 409 `REPORT_LOCKED`.
  - `GET /staff/visits/:id` (all staff, scope) → `200 StaffVisitDetail`.
  - `GET /staff/my-visits?date=` (all staff; returns the caller's own segments) → `200 MyVisit[]` in order of the caller's first segment start; visits `CANCELLED`/`NO_SHOW` excluded; `nextAction`/`nextStage` = the first `PENDING` work step (`START`), else `READY` when all work steps are `DONE`/`SKIPPED` and the visit is not `READY`, else null.

- [ ] **Step 1: Write the failing tests**
  - observation with a READY `STEP` photo of the same visit → 201; same `clientRef` → 200 same id; **Review Focus 4:** a photo of another pet → 400 `MEDIA_INVALID`; on a `PICKED_UP` visit → 409.
  - report: patch before READY → creates the row, `publishedAt` null; after READY within 24 h → 200 and audit row; at 24 h + 1 min (set `published_at` back) → 409 `REPORT_LOCKED`.
  - detail: includes steps sorted by `sort`, observations, media, report with `editableUntil`; EMPLOYEE without a segment → 404; EMPLOYEE with a segment sees the pet's medical notes.
  - my-visits: groomer with GROOM segments on two pets today (one CANCELLED appointment) → two items ordered by start; `nextAction` START `BATH` for a fresh visit, `READY` after all steps done; another day's `date` → that day's list.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- observations-report`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): observations, report edits, staff visit detail, my-visits`.

---

### Task 9: Check-out and payments

**Files:**
- Create: `apps/api/src/visits/check-out.service.ts`
- Modify: `apps/api/src/visits/staff-visits.controller.ts`, `packages/contracts/src/visits.ts`
- Test: `apps/api/test/integration/visits/check-out.int.test.ts`
- Docs: `docs/api/visits.md`

**Interfaces:**
- Consumes: Task 6 views and events; `appointmentStatusAfterVisits`, `canTransitionVisit`.
- Produces (contracts):
  ```ts
  export const PaymentMethodSchema = z.enum(["CASH","CARD_EXTERNAL","ZELLE","VENMO","OTHER"]);
  export const CheckOutSchema = z.object({ pets: z.array(z.object({ visitId: IdSchema, pickedUpByName: z.string().trim().min(1).max(80) }).strict()).max(4).default([]),
    payments: z.array(z.object({ amountCents: z.number().int().min(1).max(10_000_000), method: PaymentMethodSchema }).strict()).max(5).default([]) }).strict();
    // refine: pets or payments non-empty
  export const PaymentViewSchema = z.object({ id, amountCents: MoneyCentsSchema, method: PaymentMethodSchema, recordedBy: IdSchema, recordedAt: IsoInstantSchema });
  export const CheckOutResultSchema = z.object({ appointmentStatus: AppointmentStatusSchema, visits: z.array(StaffVisitViewSchema),
    payments: z.array(PaymentViewSchema), totalDueCents: MoneyCentsSchema, totalPaidCents: MoneyCentsSchema });
  ```
- Route: `POST /staff/appointments/:id/check-out` (OWNER, RECEPTION) → `200 CheckOutResult`. Also `GET /staff/appointments/:id/payments` → `PaymentView[]`.
- Rules (one transaction, lock appointment → visits): appointment `IN_SHOP`, else 409 `CONFLICT`. Each listed visit belongs to it and is `READY`, else 409 `CONFLICT` (nothing written). Per pet: `PICKED_UP`, `picked_up_at` now, `picked_up_by_name`; its KENNEL segment gets `ends_at = block_ends_at = max(now, starts_at + 1 ms)` (frees the kennel; `segment_time_order` holds) and `kennel_conflict_at` cleared. Payments: `payment_record` rows, audit `payment.record` each (amount, method). `appointmentStatusAfterVisits` → `COMPLETED` + `completed_at` when every non-cancelled visit is `PICKED_UP`. `totalDueCents` = Σ `price_cents_final ?? price_cents_quoted` of non-cancelled visits; `totalPaidCents` = Σ payments of the appointment. Audit `visit.check_out` per pet (no name in `after`, only `pickedUpByNameLength`). After commit: publish a `visit` event per pet.

- [ ] **Step 1: Write the failing tests**
  - two-pet appointment, both READY: check out pet 1 with a $40 CASH payment → pet 1 `PICKED_UP`, appointment still `IN_SHOP`, kennel segment `ends_at` ≈ now; a new hold on that kennel right after the old end now succeeds (kennel freed); pet 2 → `COMPLETED`, `completed_at` set, totals correct.
  - pet still `IN_PROGRESS` → 409 `CONFLICT`, no payment row written.
  - payments only (no pets) → 200, rows written, status unchanged; empty body → 400.
  - EMPLOYEE → 403; `BOOKED` appointment → 409.
  - a subscriber receives a `PICKED_UP` event.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- check-out`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): check-out with pickup, kennel release and recorded payments`.

---

### Task 10: Board, board stream, segment move

**Files:**
- Create: `apps/api/src/visits/board.service.ts`, `apps/api/src/visits/board.controller.ts`, `apps/api/src/visits/segment-move.service.ts`
- Modify: `packages/contracts/src/visits.ts`; `apps/api/src/booking/slot-codec.ts` (add `slotFromSegments`)
- Test: `apps/api/test/integration/visits/board.int.test.ts`, `apps/api/test/integration/visits/segment-move.int.test.ts`
- Docs: `docs/api/visits.md`

**Interfaces:**
- Consumes: Task 5 `RealtimeService.stream`, `toSse`, `boardChannel`; Task 6 `VisitAccess`; `validatePlan` and the staff-mode context loader used by `StaffAppointmentsService`; `verdictError`.
- Produces (contracts):
  ```ts
  export const BoardQuerySchema = z.object({ date: IsoDateSchema, locationId: IdSchema.optional() }).strict();
  export const BoardSegmentSchema = z.object({ segmentId, appointmentId, visitId, petId: IdSchema, petName: z.string(), species, sizeClass,
    stage: z.enum(["BATH","DRY","GROOM","FINISH","KENNEL"]), startsAt, endsAt, appointmentStatus: AppointmentStatusSchema, visitStatus,
    currentStep: VisitStepViewSchema.shape.stage.nullable(), etaAt: IsoInstantSchema.nullable(), kennelConflict: z.boolean(), allergies: z.array(z.string()) });
  export const BoardViewSchema = z.object({ date: IsoDateSchema, locationId: IdSchema,
    columns: z.array(z.object({ staffId: IdSchema, displayName: z.string(), segments: z.array(BoardSegmentSchema) })),
    kennels: z.array(z.object({ resourceId: IdSchema, name: z.string(), segments: z.array(BoardSegmentSchema) })) });
  export const SegmentMoveSchema = z.object({ startsAt: IsoInstantSchema, staffUserId: IdSchema.optional(), resourceId: IdSchema.nullable().optional(),
    override: z.boolean().default(false) }).strict();
  ```
- Produces (API):
  ```ts
  // slot-codec.ts
  /** Engine Slot rebuilt from an appointment's stored segments (same labels as fromAppointment). */
  export function slotFromSegments(appt: { bookingMode; dropOffAt: Date | null }, segments: SegmentRow[], labels: Map<string, PetLabel>): Slot
  ```
- Routes:
  - `GET /staff/board?date=&locationId=` (all staff) → `200 BoardView`. Segments of `BOOKED`/`IN_SHOP`/`COMPLETED` appointments whose start is on the local `date` (`HELD`, `CANCELLED`, `NO_SHOW` excluded). Columns = active staff with working hours or segments that day, ordered by display name; kennels = active kennel resources ordered by name. EMPLOYEE: only their own column, `kennels: []`. `locationId` other than the default location → 404.
  - `GET /staff/board/stream?date=` (all staff) → SSE of `boardChannel(org, loc, date)`; EMPLOYEE filter `env.staffIds.includes(sub)`.
  - `PATCH /staff/segments/:id` (OWNER, RECEPTION) → `200 StaffAppointmentView` (existing view). Rules: appointment `BOOKED`/`IN_SHOP`; segment stage is a work stage whose step is `PENDING` or absent (not checked in), else 409 `CONFLICT`. Transaction: lock appointment, rebuild the slot with `slotFromSegments`, replace this segment's start (keep its duration; `blockEnd` = new end + the old `block − end` gap), employee and resource, run `validatePlan` in staff mode with `override`; rejection → `verdictError`. Write the segment, recompute `appointment.estimated_ready_at` and the visit ETA when checked in; audit `segment.move` (before/after start, staff, resource); outbox `appointment.changed`. After commit publish a `segment` event.

- [ ] **Step 1: Write the failing tests**
  - board: a day with two groomers and three appointments (one CANCELLED, one HELD) → only the two live ones; a checked-in pet shows `currentStep` and `etaAt`; a kennel segment appears under its kennel; EMPLOYEE sees one column and no kennels.
  - stream: EMPLOYEE G connected (read the SSE body with supertest `.buffer(false)` / raw `http`), a step on a visit where only B has segments → G receives nothing; a step on G's visit → G receives a `visit` event without `orgId`/`staffIds`.
  - segment move: GROOM segment to 30 min later with the same groomer → 200, audit row, outbox `appointment.changed`; onto a time the groomer is busy → 409 `SLOT_TAKEN`; to another groomer without the skill → 400 `VALIDATION_FAILED`; a segment whose step is `IN_PROGRESS` → 409 `CONFLICT`; EMPLOYEE → 403.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- board segment-move`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): day board with live stream and per-segment move`.

---

### Task 11: Tracking links, `/track`, owner tracking, pet history

**Files:**
- Create: `apps/api/src/tracking/tracking.module.ts` (registered in `app.module.ts`), `tracking-link.service.ts`, `tracking-link.service.test.ts`, `track-view.ts`, `track.controller.ts`, `me-tracking.controller.ts`, `pet-history.service.ts`
- Modify: `apps/api/src/pets/me-pets.controller.ts` (`GET /me/pets/:id/history`), `packages/contracts/src/tracking.ts` (create, + export)
- Test: `apps/api/test/integration/tracking/track.int.test.ts`, `apps/api/test/integration/tracking/history.int.test.ts`
- Docs: `docs/api/tracking.md`, `docs/api/pets.md`

**Interfaces:**
- Consumes: Task 3 `StorageService`; Task 5 `RealtimeService`, `toSse`, `apptChannel`; `localDayBoundsUtc`.
- Produces (contracts):
  ```ts
  export const TrackStepSchema = z.object({ stage, status, at: IsoInstantSchema.nullable() /* startedAt ?? finishedAt */, by: z.string().nullable() /* display name */ });
  export const TrackReportSchema = z.object({ summaryNote: z.string().nullable(), recommendations: z.string().nullable(), nextVisitWeeks: z.number().int().nullable(),
    publishedAt: IsoInstantSchema, observations: z.array(z.object({ kind, severity, note: z.string().nullable(), mediaId: IdSchema.nullable() })),
    media: z.array(z.object({ id: IdSchema, kind: z.enum(["BEFORE","AFTER","STEP"]) })) });
  export const TrackPetSchema = z.object({ visitId, petName: z.string(), species, services: z.array(LocalizedTextSchema), status, etaAt: IsoInstantSchema.nullable(),
    readyAt: IsoInstantSchema.nullable(), steps: z.array(TrackStepSchema), report: TrackReportSchema.nullable() });
  export const TrackViewSchema = z.object({ appointmentId, status: AppointmentStatusSchema, bookingMode, startsAt, dropOffAt: IsoInstantSchema.nullable(),
    pets: z.array(TrackPetSchema), pollAfterSec: z.literal(30) });
  export const PetHistorySchema = z.array(z.object({ visitId, appointmentId, date: IsoInstantSchema, status, services: z.array(LocalizedTextSchema),
    steps: z.array(TrackStepSchema), report: TrackReportSchema.nullable(), priceCentsFinal: MoneyCentsSchema.nullable() }));
  ```
- Produces (API):
  ```ts
  @Injectable() export class TrackingLinkService {
    /** `v1.<appointmentId>.<expSec>.<base64url HMAC-SHA256(TRACKING_LINK_SECRET, "v1.<id>.<expSec>")>` */
    sign(appointmentId: string, exp: Date): string
    /** Constant-time compare; bad format, bad signature or exp ≤ now → null. */
    verify(token: string, now?: Date): { appointmentId: string } | null
    /** End of the appointment's local day (location timezone) + 7 days. */
    expiryFor(appointmentStartsAt: Date, timezone: string): Date
    /** sign(id, expiryFor(...)) for an appointment of this org; Plan 06 calls it. */
    linkFor(appointmentId: string): Promise<string>
  }
  export async function trackView(db: PrismaService, orgId: string, appointmentId: string): Promise<TrackView>  // reports only when published; no owner name, phone or staff email
  ```
- Routes:
  - `GET /track/:token` (`@Public`) → `200 TrackView`; invalid/expired → `401 LINK_INVALID`; appointment not in this org, `HELD` or `CANCELLED` before check-in → `404`. Rate limit 120 per IP per minute.
  - `GET /track/:token/stream` (`@Public`) → SSE of `apptChannel`. Same token checks.
  - `GET /track/:token/media/:mediaId` (`@Public`) → `200 MediaUrl`; the media must be `BEFORE`/`AFTER`/`STEP`, `READY`, on a visit of this appointment whose report is published; else 404.
  - `GET /me/appointments/:id/tracking` and `/tracking/stream` (`@CustomerAuth`, own appointment, `assertActiveCustomer`) → same view / stream.
  - `GET /me/pets/:id/history` (`@CustomerAuth`, own pet) → `PetHistory`, newest first, visits `PICKED_UP` or `READY` (reports published) plus in-progress visits without report. Media URLs come from `GET /media/:id/url` (customer may read media of own pets).
  - Already done in Task 3 (review ruling): `MediaAccess.assertMedia` lets customers read visit kinds of their own pet only once the visit's report is published (all of `BEFORE`/`AFTER`/`STEP`; no earlier `BEFORE` exception).

- [ ] **Step 1: Write the failing tests**
  - `tracking-link.service.test.ts`: sign → verify round trip; one changed character in the signature → null; another secret → null; `exp` passed → null; `expiryFor(2026-03-07 15:00 ET)` = 2026-03-14 23:59:59.999 ET-equivalent end-of-day + 7 days across the DST change (assert the UTC instant).
  - `track.int.test.ts`: checked-in visit with steps → view lists steps with display names (`"Staff"` for reception without profile), no `customer` fields in the JSON (assert no key named `phone`, `email`, `name` of the owner); report null until READY, then present with media ids; **Review Focus 5:** token of appointment A + media of appointment B → 404; token of A used on B's id cannot exist (signature) → 401; expired token → 401; stream with A's token receives A's step event and not B's.
  - owner tracking: customer token on own appointment → 200; on another customer's → 404.
  - `history.int.test.ts`: two past visits (one with report) → newest first, report only on the published one; another customer's pet → 404; customer `GET /media/:id/url` for an AFTER of their pet's published report → 200, for an unpublished visit's AFTER → 404.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test -- tracking-link && pnpm --filter @grooming/api test:int -- track history`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): signed tracking links, public tracking page API and stream, owner pet history`.

---

### Task 12: ETA worker and kennel overstay worker

**Files:**
- Create: `apps/api/src/visits/eta.worker.ts`, `apps/api/src/visits/kennel-overstay.worker.ts`
- Modify: `apps/api/src/visits/visits.module.ts`
- Test: `apps/api/test/integration/visits/workers.int.test.ts`
- Docs: `docs/api/visits.md` (Workers), `docs/development/` (intervals)

**Interfaces:**
- Consumes: Task 6 `storeEta`, `visitEnvelope`; Task 7 `maybeQueueEtaNotice`; `ownerPageEtaChanged`; Task 5 `RealtimeService`.
- Produces:
  ```ts
  export const KENNEL_OVERSTAY_EXTEND_MIN = 15;
  @Injectable() export class EtaWorker {   // ETA_WORKER_INTERVAL_MS, advisory lock hashtext('eta-worker')
    /** Every org's visits RECEIVED/IN_PROGRESS: storeEta + maybeQueueEtaNotice (org settings threshold) in one transaction per visit;
     *  after commit publish a `visit` event when ownerPageEtaChanged(prev, eta). Returns { visits, published, notices }. */
    runOnce(now?: Date): Promise<{ visits: number; published: number; notices: number }>
  }
  @Injectable() export class KennelOverstayWorker {   // KENNEL_OVERSTAY_INTERVAL_MS, advisory lock hashtext('kennel-overstay')
    /** READY visits with a KENNEL segment ending before now + 15 min: one `$transaction` per visit, set ends_at = block_ends_at = now + 15 min.
     *  23P01 → no write, kennel_conflict_at = now on this visit and on the visit owning the colliding segment, publish `kennel_conflict` for both.
     *  A later successful extension clears kennel_conflict_at. Returns { extended, conflicts }. */
    runOnce(now?: Date): Promise<{ extended: number; conflicts: number }>
  }
  ```
- Each worker: `onApplicationBootstrap` starts an unref'd interval when > 0; `tick()` skips while running, logs and never throws (as `HoldSweeper`). Settings per org come from that org's oldest location (`LocationSettingsSchema.parse`; an invalid row is logged and the org skipped).

- [ ] **Step 1: Write the failing tests**
  - ETA: an `IN_PROGRESS` BATH started 50 min ago with a 30-min plan → `runOnce` → `eta_at` moves to ≥ now + 5 min + GROOM duration, a `visit` event is published; running again with no change → `published: 0`; a 40-min slip past the baseline → one `visit.eta_changed` row; a `READY` visit is untouched.
  - two workers' `runOnce` at the same time (two app instances or two calls in `Promise.all`) → only one does work (the other returns zeros), no duplicate outbox rows.
  - overstay: READY pet whose kennel ends in 5 min → extended to now + 15 min; a kennel booked by another appointment starting in 10 min → no extension, both visits get `kennel_conflict_at`, two `kennel_conflict` events; after the other booking is cancelled → the next run extends this kennel and clears this visit's `kennel_conflict_at` (the other visit's flag clears at its own next extension or check-in); the board (`GET /staff/board`) shows `kennelConflict: true` while flagged.
  - a `PICKED_UP` visit's kennel is never extended.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- workers`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `feat(api): ETA recompute worker and kennel overstay worker`.

---

### Task 13: Seed past visits, docs sweep, handoff

**Files:**
- Modify: `apps/api/prisma/seed.ts` (+ its seed test `apps/api/test/integration/seed.int.test.ts`)
- Modify: `docs/api/README.md`, `docs/README.md`, `docs/superpowers/plans/2026-11-18-mvp/README.md` (Plan 05 status), `docs/handoff.md`
- Docs check: `docs/api/media.md`, `visits.md`, `tracking.md` each start with a short index and match the routes in code (`GET /v1/openapi.json` paths under `/media`, `/staff/visits`, `/staff/board`, `/staff/segments`, `/track`, `/me/appointments/:id/tracking`, `/me/pets/:id/history`)

**Interfaces:**
- Seed adds, for two sample owners' pets: three past `COMPLETED` appointments (last 8 weeks) with `PICKED_UP` visits, full `DONE` steps performed by the seeded bathers/groomers, one or two observations, a published report (summary, recommendations, `nextVisitWeeks`) and a payment record. No media rows (no objects in storage at seed time). Idempotent like the existing seed (re-running adds nothing).

- [ ] **Step 1: Write the failing test** in `seed.int.test.ts`: after seeding, at least 3 `visit_report` rows with `published_at`, every seeded `PICKED_UP` visit has steps sorted 0..n with `validateSteps` passing (map rows to `Step` and call it), and a second seed run leaves the counts unchanged.
- [ ] **Step 2: Run** `pnpm --filter @grooming/api test:int -- seed`. Expected: FAIL.
- [ ] **Step 3: Implement the seed;** update the docs and handoff (Plan 05 done, carry-overs to 06/07/08/09 including: kennel sharing, automatic re-planning on size change, per-pet cancel and the EMPLOYEE pet-scope revisit, `visit.*` outbox rows for Plan 06, tracking `linkFor` for Plan 06 messages, fetch-based SSE in Plans 07/08).
- [ ] **Step 4: Run every check.** Expected: exit 0.
- [ ] **Step 5: Commit** `chore: seed past visits with reports; Plan 05 docs and handoff`.

---

## After the last task

1. Two independent reviewer-opus final branch reviews (fresh context each, no shared conclusions).
2. One fix wave (implementer per finding), scoped re-review.
3. Update `docs/handoff.md`, push, open the PR, merge to `main` after the reviews pass.
