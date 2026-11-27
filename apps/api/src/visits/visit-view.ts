import type { StaffVisitView } from "@grooming/contracts";
import { estimateReady, plannedStages, type SegmentLike, type Step } from "@grooming/tracking";
import type { Prisma, SegmentStage } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service.js";

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** Name staff and owners see for a staff member: the employee display name, else "Staff" (never an email). */
export const staffDisplayName = (profile: { displayName: string } | null): string => profile?.displayName ?? "Staff";

/** The visit's work segments in the shape `plannedStages` takes (KENNEL kept; `plannedStages` ignores it). */
export function segmentLikes(segments: { stage: SegmentStage; startsAt: Date; durationMin: number }[]): SegmentLike[] {
  return segments.map((s) => ({ stage: s.stage, startsAt: s.startsAt.getTime(), durationMin: s.durationMin }));
}

/** A `visit_step` row as a `@grooming/tracking` step. */
export function toStep(s: {
  stage: Step["stage"];
  sort: number;
  status: Step["status"];
  startedAt: Date | null;
  finishedAt: Date | null;
  performedByStaffId: string | null;
  recordedByStaffId: string | null;
}): Step {
  return {
    stage: s.stage,
    sort: s.sort,
    status: s.status,
    startedAt: s.startedAt?.getTime() ?? null,
    finishedAt: s.finishedAt?.getTime() ?? null,
    performedBy: s.performedByStaffId,
    recordedBy: s.recordedByStaffId,
  };
}

/**
 * Staff view of one visit, steps ordered by `sort`. The caller has already
 * checked access (org scope, role). Throws on a visit without a saved pet
 * (only holds have one, and holds have no visit views).
 */
export async function staffVisitView(db: PrismaService | Prisma.TransactionClient, visitId: string): Promise<StaffVisitView> {
  const v = await db.petVisit.findUniqueOrThrow({
    where: { id: visitId },
    include: {
      pet: { select: { name: true } },
      steps: {
        orderBy: { sort: "asc" },
        include: { performedBy: { select: { id: true, employeeProfile: { select: { displayName: true } } } } },
      },
    },
  });
  if (v.petId === null || v.pet === null) throw new Error(`staffVisitView: visit ${visitId} has no saved pet`);
  return {
    id: v.id,
    appointmentId: v.appointmentId,
    petId: v.petId,
    petName: v.pet.name,
    status: v.status,
    sizeClass: v.sizeClassAtCheckin ?? v.sizeClassAtBooking,
    etaAt: iso(v.etaAt),
    readyAt: iso(v.readyAt),
    pickedUpAt: iso(v.pickedUpAt),
    kennelResourceId: v.kennelResourceId,
    kennelConflict: v.kennelConflictAt !== null,
    priceCentsQuoted: v.priceCentsQuoted,
    priceCentsFinal: v.priceCentsFinal,
    steps: v.steps.map((s) => ({
      stage: s.stage,
      sort: s.sort,
      status: s.status,
      startedAt: iso(s.startedAt),
      finishedAt: iso(s.finishedAt),
      performedBy: s.performedBy ? { id: s.performedBy.id, displayName: staffDisplayName(s.performedBy.employeeProfile) } : null,
      skipReason: s.skipReason,
    })),
  };
}

/**
 * Recompute and store eta_at from segments (plannedStages) and steps
 * (`estimateReady`). Returns the new ETA and the previous one. Call it inside
 * the transaction that holds the visit row lock.
 */
export async function storeEta(tx: Prisma.TransactionClient, visitId: string, now: Date): Promise<{ eta: Date; prev: Date | null }> {
  const v = await tx.petVisit.findUniqueOrThrow({
    where: { id: visitId },
    select: {
      etaAt: true,
      segments: { select: { stage: true, startsAt: true, durationMin: true } },
      steps: { orderBy: { sort: "asc" } },
    },
  });
  const eta = new Date(estimateReady({ planned: plannedStages(segmentLikes(v.segments)), steps: v.steps.map(toStep), now: now.getTime() }));
  await tx.petVisit.update({ where: { id: visitId }, data: { etaAt: eta } });
  return { eta, prev: v.etaAt };
}
