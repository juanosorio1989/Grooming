import { Injectable, NotFoundException } from "@nestjs/common";
import { LocalizedTextSchema, type AccessClaims, type StaffVisitDetail } from "@grooming/contracts";
import { view as mediaView } from "../media/media.service.js";
import { PetAccessService } from "../pets/pet-access.service.js";
import { PetsService, withVaccines } from "../pets/pets.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { observationInclude, observationView } from "./observations.service.js";
import { reportView } from "./report.service.js";
import { VisitAccess } from "./visit-access.js";
import { staffVisitView } from "./visit-view.js";

/** `GET /staff/visits/:id`: everything the staff app shows for one visit. */
@Injectable()
export class VisitDetailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly access: VisitAccess,
    private readonly pets: PetsService,
    private readonly petAccess: PetAccessService,
  ) {}

  /**
   * Access as every staff visit route (EMPLOYEE scope, else 404). The pet
   * view decrypts medical notes. An EMPLOYEE gets the full pet view only when
   * `petAccess.employeeCanSee` (a segment of theirs on the pet today, pet not
   * deleted); otherwise medicalNotes, vetPhone and behaviorNotes are null (the
   * visit scope has no day limit). A visit without a saved pet (a hold) → 404. Observations oldest
   * first; media = the visit's READY photos, oldest first; services in booking
   * order; report null until a row exists.
   */
  async get(p: AccessClaims, visitId: string): Promise<StaffVisitDetail> {
    const orgId = await this.tenancy.getOrgId();
    const visit = await this.access.load(p, visitId);
    if (visit.petId === null) throw new NotFoundException({ code: "NOT_FOUND" });
    const [base, pet, observations, media, report, services] = await Promise.all([
      staffVisitView(this.prisma, visitId),
      // The visit keeps its pet even after a soft delete, so no deletedAt filter here.
      this.prisma.pet.findFirstOrThrow({ where: { id: visit.petId, organizationId: orgId }, include: withVaccines }),
      this.prisma.visitObservation.findMany({
        where: { petVisitId: visitId, organizationId: orgId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: observationInclude,
      }),
      this.prisma.media.findMany({
        where: { visitId, organizationId: orgId, status: "READY" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
      this.prisma.visitReport.findFirst({ where: { petVisitId: visitId, organizationId: orgId } }),
      this.prisma.petVisitService.findMany({
        where: { petVisitId: visitId, organizationId: orgId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { serviceId: true, service: { select: { name: true } } },
      }),
    ]);
    const full = p.role !== "EMPLOYEE" || (await this.petAccess.employeeCanSee(p.sub, visit.petId, new Date()));
    // Restricted view: never decrypt the notes.
    const petView = full ? this.pets.view(pet) : this.pets.view({ ...pet, medicalNotesEnc: null, vetPhoneE164: null, behaviorNotes: null });
    return {
      ...base,
      pet: petView,
      observations: observations.map(observationView),
      media: media.map(mediaView),
      report: report ? reportView(report, visit.reportPublishedAt) : null,
      services: services.map((s) => ({ serviceId: s.serviceId, name: LocalizedTextSchema.parse(s.service.name) })),
    };
  }
}
