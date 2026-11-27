import { ConflictException, Injectable } from "@nestjs/common";
import type { AccessClaims, ObservationCreate, ObservationView } from "@grooming/contracts";
import type { PetVisitStatus, Prisma } from "@prisma/client";
import { pgSqlState } from "../common/pg-error.js";
import { MediaService } from "../media/media.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { VisitAccess } from "./visit-access.js";
import { staffDisplayName } from "./visit-view.js";

/** Visit statuses that take new observations and report text. */
export const OPEN_VISIT_STATUSES: readonly PetVisitStatus[] = ["RECEIVED", "IN_PROGRESS", "READY"];

const conflict = (message: string) => new ConflictException({ code: "CONFLICT", message });

/** The relations `observationView` needs. */
export const observationInclude = {
  recordedBy: { select: { id: true, employeeProfile: { select: { displayName: true } } } },
} satisfies Prisma.VisitObservationInclude;

type ObservationRow = Prisma.VisitObservationGetPayload<{ include: typeof observationInclude }>;

export function observationView(o: ObservationRow): ObservationView {
  return {
    id: o.id,
    kind: o.kind,
    severity: o.severity,
    note: o.note,
    mediaId: o.mediaId,
    recordedBy: { id: o.recordedBy.id, displayName: staffDisplayName(o.recordedBy.employeeProfile) },
    createdAt: o.createdAt.toISOString(),
  };
}

export interface ObservationResult {
  /** True when an earlier request with the same `clientRef` already created it (answer 200, not 201). */
  replayed: boolean;
  view: ObservationView;
}

/** Observations staff record on a visit (offline queue, idempotent per `clientRef`). */
@Injectable()
export class ObservationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly access: VisitAccess,
    private readonly media: MediaService,
  ) {}

  /**
   * `POST /staff/visits/:id/observations`. Access first (404). Transaction:
   * lock the visit; an observation with this `clientRef` in the organization
   * → that row (replayed; another visit's → 409 CONFLICT). Else the visit must
   * be RECEIVED/IN_PROGRESS/READY (409 CONFLICT) and `mediaId` a READY
   * BEFORE/AFTER/STEP photo of this pet and visit (400 MEDIA_INVALID).
   * No outbox row and no realtime event (owners see observations with the
   * published report).
   */
  async create(p: AccessClaims, visitId: string, body: ObservationCreate): Promise<ObservationResult> {
    const orgId = await this.tenancy.getOrgId();
    await this.access.load(p, visitId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const visit = await this.access.load(p, visitId, { tx, lock: true });
        const replay = await this.findReplay(tx, orgId, visitId, body.clientRef);
        if (replay) return replay;
        if (!OPEN_VISIT_STATUSES.includes(visit.status)) throw conflict(`Observations are not accepted on a ${visit.status} visit`);
        if (visit.petId === null) throw conflict("The visit has no saved pet");
        if (body.mediaId !== undefined) {
          await this.media.assertAttachable(tx, orgId, body.mediaId, { petId: visit.petId, visitId, kinds: ["STEP", "BEFORE", "AFTER"] });
        }
        const row = await tx.visitObservation.create({
          data: {
            organizationId: orgId,
            petVisitId: visitId,
            kind: body.kind,
            severity: body.severity,
            note: body.note ? body.note : null,
            mediaId: body.mediaId ?? null,
            recordedByStaffId: p.sub,
            clientRef: body.clientRef,
          },
          include: observationInclude,
        });
        return { replayed: false, view: observationView(row) };
      });
    } catch (err) {
      // The same clientRef committed in parallel for another visit: a lost race, never a 500.
      if (pgSqlState(err) === "23505") {
        const replay = await this.findReplay(this.prisma, orgId, visitId, body.clientRef);
        if (replay) return replay;
        throw conflict("clientRef already used");
      }
      throw err;
    }
  }

  /** The observation of this `clientRef` (replayed), null when unused; used on another visit → 409. */
  private async findReplay(
    db: Prisma.TransactionClient | PrismaService,
    orgId: string,
    visitId: string,
    clientRef: string,
  ): Promise<ObservationResult | null> {
    const row = await db.visitObservation.findUnique({
      where: { organizationId_clientRef: { organizationId: orgId, clientRef } },
      include: observationInclude,
    });
    if (!row) return null;
    if (row.petVisitId !== visitId) throw conflict("clientRef already used for another visit");
    return { replayed: true, view: observationView(row) };
  }
}
