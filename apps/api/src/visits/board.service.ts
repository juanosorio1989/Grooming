import { Injectable, NotFoundException } from "@nestjs/common";
import type { AccessClaims, BoardQuery, BoardSegment, BoardView, StepStage } from "@grooming/contracts";
import { localDayBoundsUtc, weekdayOf } from "@grooming/datetime";
import type { Prisma } from "@prisma/client";
import { LocationService } from "../location/location.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { EMPLOYEE_HIDDEN_VISIT_STATUSES } from "./employee-visit-scope.js";
import { staffDisplayName } from "./visit-view.js";

/** Appointment statuses whose segments are on the board (holds, cancelled and no-shows are not). */
const BOARD_APPOINTMENT_STATUSES = ["BOOKED", "IN_SHOP", "COMPLETED"] as const;

const BOARD_SEGMENT_SELECT = {
  id: true,
  stage: true,
  staffUserId: true,
  resourceId: true,
  startsAt: true,
  endsAt: true,
  appointmentId: true,
  appointment: { select: { status: true } },
  petVisit: {
    select: {
      id: true,
      status: true,
      etaAt: true,
      kennelConflictAt: true,
      sizeClassAtBooking: true,
      sizeClassAtCheckin: true,
      pet: { select: { id: true, name: true, species: true, allergies: true } },
      steps: { orderBy: { sort: "asc" }, select: { stage: true, status: true } },
    },
  },
} satisfies Prisma.AppointmentSegmentSelect;

type BoardSegmentRow = Prisma.AppointmentSegmentGetPayload<{ select: typeof BOARD_SEGMENT_SELECT }>;

/** The visit's IN_PROGRESS step, else its last DONE step (by sort), else null. */
export function currentStep(steps: { stage: StepStage; status: string }[]): StepStage | null {
  const open = steps.find((s) => s.status === "IN_PROGRESS");
  if (open) return open.stage;
  return steps.filter((s) => s.status === "DONE").at(-1)?.stage ?? null;
}

const byNameThenId = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** `GET /staff/board`: one local day of the default location, per staff column and per kennel. */
@Injectable()
export class BoardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly locations: LocationService,
  ) {}

  /**
   * Segments starting on the local `date` of BOOKED/IN_SHOP/COMPLETED appointments (visits with a
   * saved pet, not CANCELLED/NO_SHOW). Columns: active staff with an employee profile and working
   * hours at this location that weekday, plus every staff member with a segment that day (so no
   * segment is hidden), by display name. Kennels: active KENNEL resources of the location plus any
   * kennel with a segment that day, by name. EMPLOYEE: only their own column (always present) and
   * no kennels. A `locationId` other than the default location is 404.
   */
  async get(p: AccessClaims, q: BoardQuery): Promise<BoardView> {
    const orgId = await this.tenancy.getOrgId();
    const location = await this.locations.getDefault();
    if (q.locationId !== undefined && q.locationId !== location.id) throw new NotFoundException({ code: "NOT_FOUND" });
    const employee = p.role === "EMPLOYEE";
    const { start, end } = localDayBoundsUtc(q.date, location.timezone);

    const rows = await this.prisma.appointmentSegment.findMany({
      where: {
        organizationId: orgId,
        startsAt: { gte: new Date(start), lt: new Date(end) },
        ...(employee ? { staffUserId: p.sub } : {}),
        appointment: { organizationId: orgId, locationId: location.id, status: { in: [...BOARD_APPOINTMENT_STATUSES] } },
        petVisit: { organizationId: orgId, petId: { not: null }, status: { notIn: [...EMPLOYEE_HIDDEN_VISIT_STATUSES] } },
      },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      select: BOARD_SEGMENT_SELECT,
    });
    const segments = rows.flatMap((r) => {
      const view = toBoardSegment(r);
      return view ? [{ row: r, view }] : [];
    });

    const segmentStaff = [...new Set(segments.flatMap((s) => (s.row.stage !== "KENNEL" && s.row.staffUserId ? [s.row.staffUserId] : [])))];
    const staff = await this.prisma.staffUser.findMany({
      where: employee
        ? { id: p.sub, organizationId: orgId }
        : {
            organizationId: orgId,
            OR: [
              {
                active: true,
                employeeProfile: { isNot: null },
                workingHours: { some: { locationId: location.id, weekday: weekdayOf(q.date) } },
              },
              { id: { in: segmentStaff } },
            ],
          },
      select: { id: true, employeeProfile: { select: { displayName: true } } },
    });
    const columns = staff
      .map((s) => ({ id: s.id, name: staffDisplayName(s.employeeProfile) }))
      .sort(byNameThenId)
      .map((s) => ({
        staffId: s.id,
        displayName: s.name,
        segments: segments.filter((x) => x.row.stage !== "KENNEL" && x.row.staffUserId === s.id).map((x) => x.view),
      }));
    if (employee) return { date: q.date, locationId: location.id, columns, kennels: [] };

    const kennelIds = [...new Set(segments.flatMap((s) => (s.row.stage === "KENNEL" && s.row.resourceId ? [s.row.resourceId] : [])))];
    const resources = await this.prisma.resource.findMany({
      where: {
        organizationId: orgId,
        locationId: location.id,
        resourceType: { kind: "KENNEL" },
        OR: [{ active: true }, { id: { in: kennelIds } }],
      },
      select: { id: true, name: true },
    });
    const kennels = resources.sort(byNameThenId).map((r) => ({
      resourceId: r.id,
      name: r.name,
      segments: segments.filter((x) => x.row.stage === "KENNEL" && x.row.resourceId === r.id).map((x) => x.view),
    }));
    return { date: q.date, locationId: location.id, columns, kennels };
  }
}

/** Board view of one segment row; null for a visit without a saved pet (holds only, filtered anyway). */
function toBoardSegment(r: BoardSegmentRow): BoardSegment | null {
  const v = r.petVisit;
  if (v.pet === null) return null;
  return {
    segmentId: r.id,
    appointmentId: r.appointmentId,
    visitId: v.id,
    petId: v.pet.id,
    petName: v.pet.name,
    species: v.pet.species,
    sizeClass: v.sizeClassAtCheckin ?? v.sizeClassAtBooking,
    stage: r.stage,
    startsAt: r.startsAt.toISOString(),
    endsAt: r.endsAt.toISOString(),
    appointmentStatus: r.appointment.status,
    visitStatus: v.status,
    currentStep: currentStep(v.steps),
    etaAt: v.etaAt ? v.etaAt.toISOString() : null,
    kennelConflict: v.kennelConflictAt !== null,
    allergies: v.pet.allergies,
  };
}
