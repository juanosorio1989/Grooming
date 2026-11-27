import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { StorageService, mediaStagingKey } from "./storage.service.js";

/** Outbox type whose payload `{ objectKeys: string[] }` lists storage objects to delete. */
export const MEDIA_PURGE_EVENT = "media.purge";
/** A PENDING upload older than this was abandoned: the worker deletes its row and objects. */
export const MEDIA_STALE_PENDING_MS = 24 * 3600_000;

const EVENT_BATCH = 50;
const STALE_BATCH = 200;
/** Each transaction holds its row locks while it calls S3. */
const TX_TIMEOUT_MS = 60_000;

/**
 * Deletes media files that no row needs any more, every `MEDIA_PURGE_INTERVAL_MS`
 * (0 = never starts; tests call `runOnce`). Same pattern as `HoldSweeper`:
 * unref'd timer, one tick at a time, errors logged. Each transaction takes
 * `pg_try_advisory_xact_lock(hashtext('media-purge'))`, so only one process
 * works per tick; the others skip.
 */
@Injectable()
export class MediaPurgeWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MediaPurgeWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.MEDIA_PURGE_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * 1. Up to 50 unprocessed `media.purge` outbox rows (`FOR UPDATE SKIP LOCKED`,
   *    oldest first): `deleteMany(payload.objectKeys)` then `processed_at = now`.
   *    Only keys under the row's own organization (`org/{orgId}/` or
   *    `uploads/{orgId}/`) are deleted; others are skipped and logged. A storage
   *    error leaves that row unprocessed (retried next tick).
   * 2. Up to 200 PENDING media created before `now - MEDIA_STALE_PENDING_MS`
   *    (`FOR UPDATE SKIP LOCKED`, so an upload being completed is skipped):
   *    deletes the final key and the staging key, then the rows. A storage
   *    error rolls the rows back and throws. READY rows' staging leftovers are
   *    left to the Plan 09 `uploads/` lifecycle rule.
   *
   * Returns the events processed and the stale rows deleted.
   */
  async runOnce(now: Date = new Date()): Promise<{ events: number; stale: number }> {
    const events = await this.locked((tx) => this.purgeEvents(tx, now));
    const stale = await this.locked((tx) => this.purgeStale(tx, now));
    return { events, stale };
  }

  /** The interval body: skips while a run is going, logs errors and never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { events, stale } = await this.runOnce();
      if (events > 0 || stale > 0) this.logger.log(`Purged media: ${events} event(s), ${stale} stale upload(s)`);
    } catch (err) {
      this.logger.error("Media purge failed", (err as Error).stack);
    } finally {
      this.running = false;
    }
  }

  /** Runs `fn` in a transaction that holds the worker's advisory lock; 0 when another process holds it. */
  private locked(fn: (tx: Prisma.TransactionClient) => Promise<number>): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('media-purge')) AS ok`;
        if (!lock?.ok) return 0;
        return fn(tx);
      },
      { timeout: TX_TIMEOUT_MS, maxWait: TX_TIMEOUT_MS },
    );
  }

  private async purgeEvents(tx: Prisma.TransactionClient, now: Date): Promise<number> {
    const rows = await tx.$queryRaw<{ id: string; organization_id: string; payload: unknown }[]>`
      SELECT id, organization_id, payload FROM outbox_event
      WHERE type = ${MEDIA_PURGE_EVENT} AND processed_at IS NULL
      ORDER BY created_at, id
      LIMIT ${EVENT_BATCH}
      FOR UPDATE SKIP LOCKED`;
    let done = 0;
    for (const row of rows) {
      const keys = objectKeysOf(row.payload);
      const own = keys.filter((k) => ownsKey(row.organization_id, k));
      if (own.length < keys.length) {
        this.logger.warn(`media.purge ${row.id}: skipped ${keys.length - own.length} key(s) outside its organization`);
      }
      try {
        if (own.length > 0) await this.storage.deleteMany(own);
      } catch (err) {
        this.logger.error(`media.purge ${row.id}: storage delete failed, retrying next tick`, (err as Error).stack);
        continue;
      }
      await tx.outboxEvent.update({ where: { id: row.id }, data: { processedAt: now } });
      done += 1;
    }
    return done;
  }

  private async purgeStale(tx: Prisma.TransactionClient, now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - MEDIA_STALE_PENDING_MS);
    const rows = await tx.$queryRaw<{ id: string; organization_id: string; object_key: string }[]>`
      SELECT id, organization_id, object_key FROM media
      WHERE status = 'PENDING' AND created_at < ${cutoff}
      ORDER BY created_at, id
      LIMIT ${STALE_BATCH}
      FOR UPDATE SKIP LOCKED`;
    if (rows.length === 0) return 0;
    // Objects first, rows after: a storage error throws and rolls the rows back, so nothing is orphaned.
    await this.storage.deleteMany(rows.flatMap((r) => [r.object_key, mediaStagingKey(r.organization_id, r.id)]));
    const ids = rows.map((r) => r.id);
    // PENDING media are never attachable (attach needs READY), so no pet, vaccine or observation points to them;
    // observations are unlinked anyway by the `SetNull` foreign key.
    const deleted = await tx.media.deleteMany({ where: { id: { in: ids }, status: "PENDING" } });
    return deleted.count;
  }
}

/** `payload.objectKeys` as strings; anything malformed yields no keys (the row is then marked processed). */
function objectKeysOf(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const keys = (payload as { objectKeys?: unknown }).objectKeys;
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string" && k.length > 0) : [];
}

/** Keys of this organization only, and no path tricks. */
function ownsKey(orgId: string, key: string): boolean {
  if (key.includes("..")) return false;
  return key.startsWith(`org/${orgId}/`) || key.startsWith(`uploads/${orgId}/`);
}
