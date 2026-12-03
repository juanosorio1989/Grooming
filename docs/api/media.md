# Media (photos and vaccine cards)

Paths under `/v1`. Contracts: `packages/contracts/src/media.ts`. Code: `apps/api/src/media/`.

Index: [Flow](#flow), [Who may call](#who-may-call), [`complete` checks](#complete-checks), [Attaching](#attaching-to-a-pet-or-a-vaccine), [Deleting visit photos](#deleting-visit-photos-delete-staffmediaid), [Purge worker](#purge-worker), [Idempotency](#idempotency-clientref), [Rate limits](#rate-limits).

Files go straight from the client to S3 (SeaweedFS locally, R2 in production) through presigned
URLs; the API never proxies bytes and never hands out a public URL. One private bucket
(`S3_BUCKET`, default `pet-media`). Keys hold ids only:

- staging key `uploads/{orgId}/{mediaId}`: the only key that ever gets a presigned PUT (top-level
  prefix, so one bucket lifecycle rule can expire leftovers of every organization);
- final key `org/{orgId}/pets/{petId}/{mediaId}` (`media.object_key`): written only by `complete`
  (server-side copy), the only key that gets a presigned GET.

`MediaView`: `id, kind, status (PENDING|READY), contentType, bytes, petId, visitId, createdAt`.
`bytes` is null until `READY`.

Kinds: `PET_PHOTO`, `VACCINE_CARD` (pet only, no `visitId`); `BEFORE`, `AFTER`, `STEP` (need `visitId`).
Types: `image/jpeg`, `image/png`, `image/webp`, `image/heic`. Size: 1 … 10 485 760 bytes.

## Flow

1. `POST /media/uploads` `{ kind, petId, visitId?, contentType, bytes, clientRef? }` →
   `201 { media, uploadUrl, uploadHeaders, expiresAt }`. The row is `PENDING`.
2. Client `PUT uploadUrl` (the staging key) with `uploadHeaders` (`Content-Type`) and the file as
   body, within 300 s. `Content-Type` and `Content-Length` are signed: a different type or size is
   refused by S3.
3. `POST /media/:id/complete` → `200 MediaView` (`READY`). The server copies the staging object to
   the final key and checks the copy, so bytes PUT again through a still-valid URL after `complete`
   never reach what `url` serves.
4. `GET /media/:id/url` → `200 { url, expiresAt }`, a presigned GET valid 600 s.

## Who may call

Every route needs a token (customer or any staff role); none is `401`. A token of another
organization is `401`; a deleted customer's token is `401`. One check, `MediaAccess.assertMedia`,
serves create, complete and url; every miss is `404`. The pet must be live (not soft-deleted) in
the organization for everyone, so a pet deleted after `READY` hides its media.

- Customer: own pets. `PET_PHOTO`/`VACCINE_CARD` any time; `BEFORE`/`AFTER`/`STEP` only for `url`,
  and only once the visit's report is published (`pet_visit.report_published_at`); photos belong
  to the report card, the live timeline shows none.
- OWNER, RECEPTION: any pet of the organization; visit kinds need the visit in the organization.
- EMPLOYEE:
  - `PET_PHOTO`/`VACCINE_CARD`: the pet scope, `PetAccessService.employeeCanSee` (a segment of
    theirs today, see [Pets](pets.md));
  - `BEFORE`/`AFTER`/`STEP`: the visit scope, `employeeVisitWhere` in
    `apps/api/src/visits/employee-visit-scope.ts` (a segment of theirs on the visit, visit not
    `CANCELLED`/`NO_SHOW`, any day, so a late offline sync still lands);
  - `url`: either scope.

| Route | Rule |
|---|---|
| `POST /media/uploads` | Customer: `PET_PHOTO`/`VACCINE_CARD` only (other kinds `403`), own pets. Staff: any kind, per the scopes above (else `404`). Visit kinds: the visit must also belong to `petId` and be in an allowed status, else `400 MEDIA_INVALID`. |
| `POST /media/:id/complete` | Uploader only (same actor type and id), and `assertMedia` still allows it; else `404`. The status window is not re-checked. |
| `GET /media/:id/url` | `assertMedia` read rules above. Unknown, other organization or `PENDING` → `404`. |

Visit statuses per kind: `BEFORE` in `BOOKED`, `RECEIVED`, `IN_PROGRESS` (reception can take it
before marking Received); `AFTER` and `STEP` in `RECEIVED`, `IN_PROGRESS`, `READY`.

## `complete` checks

The uploader check and `assertMedia` run first, on an unlocked read (already `READY` → `200`
unchanged). Then one transaction locks the media row (`SELECT … FOR UPDATE`) and re-reads its
status, so concurrent completes run one after the other: the second sees `READY` (`200`,
unchanged) or, after a rejection, no row (`404`); none deletes a `READY` object. The transaction
uses only its own connection, so concurrent completes cannot exhaust the pool. In order:

1. The staging object exists, else `400 MEDIA_INVALID` detail `upload not found`; the row stays
   `PENDING` so the client may PUT again (the purge worker drops `PENDING` rows and both keys after
   24 h, see [Purge worker](#purge-worker)).
2. Staging size ≤ 10 MiB and equal to the declared `bytes`, else detail `size` (nothing is copied).
3. Server-side copy staging → final key. Checks 4–6 read the final object only.
4. Final size ≤ 10 MiB and equal to the declared `bytes` (the staging object may have been
   replaced between 1 and 3), else detail `size`.
5. Magic bytes match the declared type (JPEG `FF D8 FF`, PNG signature, WebP `RIFF…WEBP`, HEIC
   `ftyp` brand `heic`/`heix`/`mif1`), else detail `type`.
6. No location metadata: no tag in an EXIF GPS IFD (JPEG, HEIC, PNG `eXIf`, WebP `EXIF`) and no
   `GPSLatitude`/`GPSLongitude` in an XMP packet, else detail `gps`. Fails closed: EXIF that exifr
   cannot read (it throws, reports parse errors or finds nothing although an `Exif\0` marker or an
   EXIF chunk is present) counts as GPS. XMP text such as `exif:ExifVersion` is not a marker.
   Clients strip EXIF before upload; this is the server-side re-check.

A failed check 2–6 deletes both objects and the row. Success marks the row `READY` with the
verified size, then drops the staging object (best effort; a leftover is never served). The whole
object is read for checks 5–6 (at most 10 MiB) because WebP and HEIC may store metadata after the
image data.

## Attaching to a pet or a vaccine

`PATCH /me/pets/:id` and `PATCH /staff/pets/:id` take `photoMediaId`: a `READY` `PET_PHOTO` of that
pet. Vaccine create and patch (owner and staff routes) take `cardMediaId`: a `READY` `VACCINE_CARD`
of that pet. Anything else (another pet's media, `PENDING`, the wrong kind, another organization)
is `400 MEDIA_INVALID`. `null` clears the link. Replacing or clearing never deletes the old media
(history). The pet row is locked before the media `FOR SHARE`, the same order as `DELETE /me`.

## Deleting visit photos (`DELETE /staff/media/:id`)

`204`. OWNER and RECEPTION any visit photo of the organization; EMPLOYEE only media they uploaded
(else `403 FORBIDDEN`). Unknown or another organization → `404`. Only `BEFORE`, `AFTER`, `STEP`;
`PET_PHOTO`/`VACCINE_CARD` → `400 VALIDATION_FAILED` (they leave with `DELETE /me` or stay as
history).

Allowed before the visit's report is published and up to 24 h after `report_published_at` (the
same lock as report edits, the shared `isReportEditable` in `apps/api/src/visits/report-lock.ts`); later `409 REPORT_LOCKED`, whatever the visit status. One transaction: visit row `FOR UPDATE`, then the media row `FOR UPDATE`;
observations pointing at it get `media_id = null`; the row is deleted; one outbox
`media.purge { objectKeys }` row (the final key, plus the staging key while `PENDING`); audit
`media.delete` (entity `media`, `before = { id, kind, status, petId, visitId }`). The file itself is
deleted by the worker after commit, so a rolled-back delete never loses a file.

## Purge worker

`MediaPurgeWorker` (`apps/api/src/media/media-purge.worker.ts`) runs every
`MEDIA_PURGE_INTERVAL_MS` (default 60 s, `0` = off) in the `HoldSweeper` pattern. Each of its two
transactions takes `pg_try_advisory_xact_lock(hashtext('media-purge'))`, so one process works per
tick. `runOnce(now?)` returns `{ events, stale }`:

1. Up to 50 unprocessed `media.purge` outbox rows, oldest first (`FOR UPDATE SKIP LOCKED`):
   `deleteMany(payload.objectKeys)`, then `processed_at = now`. Only keys under the row's own
   organization (`org/{orgId}/…`, `uploads/{orgId}/…`, no `..`) are deleted; others are skipped and
   logged. A storage error leaves that row unprocessed, retried next tick. Writers: `DELETE /me`
   (profile media) and `DELETE /staff/media/:id`.
2. Up to 200 `PENDING` media older than 24 h (`MEDIA_STALE_PENDING_MS`, `FOR UPDATE SKIP LOCKED`, so
   an upload being completed is skipped): deletes the final and staging keys, then the rows. A
   storage error rolls the rows back. Staging leftovers of `READY` rows are left to the Plan 09
   `uploads/` lifecycle rule.

## Idempotency (`clientRef`)

`clientRef` (UUID, unique per organization) lets the offline queue retry. The same uploader with
the same body gets `200` and the same media: a fresh PUT URL while `PENDING`, or
`uploadUrl: null, uploadHeaders: {}, expiresAt: null` once `READY`. Another uploader, or a
different `kind`/`petId`/`visitId`/`contentType`/`bytes`, is `409 CONFLICT`. Access checks run on
every request, replays included. A lost insert race on the same `clientRef` answers like a replay.

## Rate limits

New rows only (replays do not count): `media:staff:{staffId}` 60 per hour, `media:customer:{customerId}`
20 per day → `429 RATE_LIMITED`.

## For other modules

`MediaService.assertAttachable(tx, orgId, mediaId, { petId, visitId?, kinds })` (the same check as
the plain function `assertMediaAttachable` in `media-attach.ts`, which `PetsService` calls to avoid a
module cycle): inside the caller's transaction, a `READY` media of the organization with that pet (and visit when given)
and a kind in `kinds`, locked `FOR SHARE`; else `400 MEDIA_INVALID`. Used when a photo is put on
a pet, a vaccine, a step or an observation, so a photo of one pet never lands on another pet's
report card.

`StorageService` is the only S3 user: `presignPut`, `presignGet`, `head`, `readStart`, `copy`,
`deleteMany` (batches of 1000, missing keys ignored). Key helpers: `mediaObjectKey`,
`mediaStagingKey`.

The EMPLOYEE visit scope `employeeVisitWhere(staffId)` (`apps/api/src/visits/employee-visit-scope.ts`)
is the one definition; the visit module reuses it.

## Production versioning

Production (R2) keeps bucket versioning on, so an overwritten or deleted object (a re-PUT staging
upload, a rejected GPS file, deleted media) survives as a noncurrent version until a lifecycle rule
expires it. That rule (noncurrent versions within 1 day) and the bucket CORS for browser PUT/GET
are Plan 09 work (see `docs/handoff.md`, carry-over). A staging upload re-PUT after `complete`
is never served and nothing in the API deletes it; the Plan 09 lifecycle rule expires `uploads/`
objects after 1 day.

## Test fixtures

`apps/api/test/fixtures/media/` holds tiny files generated by `make-fixtures.ts` (run
`pnpm exec tsx test/fixtures/media/make-fixtures.ts` from `apps/api`): `photo.jpg` (no EXIF),
`gps.jpg` (EXIF GPS IFD), `photo.png`, `not-image.txt`. The integration tests upload to the local
SeaweedFS, so `docker compose up -d` must include `s3`.
