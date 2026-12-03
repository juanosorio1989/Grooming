import { Injectable, NotFoundException } from "@nestjs/common";
import type { AccessClaims } from "@grooming/contracts";
import type { PetVisit, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { employeeVisitWhere } from "./employee-visit-scope.js";

/** A `pet_visit` row as Prisma returns it (no relations). */
export type PetVisitRow = PetVisit;

const notFound = () => new NotFoundException({ code: "NOT_FOUND" });

/** Who may read or write one pet visit (staff routes). */
@Injectable()
export class VisitAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
  ) {}

  /**
   * Org-scoped; EMPLOYEE also needs a segment with staffUserId = sub and visit
   * status not CANCELLED/NO_SHOW; else 404. With `tx` + `lock`: `FOR UPDATE`
   * on the pet_visit row first (`lock` without `tx` is a programming error).
   */
  async load(p: AccessClaims, visitId: string, opts: { tx?: Prisma.TransactionClient; lock?: boolean } = {}): Promise<PetVisitRow> {
    if (opts.lock && !opts.tx) throw new Error("VisitAccess.load: lock needs a transaction");
    const orgId = await this.tenancy.getOrgId();
    const db = opts.tx ?? this.prisma;
    if (opts.lock) {
      await db.$queryRaw`SELECT id FROM pet_visit WHERE id = ${visitId}::uuid AND organization_id = ${orgId}::uuid FOR UPDATE`;
    }
    const where: Prisma.PetVisitWhereInput = {
      id: visitId,
      organizationId: orgId,
      ...(p.role === "EMPLOYEE" ? this.employeeWhere(p.sub) : {}),
    };
    const row = await db.petVisit.findFirst({ where });
    if (!row) throw notFound();
    return row;
  }

  /** Prisma where-fragment for EMPLOYEE scope, reused by lists (the shared `employeeVisitWhere`). */
  employeeWhere(staffId: string): Prisma.PetVisitWhereInput {
    return employeeVisitWhere(staffId);
  }
}
