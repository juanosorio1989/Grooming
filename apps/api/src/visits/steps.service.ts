import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import {
  LocationSettingsSchema,
  type AccessClaims,
  type LocationSettings,
  type StaffVisitView,
  type StepCorrection,
  type StepStage,
  type StepWrite,
} from "@grooming/contracts";
import { MINUTE } from "@grooming/datetime";
import {
  applyStepAction,
  canTransitionVisit,
  effectiveOccurredAt,
  validateSteps,
  type StepAction,
  type StepStatus,
  type TrackingErrorCode,
} from "@grooming/tracking";
import type { Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { pgSqlState } from "../common/pg-error.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { isReportEditable } from "./report-lock.js";
import { maybeQueueEtaNotice, publishReport } from "./report-publish.js";
import { VisitAccess } from "./visit-access.js";
import { visitEnvelope } from "./visit-events.js";
import { staffVisitView, storeEta, toStep } from "./visit-view.js";

/** Upper bound of a corrected step time: now + the same 2 min skew `effectiveOccurredAt` allows. */
const CORRECTION_MAX_SKEW_MS = 2 * MINUTE;

type Touched = { stage: StepStage; status: StepStatus };

const notFound = () => new NotFoundException({ code: "NOT_FOUND" });
const stepError = (code: Exclude<TrackingErrorCode, "INVALID_TIMELINE">) => new ConflictException({ code, message: code });
const fieldError = (path: string, message: string, detail = "Validation failed") =>
  new BadRequestException({ code: "VALIDATION_FAILED", message: detail, errors: [{ path, message }] });
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const same = (a: Date | null, b: number | null): boolean => (a?.getTime() ?? null) === b;

/** What the transaction needs about the visit's appointment, read before it starts. */
interface Context {
  orgId: string;
  checkedInAt: Date | null;
  settings: LocationSettings;
}

/**
 * Step writes from the staff app (START/SKIP/READY, idempotent per
 * `clientRef`) and reception's corrections of recorded step times.
 */
@Injectable()
export class StepsService {
  private readonly logger = new Logger(StepsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly access: VisitAccess,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * `POST /staff/visits/:id/steps`. Outside the transaction: access (404) and
   * the appointment's check-in time and location settings. Transaction: lock
   * the visit; a `visit_write` row with this `clientRef` → the current view,
   * nothing written (409 STEP_CONFLICT when that row is another visit's). Else the visit must be RECEIVED/IN_PROGRESS (409
   * STEP_CONFLICT), the performer is checked, `at` = effectiveOccurredAt
   * bounded below by `checked_in_at`, `applyStepAction` decides (409 with its
   * code), changed steps, visit status, `visit_write`, audits, then the report
   * (READY) or the ETA and its notice. After commit one realtime `visit` event.
   */
  async write(p: AccessClaims, visitId: string, body: StepWrite, ip: string | null): Promise<StaffVisitView> {
    const ctx = await this.context(p, visitId);
    const { orgId, settings } = ctx;
    const occurredAt = body.occurredAt === undefined ? null : Date.parse(body.occurredAt);
    let out: { view: StaffVisitView; touched: Touched | null };
    try {
      out = await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const visit = await this.access.load(p, visitId, { tx, lock: true });
        const replay = await tx.visitWrite.findUnique({ where: { organizationId_clientRef: { organizationId: orgId, clientRef: body.clientRef } } });
        if (replay) {
          // The key was accepted for another visit: never a silent no-op on this one.
          if (replay.petVisitId !== visitId) throw stepError("STEP_CONFLICT");
          return { view: await staffVisitView(tx, visitId), touched: null };
        }
        if (visit.status !== "RECEIVED" && visit.status !== "IN_PROGRESS") throw stepError("STEP_CONFLICT");
        const performedBy = await this.performer(tx, p, orgId, visitId, body.performedBy);

        let at = effectiveOccurredAt(occurredAt, now.getTime());
        if (ctx.checkedInAt) at = Math.max(at, ctx.checkedInAt.getTime());
        const rows = await tx.visitStep.findMany({ where: { petVisitId: visitId, organizationId: orgId }, orderBy: { sort: "asc" } });
        const hasAfterPhoto =
          settings.requireAfterPhoto &&
          (await tx.media.count({ where: { organizationId: orgId, visitId, kind: "AFTER", status: "READY" } })) > 0;
        const action: StepAction = body.action === "READY" ? { type: "READY" } : { type: body.action, stage: body.stage! };
        const result = applyStepAction(rows.map(toStep), action, {
          at,
          performedBy,
          recordedBy: p.sub,
          requireAfterPhoto: settings.requireAfterPhoto,
          hasAfterPhoto,
        });
        if (!result.ok) throw stepError(result.code === "INVALID_TIMELINE" ? "STEP_CONFLICT" : result.code);

        // Persist the steps that changed; the touched step carries the clientRef (and the skip reason).
        const stage: StepStage = action.type === "READY" ? "READY" : action.stage;
        let touchedRow: (typeof rows)[number] | undefined;
        for (const [i, row] of rows.entries()) {
          const next = result.steps[i]!;
          const isTouched = row.stage === stage;
          if (isTouched) touchedRow = row;
          const changed =
            row.status !== next.status ||
            !same(row.startedAt, next.startedAt) ||
            !same(row.finishedAt, next.finishedAt) ||
            row.performedByStaffId !== next.performedBy ||
            row.recordedByStaffId !== next.recordedBy;
          if (!changed && !isTouched) continue;
          await tx.visitStep.update({
            where: { id: row.id },
            data: {
              status: next.status,
              startedAt: next.startedAt === null ? null : new Date(next.startedAt),
              finishedAt: next.finishedAt === null ? null : new Date(next.finishedAt),
              performedByStaffId: next.performedBy,
              recordedByStaffId: next.recordedBy,
              ...(isTouched ? { clientRef: body.clientRef, ...(action.type === "SKIP" ? { skipReason: body.reason! } : {}) } : {}),
            },
          });
        }
        const touchedStep = result.steps.find((s) => s.stage === stage)!;

        if (result.visitStatus !== visit.status) {
          if (!canTransitionVisit(visit.status, result.visitStatus)) throw stepError("STEP_CONFLICT");
          const { count } = await tx.petVisit.updateMany({ where: { id: visitId, status: visit.status }, data: { status: result.visitStatus } });
          if (count === 0) throw stepError("STEP_CONFLICT");
        }
        await tx.visitWrite.create({ data: { organizationId: orgId, clientRef: body.clientRef, petVisitId: visitId } });

        const stepAfter = {
          visitId,
          stage,
          action: body.action,
          status: touchedStep.status,
          startedAt: iso(touchedStep.startedAt === null ? null : new Date(touchedStep.startedAt)),
          finishedAt: iso(touchedStep.finishedAt === null ? null : new Date(touchedStep.finishedAt)),
          performedBy,
          recordedBy: p.sub,
          clientRef: body.clientRef,
        };
        if (performedBy !== p.sub) {
          await this.audit.record(
            { orgId, actorType: "STAFF", actorId: p.sub, action: "visit_step.on_behalf", entity: "visit_step", entityId: touchedRow!.id, after: stepAfter, ip },
            tx,
          );
        }
        if (action.type === "SKIP") {
          await this.audit.record(
            {
              orgId,
              actorType: "STAFF",
              actorId: p.sub,
              action: "visit_step.skip",
              entity: "visit_step",
              entityId: touchedRow!.id,
              before: { status: touchedRow!.status },
              after: { ...stepAfter, reason: body.reason! },
              ip,
            },
            tx,
          );
        }

        if (action.type === "READY") {
          await publishReport(tx, orgId, visitId, new Date(touchedStep.finishedAt!));
        } else {
          const { eta, prev } = await storeEta(tx, visitId, now);
          await maybeQueueEtaNotice(tx, orgId, visitId, eta, prev, now, settings.etaNotifyThresholdMin);
        }
        return { view: await staffVisitView(tx, visitId), touched: { stage, status: touchedStep.status } };
      });
    } catch (err) {
      // The same clientRef committed for another visit in parallel: a lost race, never a 500.
      if (pgSqlState(err) === "23505") throw stepError("STEP_CONFLICT");
      throw err;
    }

    if (out.touched) await this.publish(visitId, out.touched);
    return out.view;
  }

  /**
   * `PATCH /staff/visits/:id/steps/:stage` (OWNER, RECEPTION): corrects a
   * non-PENDING step's times or performer; 409 REPORT_LOCKED once the report
   * lock applies (`isReportEditable`). New times must lie in
   * [checked_in_at, now + 2 min] (400 OUT_OF_RANGE) and the whole timeline
   * must pass `validateSteps` (400 INVALID_TIMELINE). Audits
   * `visit_step.correct`, recomputes the ETA (a corrected READY step also
   * moves `ready_at`), publishes after commit.
   */
  async correct(p: AccessClaims, visitId: string, stage: StepStage, body: StepCorrection, ip: string | null): Promise<StaffVisitView> {
    if (stage === "RECEIVED") throw fieldError("stage", "The RECEIVED step cannot be corrected");
    const ctx = await this.context(p, visitId);
    const { orgId } = ctx;

    const { view, touched } = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const visit = await this.access.load(p, visitId, { tx, lock: true });
      // Corrections follow the report-edit lock: the timeline is part of the published report card.
      if (!isReportEditable(visit.reportPublishedAt, now)) {
        throw new ConflictException({ code: "REPORT_LOCKED", message: "The report is locked; its steps can no longer be corrected" });
      }
      const rows = await tx.visitStep.findMany({ where: { petVisitId: visitId, organizationId: orgId }, orderBy: { sort: "asc" } });
      const idx = rows.findIndex((r) => r.stage === stage);
      const row = rows[idx];
      if (!row) throw notFound();
      if (row.status === "PENDING") throw stepError("STEP_CONFLICT");

      const pick = (v: string | null | undefined, cur: Date | null): Date | null => (v === undefined ? cur : v === null ? null : new Date(v));
      const startedAt = pick(body.startedAt, row.startedAt);
      const finishedAt = pick(body.finishedAt, row.finishedAt);
      const upper = now.getTime() + CORRECTION_MAX_SKEW_MS;
      for (const [key, value] of [
        ["startedAt", body.startedAt],
        ["finishedAt", body.finishedAt],
      ] as const) {
        if (value === undefined || value === null) continue;
        const t = Date.parse(value);
        if ((ctx.checkedInAt && t < ctx.checkedInAt.getTime()) || t > upper) {
          throw fieldError(key, "Must be between the check-in time and now", "OUT_OF_RANGE");
        }
      }
      const performedBy = body.performedBy === undefined ? row.performedByStaffId : await this.namedPerformer(tx, orgId, visitId, body.performedBy);

      const steps = rows.map(toStep);
      steps[idx] = { ...steps[idx]!, startedAt: startedAt?.getTime() ?? null, finishedAt: finishedAt?.getTime() ?? null, performedBy };
      if (validateSteps(steps) !== null) throw fieldError(stage, "The step times do not fit the visit timeline", "INVALID_TIMELINE");

      await tx.visitStep.update({ where: { id: row.id }, data: { startedAt, finishedAt, performedByStaffId: performedBy } });
      if (stage === "READY" && finishedAt) await tx.petVisit.update({ where: { id: visitId }, data: { readyAt: finishedAt } });
      await this.audit.record(
        {
          orgId,
          actorType: "STAFF",
          actorId: p.sub,
          action: "visit_step.correct",
          entity: "visit_step",
          entityId: row.id,
          before: { startedAt: iso(row.startedAt), finishedAt: iso(row.finishedAt), performedBy: row.performedByStaffId },
          after: { visitId, stage, status: row.status, startedAt: iso(startedAt), finishedAt: iso(finishedAt), performedBy },
          ip,
        },
        tx,
      );
      await storeEta(tx, visitId, now);
      return { view: await staffVisitView(tx, visitId), touched: { stage, status: row.status } satisfies Touched };
    });

    await this.publish(visitId, touched);
    return view;
  }

  /** Access (404) plus the appointment's check-in time and location settings, before the transaction. */
  private async context(p: AccessClaims, visitId: string): Promise<Context> {
    const orgId = await this.tenancy.getOrgId();
    const visit = await this.access.load(p, visitId);
    const appt = await this.prisma.appointment.findFirstOrThrow({
      where: { id: visit.appointmentId, organizationId: orgId },
      select: { checkedInAt: true, location: { select: { settings: true } } },
    });
    return { orgId, checkedInAt: appt.checkedInAt, settings: LocationSettingsSchema.parse(appt.location.settings) };
  }

  /** The step's performer: the caller by default; an EMPLOYEE may only name themselves (403). */
  private async performer(tx: Prisma.TransactionClient, p: AccessClaims, orgId: string, visitId: string, named: string | undefined): Promise<string> {
    if (named === undefined || named === p.sub) return p.sub;
    if (p.role === "EMPLOYEE") throw new ForbiddenException({ code: "FORBIDDEN", message: "An employee may only record their own steps" });
    return this.namedPerformer(tx, orgId, visitId, named);
  }

  /** A named performer must be an active staff user of this organization with a segment on the visit (else 400). */
  private async namedPerformer(tx: Prisma.TransactionClient, orgId: string, visitId: string, staffId: string): Promise<string> {
    const found = await tx.appointmentSegment.count({
      where: { organizationId: orgId, petVisitId: visitId, staffUserId: staffId, staffUser: { active: true } },
    });
    if (found === 0) throw fieldError("performedBy", "Must be an active staff member with a segment on this visit");
    return staffId;
  }

  private async publish(visitId: string, step: Touched): Promise<void> {
    try {
      await this.realtime.publish(await visitEnvelope(this.prisma, visitId, "visit", step));
    } catch (err) {
      // The write is committed; a lost live update is recovered by the clients' polling.
      this.logger.error(`step realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
