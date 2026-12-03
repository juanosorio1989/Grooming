import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { PetVisitStatus } from "@prisma/client";
import type { MediaKind, StaffRole } from "@grooming/contracts";
import { assertActiveCustomer } from "../customers/active-customer.js";
import { PetAccessService } from "../pets/pet-access.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { employeeVisitWhere } from "../visits/employee-visit-scope.js";

export type MediaActor = { type: "CUSTOMER"; sub: string } | { type: "STAFF"; sub: string; role: StaffRole };

/** What a media is about: its kind, pet and (visit kinds only) visit. */
export interface MediaTarget {
  kind: MediaKind;
  petId: string;
  visitId: string | null;
}

/**
 * `upload`: a new upload (checks the visit status window too);
 * `complete`: the uploader finishing an upload; `read`: a presigned GET.
 */
export type MediaOp = "upload" | "complete" | "read";

type VisitKind = "BEFORE" | "AFTER" | "STEP";
const isVisitKind = (k: MediaKind): k is VisitKind => k === "BEFORE" || k === "AFTER" || k === "STEP";

/** Visit statuses in which each visit media kind may be uploaded. */
const UPLOAD_STATUSES: Record<VisitKind, readonly PetVisitStatus[]> = {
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
   * The one access check for create, complete and url (404 unless allowed).
   * The pet must be live (not soft-deleted) in this organization for everyone.
   *
   * - Customer (still active, else 401): own pet. Visit kinds only for `read`,
   *   and only once the visit's report is published.
   * - OWNER/RECEPTION: any org pet; visit kinds need the visit in the org.
   * - EMPLOYEE: `PET_PHOTO`/`VACCINE_CARD` use the pet scope
   *   (`employeeCanSee`, a segment today); visit kinds use the visit scope
   *   (`employeeVisitWhere`: a segment of theirs on the visit, visit not
   *   CANCELLED/NO_SHOW, any day). `read` passes with either scope.
   *
   * For `upload` of a visit kind, the visit must also belong to `petId` and its
   * status must allow the kind (BEFORE: BOOKED/RECEIVED/IN_PROGRESS; AFTER,
   * STEP: RECEIVED/IN_PROGRESS/READY), else 400 MEDIA_INVALID. `complete` does
   * not re-check the status window (the upload was accepted moments ago).
   */
  async assertMedia(actor: MediaActor, target: MediaTarget, op: MediaOp): Promise<void> {
    const organizationId = await this.tenancy.getOrgId();
    const visitKind = isVisitKind(target.kind);
    if (visitKind && target.visitId === null) throw invalid(`${target.kind} needs a visit`);
    if (!visitKind && target.visitId !== null) throw invalid(`${target.kind} does not belong to a visit`);

    if (actor.type === "CUSTOMER") {
      await assertActiveCustomer(this.prisma, organizationId, actor.sub);
      if (!(await this.livePet(organizationId, target.petId, actor.sub))) throw notFound();
      if (!visitKind) return;
      if (op !== "read") throw notFound(); // owners upload pet photos and vaccine cards only
      const published = await this.prisma.petVisit.count({
        where: { id: target.visitId!, organizationId, petId: target.petId, reportPublishedAt: { not: null } },
      });
      if (published === 0) throw notFound();
      return;
    }

    const employee = actor.role === "EMPLOYEE";
    if (!visitKind) {
      if (employee ? !(await this.employeePetScope(actor.sub, target.petId)) : !(await this.livePet(organizationId, target.petId))) {
        throw notFound();
      }
      return;
    }

    if (!employee && !(await this.livePet(organizationId, target.petId))) throw notFound();
    const visit = await this.prisma.petVisit.findFirst({
      where: { id: target.visitId!, organizationId, ...(employee ? employeeVisitWhere(actor.sub) : {}) },
      select: { petId: true, status: true },
    });
    if (!visit) {
      // An EMPLOYEE may still read a visit photo of a pet they work on today.
      if (employee && op === "read" && (await this.employeePetScope(actor.sub, target.petId))) return;
      throw notFound();
    }
    if (visit.petId !== target.petId) {
      if (op === "upload") throw invalid("the visit belongs to another pet");
      throw notFound();
    }
    if (employee && !(await this.livePet(organizationId, target.petId))) throw notFound();
    if (op === "upload" && !UPLOAD_STATUSES[target.kind as VisitKind].includes(visit.status)) {
      throw invalid(`${target.kind} photos are not accepted while the visit is ${visit.status}`);
    }
  }

  /** A non-deleted pet of the organization (and of `customerId` when given). */
  private async livePet(organizationId: string, petId: string, customerId?: string): Promise<boolean> {
    const n = await this.prisma.pet.count({
      where: { id: petId, organizationId, deletedAt: null, ...(customerId !== undefined ? { customerId } : {}) },
    });
    return n > 0;
  }

  private employeePetScope(staffId: string, petId: string): Promise<boolean> {
    return this.petAccess.employeeCanSee(staffId, petId, new Date());
  }
}

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const invalid = (detail: string) => new BadRequestException({ code: "MEDIA_INVALID", message: detail });
