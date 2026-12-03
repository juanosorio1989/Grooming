import { Injectable } from "@nestjs/common";
import type { AccessClaims, MyVisit, MyVisitsQuery, PetVisitStatus, StaffVisitView } from "@grooming/contracts";
import { localDayBoundsUtc, todayIn } from "@grooming/datetime";
import { LocationService } from "../location/location.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { EMPLOYEE_HIDDEN_VISIT_STATUSES } from "./employee-visit-scope.js";
import { staffVisitView } from "./visit-view.js";

type Next = Pick<MyVisit, "nextAction" | "nextStage">;

/**
 * The next tap for a visit: START of the first PENDING work step; else READY
 * (no work step PENDING; READY closes an open one, as `applyStepAction`
 * does). Null when the visit takes no step writes (not RECEIVED/IN_PROGRESS,
 * so also once READY) or has no steps yet.
 */
export function nextAction(status: PetVisitStatus, steps: StaffVisitView["steps"]): Next {
  if ((status !== "RECEIVED" && status !== "IN_PROGRESS") || steps.length === 0) return { nextAction: null, nextStage: null };
  const pending = steps.find((s) => s.stage !== "RECEIVED" && s.stage !== "READY" && s.status === "PENDING");
  if (pending) return { nextAction: "START", nextStage: pending.stage };
  return { nextAction: "READY", nextStage: "READY" };
}

/** `GET /staff/my-visits`: the caller's own segments of one local day, grouped per visit. */
@Injectable()
export class MyVisitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly location: LocationService,
  ) {}

  /**
   * Segments with `staff_user_id = caller` starting within the local day
   * (`date`, default today in the location time zone) of visits that are not
   * CANCELLED/NO_SHOW, have a saved pet and are not holds. One item per visit,
   * ordered by the caller's first segment start.
   */
  async list(p: AccessClaims, q: MyVisitsQuery): Promise<MyVisit[]> {
    const orgId = await this.tenancy.getOrgId();
    const { timezone } = await this.location.getDefault();
    const date = q.date ?? todayIn(timezone, Date.now());
    const { start, end } = localDayBoundsUtc(date, timezone);
    const segments = await this.prisma.appointmentSegment.findMany({
      where: {
        organizationId: orgId,
        staffUserId: p.sub,
        startsAt: { gte: new Date(start), lt: new Date(end) },
        appointment: { organizationId: orgId, status: { not: "HELD" } },
        petVisit: { organizationId: orgId, petId: { not: null }, status: { notIn: [...EMPLOYEE_HIDDEN_VISIT_STATUSES] } },
      },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      select: { id: true, stage: true, startsAt: true, endsAt: true, petVisitId: true },
    });
    const byVisit = new Map<string, typeof segments>();
    for (const s of segments) byVisit.set(s.petVisitId, [...(byVisit.get(s.petVisitId) ?? []), s]);
    if (byVisit.size === 0) return [];

    const visits = await this.prisma.petVisit.findMany({
      where: { id: { in: [...byVisit.keys()] }, organizationId: orgId },
      select: {
        id: true,
        kennelResource: { select: { name: true } },
        pet: { select: { id: true, name: true, species: true, breed: true, allergies: true, temperament: true, medicalNotesEnc: true } },
      },
    });
    const rows = new Map(visits.map((v) => [v.id, v]));

    const out: MyVisit[] = [];
    for (const [visitId, mine] of byVisit) {
      const row = rows.get(visitId);
      if (!row?.pet) continue;
      const visit = await staffVisitView(this.prisma, visitId);
      out.push({
        visit,
        pet: {
          id: row.pet.id,
          name: row.pet.name,
          species: row.pet.species,
          breed: row.pet.breed,
          sizeClass: visit.sizeClass,
          allergies: row.pet.allergies,
          temperament: row.pet.temperament,
          hasMedicalNotes: row.pet.medicalNotesEnc !== null,
        },
        kennelName: row.kennelResource?.name ?? null,
        mySegments: mine.map((s) => ({ id: s.id, stage: s.stage, startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString() })),
        ...nextAction(visit.status, visit.steps),
      });
    }
    return out;
  }
}
