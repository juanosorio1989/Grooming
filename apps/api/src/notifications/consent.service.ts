import { Injectable } from "@nestjs/common";
import type { ConsentSource, Prisma } from "@prisma/client";
import { AuditService, type AuditEntry } from "../audit/audit.service.js";
import { PrismaService } from "../prisma/prisma.service.js";

type Db = Prisma.TransactionClient | PrismaService;

/** `applyStop` could not update every customer. The message has counts only (never a phone); `errors` holds the causes. */
export class ApplyStopError extends AggregateError {
  constructor(
    errors: unknown[],
    readonly changed: number,
    readonly total: number,
  ) {
    super(errors, `applyStop: ${errors.length} of ${total} customer(s) failed (${changed} changed)`);
    this.name = "ApplyStopError";
  }
}

/** Who changed the consent, for the `customer.consent` audit row. */
export interface ConsentActor {
  actorType: AuditEntry["actorType"];
  actorId: string | null;
  ip: string | null;
}

/** "Current consent" over rows in `changedAt, id` order: the last SMS row's `granted`, false when none. */
export function latestSmsConsent(rowsAscending: { channel: string; granted: boolean }[]): boolean {
  for (let i = rowsAscending.length - 1; i >= 0; i--) {
    const row = rowsAscending[i]!;
    if (row.channel === "SMS") return row.granted;
  }
  return false;
}

/**
 * SMS consent over the append-only `notification_consent` rows (legal evidence: never
 * updated or deleted). The current value is the latest SMS row's `granted`
 * (`changed_at desc, id desc`), false when there is none.
 */
@Injectable()
export class ConsentService {
  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  /** Latest SMS consent row's `granted`, false when none. */
  async smsConsent(db: Db, orgId: string, customerId: string): Promise<boolean> {
    const row = await db.notificationConsent.findFirst({
      where: { organizationId: orgId, customerId, channel: "SMS" },
      orderBy: [{ changedAt: "desc" }, { id: "desc" }],
      select: { granted: true },
    });
    return row?.granted ?? false;
  }

  /** Many customers at once (views), one query. Every requested id is in the map (false without rows or outside `orgId`). */
  async smsConsentMany(db: Db, orgId: string, customerIds: string[]): Promise<Map<string, boolean>> {
    const unique = [...new Set(customerIds)];
    const out = new Map<string, boolean>(unique.map((id) => [id, false]));
    if (unique.length === 0) return out;
    const rows = await db.$queryRaw<{ customer_id: string; granted: boolean }[]>`
      SELECT DISTINCT ON (customer_id) customer_id::text AS customer_id, granted
      FROM notification_consent
      WHERE organization_id = ${orgId}::uuid AND channel = 'SMS' AND customer_id = ANY(${unique}::uuid[])
      ORDER BY customer_id, changed_at DESC, id DESC`;
    for (const r of rows) out.set(r.customer_id, r.granted);
    return out;
  }

  /**
   * Appends a row only when `granted` differs from the current value. Returns whether it wrote.
   * Locks the customer row `FOR UPDATE` first (the branch lock order starts at the customer),
   * so concurrent calls for one customer run one after the other and each sees the row the
   * previous one wrote. `changedAt` is set after the lock and strictly after the latest row's,
   * so the newest row always sorts last (a DB default would use the transaction start time).
   * Throws when the customer is not in `orgId` (callers check the customer first).
   */
  async setSms(tx: Prisma.TransactionClient, orgId: string, customerId: string, granted: boolean, source: ConsentSource): Promise<boolean> {
    const { latest } = await this.lockCustomer(tx, orgId, customerId);
    if ((latest?.granted ?? false) === granted) return false;
    await this.appendSms(tx, orgId, customerId, granted, source, latest, new Date());
    return true;
  }

