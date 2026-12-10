import { ConflictException, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Prisma, type Customer } from "@prisma/client";
import type {
  AccessClaims,
  CustomerCreate,
  CustomerPatch,
  CustomerQuery,
  CustomerView,
  IdentityView,
  Locale,
  MePatch,
  MeView,
  StaffCustomerView,
} from "@grooming/contracts";
import { AuditService } from "../audit/audit.service.js";
import { Encryptor } from "../auth/crypto/encryption.js";
import { ConsentService } from "../notifications/consent.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { assertActiveCustomer } from "./active-customer.js";

const DAY_MS = 86_400_000;
const MAX_RESULTS = 50;

/** The profile fields of `CustomerView`; the consent value comes from `ConsentService`. */
function profileView(c: Customer): Omit<CustomerView, "smsConsent"> {
  return {
    id: c.id,
    name: c.name,
    phone: c.phoneE164,
    email: c.email,
    locale: c.locale as Locale,
    emergencyPhone: c.emergencyPhoneE164,
    createdAt: c.createdAt.toISOString(),
  };
}

function toView(c: Customer, smsConsent: boolean): CustomerView {
  return { ...profileView(c), smsConsent };
}

/**
 * Keys of `auditShape` that identify the person. `DELETE /me` strips exactly these
 * from the customer's audit rows; keep the list in sync with `profileView`.
 */
export const CUSTOMER_AUDIT_PII_KEYS = ["name", "phone", "email", "emergencyPhone"] as const;

/**
 * Audit snapshot: never contains the notes text, nor the consent value (consent changes
 * have their own `customer.consent` audit rows).
 */
