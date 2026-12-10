# Development

```bash
nvm use                 # Node 22
pnpm install
pnpm --filter @grooming/api secrets:gen  # creates and fills .env
docker compose up -d
pnpm turbo run lint typecheck test
pnpm --filter @grooming/api db:deploy
pnpm --filter @grooming/api db:seed
pnpm --filter @grooming/api db:drift   # schema vs migrations drift check (needs DATABASE_URL_TEST)
pnpm --filter @grooming/api test:int
```

`secrets:gen` copies `.env.example` to `.env` when `.env` is missing, then
fills every empty `JWT_PRIVATE_KEY_B64`, `DATA_ENCRYPTION_KEY`,
`TRACKING_LINK_SECRET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.
Rotating `TRACKING_LINK_SECRET` invalidates every public tracking link. The S3 keys are alphanumeric
only, because the SeaweedFS identity JSON is built by an unquoted heredoc. It
never overwrites a value that is already set and prints key names only, never
values.

| Service | Host port |
|---|---|
| postgres | 5433 |
| redis | 6380 |
| mailpit SMTP / UI | 1026 / 8026 |
| s3 (SeaweedFS S3 API) | 9010 |

Local object storage is SeaweedFS (`chrislusf/seaweedfs:3.97`), because MinIO
images are no longer published. Production stays Cloudflare R2; the API only
speaks S3. The one-shot `s3-init` creates the private bucket `pet-media`. Bucket
versioning is not enabled by `s3-init` and applies to the production R2 bucket
only. The S3 access key and secret come from `.env` (one source of truth for
compose and the API). Every `docker compose` command fails until
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are filled in `.env`, because the
`:?` interpolation rejects empty values; run `secrets:gen` first. Databases
`grooming` and `grooming_test` (user/password `grooming`, local only).

## Object storage settings

| Variable | Default | Notes |
|---|---|---|
| `S3_ENDPOINT` | unset (AWS default) | must be an `http(s)://` URL; `http://localhost:9010` locally (SeaweedFS); the R2 endpoint in production |
| `S3_REGION` | `auto` | `auto` needs `S3_ENDPOINT` (R2/SeaweedFS); without an endpoint (AWS S3) set a real region, e.g. `us-east-1`, or startup fails |
| `S3_BUCKET` | `pet-media` | created locally by `s3-init` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | required | local values from `secrets:gen` |
| `S3_FORCE_PATH_STYLE` | `true` | SeaweedFS needs path-style URLs; R2 accepts both |

Integration tests (`testEnv`) read the `S3_*` values from `.env`, falling back
to `http://localhost:9010` and bucket `pet-media`, so `docker compose up -d`
(including `s3`) must be running.

Presigned upload and download URLs ([Media](../api/media.md)) are built on
`S3_ENDPOINT`, so the client (phone, browser, test) must reach that host
directly; locally that is `http://localhost:9010`. The media test fixtures
are regenerated with `pnpm exec tsx test/fixtures/media/make-fixtures.ts`
from `apps/api`.

In CI the `integration` job starts SeaweedFS with docker compose before
`test:int`: `docker compose up -d --wait s3`, then `docker compose run --rm
s3-init` to create the bucket. The job `env` sets `S3_ENDPOINT` to
`http://localhost:9010` and fixed throwaway CI keys (not secrets; the server
only lives for the job). `s3-init` runs through `run`, not `up --wait`, because
`--wait` reports a one-shot container that exited (even with code 0) as a failure.

## Background workers

Each worker runs on an unref'd interval; `0` turns it off (tests set all of
them to `0` and call `runOnce` directly). The ETA and kennel overstay workers
take a Postgres advisory lock per run, so with several API instances only one
does the work each interval (see `docs/api/visits.md`, Workers).

| Variable | Default | Worker |
|---|---|---|
| `HOLD_SWEEPER_INTERVAL_MS` | `60000` | releases expired booking holds |
| `ETA_WORKER_INTERVAL_MS` | `300000` | recomputes visit ETAs (RECEIVED/IN_PROGRESS, today's appointments) and queues ETA notices |
| `KENNEL_OVERSTAY_INTERVAL_MS` | `300000` | extends a READY pet's kennel to now + 15 min, flags kennel conflicts |
| `MEDIA_PURGE_INTERVAL_MS` | `60000` | purges deleted and stale pending media |
| `NOTIFY_DISPATCH_INTERVAL_MS` | `10000` | turns outbox events into notification SMS rows |
| `NOTIFY_SEND_INTERVAL_MS` | `10000` | sends queued notification SMS |
| `REMINDER_WORKER_INTERVAL_MS` | `60000` | queues appointment reminders |

Database settings the workers need:

- **Pool size:** the ETA and kennel overstay runs each hold one pooled
  connection for the whole run (the advisory-lock transaction, up to 120 s)
  and take a second one per visit. Keep Prisma's pool at `connection_limit`
  ≥ 10 (a `DATABASE_URL` query parameter) so request traffic is not starved.
- **Idle transaction timeout:** the lock transaction sits idle while the run
  works on other connections. Postgres `idle_in_transaction_session_timeout`
  must be `0` (off, the default) or above 120 s, or Postgres kills the lock
  transaction mid-run. A session-level lock instead is a Plan 09 option.

## What the seed creates

`db:seed` fills the dev database with a demo shop (see `docs/data/README.md`,
Seed): catalog and prices, 6 staff, 4 customers with 6 pets, 3 completed visits
with reports. Staff have no passwords and cannot log in (`can_login` false);
the owner is `owner@demo.dev`; run `create-owner` to set up a real login.

## First owner

After `pnpm --filter @grooming/api db:seed`, create the first OWNER of the
default organization (`DEFAULT_ORG_SLUG`):

```bash
pnpm --filter @grooming/api create-owner --email owner@demo.dev --locale en
```

`owner@demo.dev` is the seeded OWNER, so this resets it (prints `Owner reset`).
Any other email creates an additional OWNER (prints `Owner created`).

It prints `Owner created` (or `Owner reset`, see above) and `Invite link (valid 72 h): ...`. Open the link
to set a password and enroll TOTP. Running it again for the same email prints
`Owner reset`: it clears that OWNER's password, TOTP, recovery codes and
sessions and prints a new link (older links stop working). `--locale` is
optional: a new OWNER defaults to `en`; a reset keeps the stored locale unless
you pass `--locale`. It refuses an email that belongs to a non-owner. The link
is a one-time credential: do not paste it into chats or tickets.

`OTP_CHANNELS` sets the order of channels for customer sign-in codes
(comma-separated `whatsapp`, `sms`; default `sms`). Add `whatsapp` only once the
WhatsApp sender is active in Twilio Verify (see
[owner sign-in](../api/owner-sign-in.md#code-channels)).

With `EMAIL_PROVIDER=console` (development), invite and password reset emails
are not sent; the API logs them (recipient, subject and text with the link).
API docs (Swagger UI): http://localhost:3001/v1/docs
