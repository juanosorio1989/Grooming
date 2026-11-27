import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { MINUTE } from "@grooming/datetime";
import { pgSqlState } from "../common/pg-error.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { WORKER_DEADLINE_MARGIN_MS, WORKER_RUN_TIMEOUT_MS } from "./eta.worker.js";
import { visitEnvelope } from "./visit-events.js";

/** A READY pet's kennel is kept booked until at least now + this many minutes. */
export const KENNEL_OVERSTAY_EXTEND_MIN = 15;

export interface KennelOverstayRun {
  extended: number;
  conflicts: number;
}

type Outcome = { kind: "skipped" } | { kind: "extended" } | { kind: "conflict"; flagged: string[] };

/**
 * Keeps the kennel of a pet that is READY but not yet picked up: every
 * `KENNEL_OVERSTAY_INTERVAL_MS` (0 = never starts; tests call `runOnce`) a
 * READY visit's KENNEL segment ending before now + 15 min is extended to
 * now + 15 min. One run at a time across app instances:
 * `pg_try_advisory_xact_lock(hashtext('kennel-overstay'))` held in an outer
 * transaction for the whole run; zeros when another instance holds it.
 */
@Injectable()
export class KennelOverstayWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(KennelOverstayWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.KENNEL_OVERSTAY_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Per visit, in its own transaction: lock the `pet_visit` row, recheck READY,
   * set `ends_at` = `block_ends_at` = now + 15 min on each of its occupying
   * KENNEL segments ending earlier, clear `kennel_conflict_at`; after commit a
   * realtime `visit` event. A lost overlap (`23P01`) writes no extension: a
   * second transaction locks this visit and the visits owning the colliding
   * segments (id order), sets `kennel_conflict_at` = now on all of them, and
   * after commit publishes a `kennel_conflict` event for each.
   */
  async runOnce(now: Date = new Date()): Promise<KennelOverstayRun> {
    return this.prisma.$transaction(
      async (lockTx) => {
        const rows = await lockTx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('kennel-overstay')) AS locked`;
        if (rows[0]?.locked !== true) return { extended: 0, conflicts: 0 };
        return this.work(now, Date.now() + WORKER_RUN_TIMEOUT_MS - WORKER_DEADLINE_MARGIN_MS);
      },
      { timeout: WORKER_RUN_TIMEOUT_MS },
    );
  }

  /** The interval body: skips while a run is in progress, logs errors and never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.runOnce();
      if (r.extended > 0 || r.conflicts > 0) this.logger.log(`Kennel overstay: ${r.extended} extended, ${r.conflicts} conflict(s)`);
    } catch (err) {
      this.logger.error("Kennel overstay run failed", (err as Error).stack);
    } finally {
      this.running = false;
    }
  }

  /** `deadline` (epoch ms): past it, no further visit is started and the partial counts are returned. */
  private async work(now: Date, deadline: number): Promise<KennelOverstayRun> {
    const out: KennelOverstayRun = { extended: 0, conflicts: 0 };
    const until = new Date(now.getTime() + KENNEL_OVERSTAY_EXTEND_MIN * MINUTE);
    const visits = await this.prisma.petVisit.findMany({
      where: { status: "READY", segments: { some: { stage: "KENNEL", occupies: true, endsAt: { lt: until } } } },
      orderBy: { id: "asc" },
      select: { id: true, organizationId: true },
    });
    for (const v of visits) {
      if (Date.now() > deadline) {
        this.logger.warn(`Kennel overstay run: deadline reached; the next run picks up the remaining visits`);
        break;
      }
      let outcome: Outcome;
      try {
        outcome = await this.extend(v.id, v.organizationId, until);
      } catch (err) {
        if (pgSqlState(err) !== "23P01") {
          this.logger.error(`Kennel extension failed for visit ${v.id}`, (err as Error).stack);
          continue;
        }
        try {
          outcome = await this.flagConflict(v.id, v.organizationId, until, now);
        } catch (flagErr) {
          this.logger.error(`Kennel conflict flag failed for visit ${v.id}`, (flagErr as Error).stack);
          continue;
        }
      }
      if (outcome.kind === "skipped") continue;
      if (outcome.kind === "extended") {
        out.extended += 1;
        await this.publish(v.id, "visit");
      } else {
        out.conflicts += 1;
        for (const id of outcome.flagged) await this.publish(id, "kennel_conflict");
      }
    }
    return out;
  }

  /** The extension transaction; throws the `23P01` of a kennel booked by someone else in the way. */
  private extend(visitId: string, orgId: string, until: Date): Promise<Outcome> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM pet_visit WHERE id = ${visitId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
      if (locked[0]?.status !== "READY") return { kind: "skipped" };
      const kennels = await tx.appointmentSegment.findMany({
        where: { petVisitId: visitId, organizationId: orgId, stage: "KENNEL", occupies: true, endsAt: { lt: until } },
        select: { id: true, startsAt: true },
      });
      if (kennels.length === 0) return { kind: "skipped" };
      for (const k of kennels) {
        // duration_min follows the new length (minutes, rounded as for every kennel segment).
        const durationMin = Math.round((until.getTime() - k.startsAt.getTime()) / MINUTE);
        await tx.appointmentSegment.update({ where: { id: k.id }, data: { endsAt: until, blockEndsAt: until, durationMin } });
      }
      await tx.petVisit.update({ where: { id: visitId }, data: { kennelConflictAt: null } });
      return { kind: "extended" };
    });
  }

  /**
   * After a lost extension: lock this visit (still READY, else skipped), find
   * the visits owning occupying segments on the same kennel that overlap
   * [kennel start, until), lock those in id order and flag them all. Skipped
   * when the collision is gone (the next run extends).
   */
  private flagConflict(visitId: string, orgId: string, until: Date, now: Date): Promise<Outcome> {
    return this.prisma.$transaction(async (tx) => {
      const self = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM pet_visit WHERE id = ${visitId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
      if (self[0]?.status !== "READY") return { kind: "skipped" };
      const colliding = await tx.$queryRaw<{ pet_visit_id: string }[]>`
        SELECT DISTINCT o.pet_visit_id::text AS pet_visit_id
        FROM appointment_segment k
        JOIN appointment_segment o
          ON o.resource_id = k.resource_id
         AND o.organization_id = k.organization_id
         AND o.occupies
         AND o.pet_visit_id <> k.pet_visit_id
         AND tstzrange(o.starts_at, o.block_ends_at, '[)') && tstzrange(k.starts_at, ${until}::timestamptz, '[)')
        WHERE k.pet_visit_id = ${visitId}::uuid
          AND k.organization_id = ${orgId}::uuid
          AND k.stage = 'KENNEL'
          AND k.occupies
          AND k.resource_id IS NOT NULL
          AND k.ends_at < ${until}::timestamptz
        ORDER BY 1`;
      if (colliding.length === 0) return { kind: "skipped" };
      const others = colliding.map((c) => c.pet_visit_id);
      await tx.$queryRaw`SELECT id FROM pet_visit WHERE id = ANY(${others}::uuid[]) AND organization_id = ${orgId}::uuid ORDER BY id FOR UPDATE`;
      const ids = [visitId, ...others];
      await tx.petVisit.updateMany({ where: { id: { in: ids }, organizationId: orgId }, data: { kennelConflictAt: now } });
      return { kind: "conflict", flagged: ids };
    });
  }

  private async publish(visitId: string, type: "visit" | "kennel_conflict"): Promise<void> {
    try {
      await this.realtime.publish(await visitEnvelope(this.prisma, visitId, type));
    } catch (err) {
      // The write is committed; a lost live update is recovered by the clients' polling.
      this.logger.error(`kennel overstay realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