function auditShape(c: Customer) {
  return { ...profileView(c), hasPrivateNotes: c.privateNotesEnc !== null };
}

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly encryptor: Encryptor,
    private readonly consent: ConsentService,
  ) {}

  private staffView(actor: AccessClaims, c: Customer, smsConsent: boolean): StaffCustomerView {
    if (actor.role === "EMPLOYEE") return toView(c, smsConsent);
    return { ...toView(c, smsConsent), privateNotes: c.privateNotesEnc ? this.encryptor.decrypt(c.privateNotesEnc) : null };
  }

  /** EMPLOYEE scope: a segment assigned to them within 30 days back or ahead. */
  private employeeScope(actor: AccessClaims): Prisma.CustomerWhereInput {
    const now = Date.now();
    return {
      appointments: {
        some: {
          status: { not: "CANCELLED" },
          segments: {
            some: {
              staffUserId: actor.sub,
              startsAt: { gte: new Date(now - 30 * DAY_MS), lte: new Date(now + 30 * DAY_MS) },
            },
          },
        },
      },
    };
  }

  async search(actor: AccessClaims, q: CustomerQuery): Promise<StaffCustomerView[]> {
    const organizationId = await this.tenancy.getOrgId();
    const and: Prisma.CustomerWhereInput[] = [];
    const term = q.q?.trim();
    if (term) {
      const digits = term.replace(/\D/g, "");
      and.push({
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          ...(digits ? [{ phoneE164: { contains: digits } }] : []),
        ],
      });
    }
    if (actor.role === "EMPLOYEE") and.push(this.employeeScope(actor));
    const rows = await this.prisma.customer.findMany({
      where: { organizationId, deletedAt: null, ...(and.length ? { AND: and } : {}) },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: MAX_RESULTS,
    });
    const consent = await this.consent.smsConsentMany(this.prisma, organizationId, rows.map((c) => c.id));
    return rows.map((c) => this.staffView(actor, c, consent.get(c.id) ?? false));
  }

  async get(actor: AccessClaims, id: string): Promise<StaffCustomerView> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.customer.findFirst({
      where: { id, organizationId, deletedAt: null, ...(actor.role === "EMPLOYEE" ? this.employeeScope(actor) : {}) },
    });
    if (!row) throw new NotFoundException("Customer not found");
    return this.staffView(actor, row, await this.consent.smsConsent(this.prisma, organizationId, row.id));
  }

  async create(actor: AccessClaims, body: CustomerCreate, ip: string | null): Promise<StaffCustomerView> {
    const orgId = await this.tenancy.getOrgId();
    const existing = await this.prisma.customer.findUnique({
      where: { organizationId_phoneE164: { organizationId: orgId, phoneE164: body.phone } },
      select: { id: true },
    });
    if (existing) throw new ConflictException({ code: "CONFLICT", message: existing.id });
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.customer.create({
          data: {
            organizationId: orgId,
            phoneE164: body.phone,
            name: body.name,
            locale: body.locale,
            email: body.email ?? null,
            emergencyPhoneE164: body.emergencyPhone ?? null,
            createdVia: "RECEPTION",
          },
        });
        await this.audit.record(
          { orgId, actorType: "STAFF", actorId: actor.sub, action: "customer.create", entity: "customer", entityId: row.id, after: auditShape(row), ip },
          tx,
        );
        // `false` on a new customer is the default: nothing to record.
        if (body.smsConsent !== undefined) {
          await this.consent.captureSms(tx, orgId, row.id, body.smsConsent, "RECEPTION", { actorType: "STAFF", actorId: actor.sub, ip });
        }
        return this.staffView(actor, row, await this.consent.smsConsent(tx, orgId, row.id));
      });
    } catch (e) {
      // Lost a race with a concurrent create of the same phone.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const winner = await this.prisma.customer.findUnique({
          where: { organizationId_phoneE164: { organizationId: orgId, phoneE164: body.phone } },
          select: { id: true },
        });
        if (winner) throw new ConflictException({ code: "CONFLICT", message: winner.id });
      }
      throw e;
    }
  }

  async patch(actor: AccessClaims, id: string, body: CustomerPatch, ip: string | null): Promise<StaffCustomerView> {
    const orgId = await this.tenancy.getOrgId();
    return this.prisma.$transaction(async (tx) => {
      // Customer row first (branch lock order), so `setSms` below never upgrades a lock partway through.
      try {
        await assertActiveCustomer(tx, orgId, id, "update");
      } catch (err) {
        // `assertActiveCustomer` answers 401 (customer tokens); for staff a missing customer is 404.
        if (err instanceof UnauthorizedException) throw new NotFoundException("Customer not found");
        throw err;
      }
      const before = await tx.customer.findFirst({ where: { id, organizationId: orgId, deletedAt: null } });
      if (!before) throw new NotFoundException("Customer not found");
      const notesChanged = body.privateNotes !== undefined;
      const row = await tx.customer.update({
        where: { id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.email !== undefined ? { email: body.email } : {}),
          ...(body.locale !== undefined ? { locale: body.locale } : {}),
          ...(body.emergencyPhone !== undefined ? { emergencyPhoneE164: body.emergencyPhone } : {}),
          ...(notesChanged ? { privateNotesEnc: body.privateNotes ? this.encryptor.encrypt(body.privateNotes) : null } : {}),
        },
      });
      await this.audit.record(
        {
          orgId, actorType: "STAFF", actorId: actor.sub, action: "customer.update", entity: "customer", entityId: id,
          before: auditShape(before), after: { ...auditShape(row), privateNotesChanged: notesChanged }, ip,
        },
        tx,
      );
      if (body.smsConsent !== undefined) {
        await this.consent.captureSms(tx, orgId, id, body.smsConsent, "RECEPTION", { actorType: "STAFF", actorId: actor.sub, ip });
      }
      return this.staffView(actor, row, await this.consent.smsConsent(tx, orgId, id));
    });
  }

  /** Linked sign-in accounts of a customer, for `MeView`. Never exposes the provider subject. */
  private async identities(db: Prisma.TransactionClient, organizationId: string, customerId: string): Promise<IdentityView[]> {
    const rows = await db.customerIdentity.findMany({
      where: { organizationId, customerId },
      select: { provider: true, email: true },
      orderBy: { provider: "asc" },
    });
    return rows.map((r) => ({ provider: r.provider, email: r.email }));
  }

  async getMe(actor: AccessClaims): Promise<MeView> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.customer.findFirst({ where: { id: actor.sub, organizationId, deletedAt: null } });
    // A token outlives `DELETE /me`: a missing or deleted customer is 401, like every customer route.
    if (!row) throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    return {
      ...toView(row, await this.consent.smsConsent(this.prisma, organizationId, row.id)),
      identities: await this.identities(this.prisma, organizationId, row.id),
    };
  }

  async patchMe(actor: AccessClaims, body: MePatch, ip: string | null): Promise<MeView> {
    const orgId = await this.tenancy.getOrgId();
    return this.prisma.$transaction(async (tx) => {
      // Customer row first (branch lock order); missing or deleted → 401, as before.
      await assertActiveCustomer(tx, orgId, actor.sub, "update");
      const before = await tx.customer.findFirst({ where: { id: actor.sub, organizationId: orgId, deletedAt: null } });
      if (!before) throw new UnauthorizedException({ code: "UNAUTHORIZED" });
      const row = await tx.customer.update({
        where: { id: actor.sub },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.email !== undefined ? { email: body.email } : {}),
          ...(body.locale !== undefined ? { locale: body.locale } : {}),
          ...(body.emergencyPhone !== undefined ? { emergencyPhoneE164: body.emergencyPhone } : {}),
        },
      });
      await this.audit.record(
        { orgId, actorType: "CUSTOMER", actorId: actor.sub, action: "customer.update", entity: "customer", entityId: actor.sub, before: auditShape(before), after: auditShape(row), ip },
        tx,
      );
      if (body.smsConsent !== undefined) {
        await this.consent.captureSms(tx, orgId, actor.sub, body.smsConsent, "PROFILE", { actorType: "CUSTOMER", actorId: actor.sub, ip });
      }
      return { ...toView(row, await this.consent.smsConsent(tx, orgId, actor.sub)), identities: await this.identities(tx, orgId, actor.sub) };
    });
  }
}
