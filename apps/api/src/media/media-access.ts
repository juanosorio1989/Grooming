import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { PetVisitStatus } from "@prisma/client";
import type { MediaKind, StaffRole } from "@grooming/contracts";
import { assertActiveCustomer } from "../customers/active-customer.js";
import { PetAccessService } from "../pets/pet-access.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";

export type MediaActor = { type: "CUSTOMER"; sub: string } | { type: "STAFF"; sub: string; role: StaffRole };

/** Visit statuses in which each visit media kind may be uploaded. */
const UPLOAD_STATUSES: Record<"BEFORE" | "AFTER" | "STEP", readonly PetVisitStatus[]> = {
  BEFORE: ["BOOKED", "RECEIVED", "IN_PROGRESS"],
  AFTER: ["RECEIVED", "IN_PROGRESS", "READY"],
  STEP: ["RECEIVED", "IN_PROGRESS", "READY"],
};

/** Who may touch media of which pet or visit. Every miss is 404 so existence never leaks. */
@Injectable()
export class MediaAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly petAccess: PetAccessService,
  ) {}

  /**
   * 404 unless the actor may see the pet (live, in this organization):
   * customer → own pet (and the customer is still active, else 401);
   * OWNER/RECEPTION → any org pet; EMPLOYEE → `employeeCanSee` (today's segments).
   */
  async assertPet(actor: MediaActor, petId: string): Promise<void> {
    const organizationId = await this.tenancy.getOrgId();
    if (actor.type === "CUSTOMER") {
      await assertActiveCustomer(this.prisma, organizationId, actor.sub);
      const n = await this.prisma.pet.count({ where: { id: petId, organizationId, customerId: actor.sub, deletedAt: null } });
      if (n === 0) throw notFound();
      return;
    }
    if (actor.role === "EMPLOYEE") {
      if (!(await this.petAccess.employeeCanSee(actor.sub, petId, new Date()))) throw notFound();
      return;
    }
    const n = await this.prisma.pet.count({ where: { id: petId, organizationId, deletedAt: null } });
    if (n === 0) throw notFound();
  }

  /**
   * For visit kinds (staff only). The visit must exist in this organization
   * (else 404); EMPLOYEE also needs a segment of theirs on it, any day (else
   * 404). Then it must belong to `petId` and its status must allow the kind
   * (BEFORE: BOOKED/RECEIVED/IN_PROGRESS; AFTER, STEP: RECEIVED/IN_PROGRESS/READY),
   * else 400 MEDIA_INVALID.
   */
  async assertVisitUpload(actor: MediaActor, petId: string, visitId: string, kind: MediaKind): Promise<void> {
    if (kind !== "BEFORE" && kind !== "AFTER" && kind !== "STEP") throw invalid(`${kind} does not belong to a visit`);
    if (actor.type === "CUSTOMER") throw notFound();
    const organizationId = await this.tenancy.getOrgId();
    const visit = await this.prisma.petVisit.findFirst({
      where: {
        id: visitId,
        organizationId,
        ...(actor.role === "EMPLOYEE" ? { segments: { some: { staffUserId: actor.sub } } } : {}),
      },
      select: { petId: true, status: true },
    });
    if (!visit) throw notFound();
    if (visit.petId !== petId) throw invalid("the visit belongs to another pet");
    if (!UPLOAD_STATUSES[kind].includes(visit.status)) throw invalid(`${kind} photos are not accepted while the visit is ${visit.status}`);
  }
}

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const invalid = (detail: string) => new BadRequestException({ code: "MEDIA_INVALID", message: detail });
