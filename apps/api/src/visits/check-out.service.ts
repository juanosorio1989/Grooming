import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { AccessClaims, CheckOut, CheckOutResult, PaymentView } from "@grooming/contracts";
import { MINUTE } from "@grooming/datetime";
import { appointmentStatusAfterVisits, canTransitionVisit } from "@grooming/tracking";
import type { Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { pgSqlState } from "../common/pg-error.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { visitEnvelope } from "./visit-events.js";
import { staffVisitView } from "./visit-view.js";

const notFound = () => new NotFoundException({ code: "NOT_FOUND" });
const conflict = (message: string) => new ConflictException({ code: "CONFLICT", message });
const fieldError = (path: string, message: string) =>
  new BadRequestException({ code: "VALIDATION_FAILED", message: "Validation failed", errors: [{ path, message }] });

/** Visits that neither count toward the amount due nor block completion. */
const INACTIVE = new Set(["CANCELLED", "NO_SHOW"]);

type Db = PrismaService | Prisma.TransactionClient;

const paymentSelect = { id: true, amountCents: true, method: true, recordedByStaffId: true, recordedAt: true, clientRef: true } as const;

const paymentView = (r: {
  id: string;
  amountCents: number;
  method: PaymentView["method"];
  recordedByStaffId: string;
  recordedAt: Date;
  clientRef: string | null;
}): PaymentView => ({
  id: r.id,
  amountCents: r.amountCents,
  method: r.method,
  recordedBy: r.recordedByStaffId,
  recordedAt: r.recordedAt.toISOString(),
  clientRef: r.clientRef,
});

/**
 * Check-out (OWNER, RECEPTION): READY pets picked up, their kennels released,
 * and payments recorded (no card data, nothing processed), in one transaction.
 */
@Injectable()
export class CheckOutService {
  private readonly logger = new Logger(CheckOutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * Outside the transaction: duplicate visit ids or payment clientRefs (400), the appointment in this
   * organization and not a hold (404). Transaction: lock the appointment, then
   * its visits in id order. A whole-request replay (every listed visit already
   * PICKED_UP and every listed payment already recorded on this appointment
   * with the same amount and method, at least one listed) → 200 with the
   * current summary, nothing written, no audit, no event. Otherwise the appointment must be IN_SHOP and every listed
   * visit its own and READY (409 CONFLICT, nothing written); a payment
   * `clientRef` already used on another appointment, or here with another
   * amount or method → 409 CONFLICT (same key, same values = replay, skipped).
   * Per pet:
   * PICKED_UP, `picked_up_at`, `picked_up_by_name`, its KENNEL segment ends at
   * `max(now, starts_at + 1 ms)` (never later than it already ended),
   * `kennel_conflict_at` cleared, audit `visit.check_out`. Per new payment: a
   * `payment_record` row and audit `payment.record`. Then
   * `appointmentStatusAfterVisits` (COMPLETED + `completed_at`). After commit
   * one realtime `visit` event per pet.
   */
  async checkOut(p: AccessClaims, appointmentId: string, body: CheckOut, ip: string | null): Promise<CheckOutResult> {
    const orgId = await this.tenancy.getOrgId();
    const visitIds = body.pets.map((x) => x.visitId);
    if (new Set(visitIds).size !== visitIds.length) throw fieldError("pets", "Each visit may be listed once");
    const refs = body.payments.map((x) => x.clientRef);
    if (new Set(refs).size !== refs.length) throw fieldError("payments", "Each clientRef may be listed once");
    await this.findAppointment(orgId, appointmentId);

    let result: CheckOutResult;
    try {
      const out = await this.transact(p, orgId, appointmentId, body, visitIds, ip);
      if (out.replay) return out.result;
      result = out.result;
    } catch (err) {
      // A clientRef committed in parallel by another appointment's check-out (same-appointment retries
      // serialize on the appointment lock and replay): the transaction is gone, answer 409, never 500.
      if (pgSqlState(err) === "23505") throw conflict("A payment clientRef is already used");
      throw err;
    }

    for (const id of visitIds) {
      try {
        await this.realtime.publish(await visitEnvelope(this.prisma, id, "visit"));
      } catch (err) {
        // The check-out is committed; a lost live update is recovered by the clients' polling.
        this.logger.error(`check-out realtime event failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  }

  private transact(
    p: AccessClaims,
    orgId: string,
    appointmentId: string,
    body: CheckOut,
    visitIds: string[],
    ip: string | null,
  ): Promise<{ result: CheckOutResult; replay: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      // Lock order: the appointment row, then its visits in id order.
      await tx.$queryRaw`SELECT id FROM appointment WHERE id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM pet_visit WHERE appointment_id = ${appointmentId}::uuid AND organization_id = ${orgId}::uuid ORDER BY id FOR UPDATE`;
      const row = await tx.appointment.findFirst({
        where: { id: appointmentId, organizationId: orgId },
        select: { status: true, petVisits: { select: { id: true, status: true } } },
      });
      if (!row) throw notFound();
      const statuses = new Map(row.petVisits.map((v) => [v.id, v.status]));
      // Replays: a clientRef this appointment already has (same amount and method) is not recorded again.
      const existing = await tx.paymentRecord.findMany({
        where: { organizationId: orgId, clientRef: { in: body.payments.map((x) => x.clientRef) } },
        select: { clientRef: true, appointmentId: true, amountCents: true, method: true },
      });
      const replayed = new Map(existing.map((e) => [e.clientRef, e]));
      // Whole-request replay (a retried call that already committed, maybe the one that COMPLETED the
      // appointment): every listed pet already PICKED_UP here and every listed payment already recorded
      // here with the same amount and method → the current summary, nothing written, no audit, no event.
      const sameRow = (pay: CheckOut["payments"][number]) => {
        const prev = replayed.get(pay.clientRef);
        return prev !== undefined && prev.appointmentId === appointmentId && prev.amountCents === pay.amountCents && prev.method === pay.method;
      };
      if (
        visitIds.length + body.payments.length > 0 &&
        visitIds.every((id) => statuses.get(id) === "PICKED_UP") &&
        body.payments.every(sameRow)
      ) {
        return { result: await this.summary(tx, orgId, appointmentId, row.status), replay: true };
      }
      if (row.status !== "IN_SHOP") throw conflict("The appointment is not in the shop");
      for (const id of visitIds) {
        const status = statuses.get(id);
        if (status === undefined) throw conflict("A visit is not part of this appointment");
        if (!canTransitionVisit(status, "PICKED_UP")) throw conflict("A visit is not ready for pickup");
      }
      for (const pay of body.payments) {
        const prev = replayed.get(pay.clientRef);
        if (!prev) continue;
        if (prev.appointmentId !== appointmentId) throw conflict("A payment clientRef is already used on another appointment");
        if (prev.amountCents !== pay.amountCents || prev.method !== pay.method) throw conflict("A payment clientRef was recorded with another amount or method");
      }

      for (const pet of body.pets) {
        await this.pickUp(tx, { orgId, appointmentId, actor: p, ip, now }, pet.visitId, pet.pickedUpByName);
        statuses.set(pet.visitId, "PICKED_UP");
      }

      for (const pay of body.payments) {
        if (replayed.has(pay.clientRef)) continue;
        const rec = await tx.paymentRecord.create({
          data: {
            organizationId: orgId,
            appointmentId,
            amountCents: pay.amountCents,
            method: pay.method,
            recordedByStaffId: p.sub,
            recordedAt: now,
            clientRef: pay.clientRef,
          },
        });
        await this.audit.record(
          {
            orgId,
            actorType: "STAFF",
            actorId: p.sub,
            action: "payment.record",
            entity: "payment_record",
            entityId: rec.id,
            after: { appointmentId, amountCents: pay.amountCents, method: pay.method, recordedAt: now.toISOString(), clientRef: pay.clientRef },
            ip,
          },
          tx,
        );
      }

      const next = appointmentStatusAfterVisits(row.status, [...statuses.values()]);
      if (next !== row.status) {
        await tx.appointment.update({ where: { id: appointmentId }, data: { status: next, ...(next === "COMPLETED" ? { completedAt: now } : {}) } });
      }
      return { result: await this.summary(tx, orgId, appointmentId, next), replay: false };
    });
  }

  /** The appointment's payments, oldest first (OWNER, RECEPTION). Another organization's, unknown, or a hold → 404. */
  async listPayments(appointmentId: string): Promise<PaymentView[]> {
    const orgId = await this.tenancy.getOrgId();
    await this.findAppointment(orgId, appointmentId);
    return this.paymentsOf(this.prisma, orgId, appointmentId);
  }

  private async findAppointment(orgId: string, appointmentId: string): Promise<void> {
    const appt = await this.prisma.appointment.findFirst({
      where: { id: appointmentId, organizationId: orgId, status: { not: "HELD" }, holdExpiresAt: null },
      select: { id: true },
    });
    if (!appt) throw notFound();
  }

  private async paymentsOf(db: Db, orgId: string, appointmentId: string): Promise<PaymentView[]> {
    const rows = await db.paymentRecord.findMany({
      where: { organizationId: orgId, appointmentId },
      orderBy: [{ recordedAt: "asc" }, { id: "asc" }],
      select: paymentSelect,
    });
    return rows.map(paymentView);
  }

  /** One pet's pickup inside the transaction; the visit row is already locked and READY. */
  private async pickUp(
    tx: Prisma.TransactionClient,
    ctx: { orgId: string; appointmentId: string; actor: AccessClaims; ip: string | null; now: Date },
    visitId: string,
    pickedUpByName: string,
  ): Promise<void> {
    const { orgId, now } = ctx;
    const { count } = await tx.petVisit.updateMany({
      where: { id: visitId, organizationId: orgId, status: "READY" },
      data: { status: "PICKED_UP", pickedUpAt: now, pickedUpByName, kennelConflictAt: null },
    });
    if (count === 0) throw conflict("A visit is not ready for pickup");

    // Release the kennel: end it now (after its start, to keep segment_time_order), never later than it already ends,
    // so an overstayed kennel whose next booking starts right after it is not pushed into that booking.
    const kennels = await tx.appointmentSegment.findMany({
      where: { petVisitId: visitId, organizationId: orgId, stage: "KENNEL" },
      select: { id: true, resourceId: true, startsAt: true, endsAt: true },
    });
    const released: { segmentId: string; resourceId: string | null; endsAt: string }[] = [];
    for (const k of kennels) {
      const end = Math.min(k.endsAt.getTime(), Math.max(now.getTime(), k.startsAt.getTime() + 1));
      // duration_min follows the new length (minutes, rounded as for every kennel segment).
      await tx.appointmentSegment.update({
        where: { id: k.id },
        data: { endsAt: new Date(end), blockEndsAt: new Date(end), durationMin: Math.round((end - k.startsAt.getTime()) / MINUTE) },
      });
      released.push({ segmentId: k.id, resourceId: k.resourceId, endsAt: new Date(end).toISOString() });
    }

    await this.audit.record(
      {
        orgId,
        actorType: "STAFF",
        actorId: ctx.actor.sub,
        action: "visit.check_out",
        entity: "pet_visit",
        entityId: visitId,
        before: { status: "READY" },
        after: {
          appointmentId: ctx.appointmentId,
          status: "PICKED_UP",
          pickedUpAt: now.toISOString(),
          pickedUpByNameLength: pickedUpByName.length,
          kennels: released,
        },
        ip: ctx.ip,
      },
      tx,
    );
  }

  /** The appointment after the writes: every visit by position, every payment, the totals. */
  private async summary(tx: Prisma.TransactionClient, orgId: string, appointmentId: string, status: CheckOutResult["appointmentStatus"]): Promise<CheckOutResult> {
    const visits = await tx.petVisit.findMany({
      where: { appointmentId, organizationId: orgId },
      orderBy: [{ position: "asc" }, { id: "asc" }],
      select: { id: true, status: true, priceCentsQuoted: true, priceCentsFinal: true },
    });
    const views = [];
    for (const v of visits) views.push(await staffVisitView(tx, v.id));
    const payments = await this.paymentsOf(tx, orgId, appointmentId);
    const totalDueCents = visits.filter((v) => !INACTIVE.has(v.status)).reduce((sum, v) => sum + (v.priceCentsFinal ?? v.priceCentsQuoted), 0);
    const totalPaidCents = payments.reduce((sum, x) => sum + x.amountCents, 0);
    return { appointmentStatus: status, visits: views, payments, totalDueCents, totalPaidCents };
  }
}