  /**
   * The owner opted out (an inbound STOP, or Twilio error 21610 on a send): for every non-deleted
   * customer with `phoneE164`, in every organization, append `granted = false` (`INBOUND_STOP`)
   * plus a `customer.consent` audit row with actor SYSTEM, when the current consent is `true` or
   * when the customer has no SMS consent row at all (opt-out evidence). A customer whose latest
   * row is already `false` is left alone, so a repeated STOP writes nothing.
   *
   * Customers are resolved first, then each one is handled in its own transaction (customer row
   * `FOR UPDATE`, as `setSms`), so no transaction holds more than one customer lock. A failing
   * customer does not stop the others: every customer is tried, then an `ApplyStopError` (counts
   * only, no phone) is thrown when any failed, so a webhook can still answer with an error.
   * `changedAt` = `now`, or 1 ms after the latest row when that is later. Returns the number of
   * customers changed.
   */
  async applyStop(phoneE164: string, now: Date): Promise<number> {
    const customers = await this.prisma.customer.findMany({
      where: { phoneE164, deletedAt: null },
      orderBy: { id: "asc" },
      select: { id: true, organizationId: true },
    });
    let changed = 0;
    const errors: unknown[] = [];
    for (const c of customers) {
      let wrote: boolean;
      try {
        wrote = await this.stopOne(c, now);
      } catch (err) {
        errors.push(err);
        continue;
      }
      if (wrote) changed += 1;
    }
    if (errors.length > 0) throw new ApplyStopError(errors, changed, customers.length);
    return changed;
  }

  /** One customer's opt-out in its own transaction. Returns whether it wrote. */
  private stopOne(c: { id: string; organizationId: string }, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { deleted, latest } = await this.lockCustomer(tx, c.organizationId, c.id);
      if (deleted || latest?.granted === false) return false;
      await this.appendSms(tx, c.organizationId, c.id, false, "INBOUND_STOP", latest, now);
      await this.audit.record(
        {
          orgId: c.organizationId,
          actorType: "SYSTEM",
          actorId: null,
          action: "customer.consent",
          entity: "customer",
          entityId: c.id,
          after: { channel: "SMS", granted: false, source: "INBOUND_STOP" },
          ip: null,
        },
        tx,
      );
      return true;
    });
  }

  /** Locks the customer row `FOR UPDATE` and reads its latest SMS consent row. Throws when the customer is not in `orgId`. */
  private async lockCustomer(
    tx: Prisma.TransactionClient,
    orgId: string,
    customerId: string,
  ): Promise<{ deleted: boolean; latest: { granted: boolean; changedAt: Date } | null }> {
    const locked = await tx.$queryRaw<{ deleted: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS deleted FROM customer WHERE id = ${customerId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
    const row = locked[0];
    if (!row) throw new Error("setSms: customer not found in organization");
    const latest = await tx.notificationConsent.findFirst({
      where: { organizationId: orgId, customerId, channel: "SMS" },
      orderBy: [{ changedAt: "desc" }, { id: "desc" }],
      select: { granted: true, changedAt: true },
    });
    return { deleted: row.deleted, latest };
  }

  /** Appends one SMS row at `at`, or 1 ms after `latest` when that is not earlier, so it always sorts last. */
  private async appendSms(
    tx: Prisma.TransactionClient,
    orgId: string,
    customerId: string,
    granted: boolean,
    source: ConsentSource,
    latest: { changedAt: Date } | null,
    at: Date,
  ): Promise<void> {
    const t = at.getTime();
    const changedAt = new Date(latest && latest.changedAt.getTime() >= t ? latest.changedAt.getTime() + 1 : t);
    await tx.notificationConsent.create({ data: { organizationId: orgId, customerId, channel: "SMS", granted, source, changedAt } });
  }

  /** `setSms`, plus the `customer.consent` audit row (in `tx`) when it wrote. Returns whether it wrote. */
  async captureSms(
    tx: Prisma.TransactionClient,
    orgId: string,
    customerId: string,
    granted: boolean,
    source: ConsentSource,
    by: ConsentActor,
  ): Promise<boolean> {
    const wrote = await this.setSms(tx, orgId, customerId, granted, source);
    if (wrote) {
      await this.audit.record(
        {
          orgId,
          actorType: by.actorType,
          actorId: by.actorId,
          action: "customer.consent",
          entity: "customer",
          entityId: customerId,
          after: { channel: "SMS", granted, source },
          ip: by.ip,
        },
        tx,
      );
    }
    return wrote;
  }
}
