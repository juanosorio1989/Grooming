import { Injectable, NotFoundException } from "@nestjs/common";
import type { PetHistory } from "@grooming/contracts";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { assertActiveCustomer } from "../customers/active-customer.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { OWNER_VISIT_SELECT, ownerReport, ownerServices, ownerSteps } from "./track-view.js";

/** Visit statuses that belong in a pet's history: finished or in the shop now. */
const HISTORY_STATUSES = ["RECEIVED", "IN_PROGRESS", "READY", "PICKED_UP"] as const;

/** `GET /me/pets/:id/history`: the owner's view of a pet's visits. */
@Injectable()
export class PetHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
  ) {}

  /**
   * Own, live pet of an active customer (else 401 / 404). Visits checked in or
   * later (RECEIVED, IN_PROGRESS, READY, PICKED_UP), newest first by the
   * appointment start; the report only once published; `priceCentsFinal` =
   * final price, else the quoted price. Media URLs come from
   * `GET /media/:id/url`, which applies the same publish rule.
   */
  async list(customerId: string, petId: string): Promise<PetHistory> {
    const orgId = await this.tenancy.getOrgId();
    await assertActiveCustomer(this.prisma, orgId, customerId);
    const pet = await this.prisma.pet.findFirst({ where: { id: petId, organizationId: orgId, customerId, deletedAt: null }, select: { id: true } });
    if (!pet) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    const visits = await this.prisma.petVisit.findMany({
      where: { organizationId: orgId, petId, status: { in: [...HISTORY_STATUSES] } },
      select: {
        ...OWNER_VISIT_SELECT,
        appointment: { select: { bookingMode: true, dropOffAt: true, segments: { select: { stage: true, startsAt: true, occupies: true } } } },
      },
    });
    return visits
      .map((v) => {
        const date = appointmentStartsAt(v.appointment, v.appointment.segments) ?? v.readyAt ?? new Date(0);
        return {
          visitId: v.id,
          appointmentId: v.appointmentId,
          date: date.toISOString(),
          status: v.status,
          services: ownerServices(v),
          steps: ownerSteps(v),
          report: ownerReport(v),
          // The field keeps its name: the final price once set, else the quoted price.
          priceCentsFinal: v.priceCentsFinal ?? v.priceCentsQuoted,
        };
      })
      .sort((a, b) => (a.date === b.date ? (a.visitId < b.visitId ? 1 : -1) : a.date < b.date ? 1 : -1));
  }
}
