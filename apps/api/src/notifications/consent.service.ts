import { Injectable } from "@nestjs/common";
import type { ConsentSource, Prisma } from "@prisma/client";
import { AuditService, type AuditEntry } from "../audit/audit.service.js";
import type { PrismaService } from "../prisma/prisma.service.js";

type Db = Prisma.TransactionClient | PrismaService;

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
  constructor(private readonly audit: AuditService) {}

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
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM customer WHERE id = ${customerId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw new Error("setSms: customer not found in organization");
    const latest = await tx.notificationConsent.findFirst({
      where: { organizationId: orgId, customerId, channel: "SMS" },
      orderBy: [{ changedAt: "desc" }, { id: "desc" }],
      select: { granted: true, changedAt: true },
    });
    if ((latest?.granted ?? false) === granted) return false;
    const now = Date.now();
    const changedAt = new Date(latest && latest.changedAt.getTime() >= now ? latest.changedAt.getTime() + 1 : now);
    await tx.notificationConsent.create({ data: { organizationId: orgId, customerId, channel: "SMS", granted, source, changedAt } });
    return true;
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
