import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { LocationSettingsSchema } from "@grooming/contracts";
import { todayIn, utcToWall } from "@grooming/datetime";
import { ownerPageEtaChanged } from "@grooming/tracking";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { maybeQueueEtaNotice } from "./report-publish.js";
import { visitEnvelope } from "./visit-events.js";
import { storeEta } from "./visit-view.js";

/** How long one run may hold its advisory-lock transaction open. */
export const WORKER_RUN_TIMEOUT_MS = 120_000;
/**
 * A run stops taking new visits this long before its lock transaction times out
 * (Prisma would roll it back and release the advisory lock while work went on);
 * the next tick picks up the rest.
 */
export const WORKER_DEADLINE_MARGIN_MS = 15_000;

export interface EtaRun {
  visits: number;
  published: number;
  notices: number;
}

const ZERO: EtaRun = { visits: 0, published: 0, notices: 0 };

/**
 * Recomputes the ETA of every organization's RECEIVED/IN_PROGRESS visit whose
 * appointment's local day (location timezone) is today, every
 * `ETA_WORKER_INTERVAL_MS` (0 = never starts; tests call `runOnce`), so a
 * running step that overruns its plan moves the ETA without a staff write.
 * One run at a time across app instances: `runOnce` holds
 * `pg_try_advisory_xact_lock(hashtext('eta-worker'))` in an outer transaction
 * for the whole run and returns zeros when another instance holds it.
 */
@Injectable()
export class EtaWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(EtaWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  onApplicationBootstrap(): void {
    const ms = this.env.ETA_WORKER_INTERVAL_MS;
    if (ms <= 0) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Per visit, in its own transaction: lock the `pet_visit` row, skip it if no
   * longer RECEIVED/IN_PROGRESS, `storeEta`, then `maybeQueueEtaNotice` with
   * the organization's `etaNotifyThresholdMin` (settings of its oldest
   * location; invalid settings → logged, organization skipped). After commit a
   * realtime `visit` event when `ownerPageEtaChanged(prev, eta)`. A failing
   * visit is logged and the run goes on.
   */
  async runOnce(now: Date = new Date()): Promise<EtaRun> {
    return this.prisma.$transaction(
      async (lockTx) => {
        const rows = await lockTx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('eta-worker')) AS locked`;
        if (rows[0]?.locked !== true) return { ...ZERO };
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
      if (r.published > 0 || r.notices > 0) this.logger.log(`ETA run: ${r.visits} visit(s), ${r.published} published, ${r.notices} notice(s)`);
    } catch (err) {
      this.logger.error("ETA run failed", (err as Error).stack);
    } finally {
      this.running = false;
    }
  }

  /** `deadline` (epoch ms): past it, no further visit is started and the partial counts are returned. */
  private async work(now: Date, deadline: number): Promise<EtaRun> {
    const out = { ...ZERO };
    const visits = await this.prisma.petVisit.findMany({
      where: { status: { in: ["RECEIVED", "IN_PROGRESS"] } },
      orderBy: [{ organizationId: "asc" }, { id: "asc" }],
      select: {
        id: true,
        organizationId: true,
        appointment: {
          select: {
            bookingMode: true,
            dropOffAt: true,
            location: { select: { timezone: true } },
            segments: { select: { stage: true, startsAt: true, occupies: true } },
          },
        },
      },
    });
    const thresholds = new Map<string, number | null>();
    for (const v of visits) {
      // Only visits of appointments on today's local day: a visit left RECEIVED/IN_PROGRESS on an
      // earlier day is abandoned, and recomputing it would queue an owner notice every run.
      const tz = v.appointment.location.timezone;
      const startsAt = appointmentStartsAt(v.appointment, v.appointment.segments);
      if (startsAt === null || utcToWall(startsAt.getTime(), tz).date !== todayIn(tz, now.getTime())) continue;
      if (Date.now() > deadline) {
        this.logger.warn(`ETA run: deadline reached; the next run picks up the remaining visits`);
        break;
      }
      if (!thresholds.has(v.organizationId)) thresholds.set(v.organizationId, await this.threshold(v.organizationId));
      const thresholdMin = thresholds.get(v.organizationId);
      if (thresholdMin === null || thresholdMin === undefined) continue;
      let result: { eta: Date; prev: Date | null; notice: boolean } | null;
      try {
        result = await this.prisma.$transaction(async (tx) => {
          const locked = await tx.$queryRaw<{ status: string }[]>`
            SELECT status::text AS status FROM pet_visit WHERE id = ${v.id}::uuid AND organization_id = ${v.organizationId}::uuid FOR UPDATE`;
          const status = locked[0]?.status;
          if (status !== "RECEIVED" && status !== "IN_PROGRESS") return null;
          const { eta, prev } = await storeEta(tx, v.id, now);
          const notice = await maybeQueueEtaNotice(tx, v.organizationId, v.id, eta, prev, now, thresholdMin);
          return { eta, prev, notice };
        });
      } catch (err) {
        this.logger.error(`ETA recompute failed for visit ${v.id}`, (err as Error).stack);
        continue;
      }
      if (result === null) continue;
      out.visits += 1;
      if (result.notice) out.notices += 1;
      if (!ownerPageEtaChanged(result.prev?.getTime() ?? null, result.eta.getTime())) continue;
      try {
        await this.realtime.publish(await visitEnvelope(this.prisma, v.id, "visit"));
        out.published += 1;
      } catch (err) {
        // The ETA is committed; a lost live update is recovered by the clients' polling.
        this.logger.error(`ETA realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  /** `etaNotifyThresholdMin` of the organization's oldest location, or null (logged) when its settings are invalid or it has none. */
  private async threshold(orgId: string): Promise<number | null> {
    const loc = await this.prisma.location.findFirst({
      where: { organizationId: orgId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, settings: true },
    });
    if (!loc) {
      this.logger.error(`ETA run: organization ${orgId} has no location; skipped`);
      return null;
    }
    const parsed = LocationSettingsSchema.safeParse(loc.settings);
    if (!parsed.success) {
      this.logger.error(`ETA run: invalid settings on location ${loc.id}; organization ${orgId} skipped`);
      return null;
    }
    return parsed.data.etaNotifyThresholdMin;
  }
}
