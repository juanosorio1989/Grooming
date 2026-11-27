import type { VisitEvent } from "@grooming/contracts";
import { todayIn, utcToWall } from "@grooming/datetime";
import type { PrismaService } from "../prisma/prisma.service.js";
import type { VisitEnvelope } from "../realtime/channels.js";

/** Outbox type written per pet at check-in (payload `{ visitId }`); Plan 06 sends the message. */
export const VISIT_RECEIVED_EVENT = "visit.received";

/**
 * Builds the envelope for a visit after commit: locationId, the local date of
 * its first work segment (else its first segment, else today), and the staffIds
 * of its segments. `step` is the step the write touched (null when none).
 */
export async function visitEnvelope(
  db: PrismaService,
  visitId: string,
  type: VisitEvent["type"],
  step: { stage: NonNullable<VisitEvent["step"]>; status: NonNullable<VisitEvent["stepStatus"]> } | null = null,
): Promise<VisitEnvelope> {
  const v = await db.petVisit.findUniqueOrThrow({
    where: { id: visitId },
    select: {
      organizationId: true,
      appointmentId: true,
      status: true,
      etaAt: true,
      appointment: { select: { locationId: true, location: { select: { timezone: true } } } },
      segments: { orderBy: { startsAt: "asc" }, select: { stage: true, startsAt: true, staffUserId: true } },
    },
  });
  const tz = v.appointment.location.timezone;
  const first = v.segments.find((s) => s.stage !== "KENNEL") ?? v.segments[0];
  const date = first ? utcToWall(first.startsAt.getTime(), tz).date : todayIn(tz, Date.now());
  const staffIds = [...new Set(v.segments.flatMap((s) => (s.staffUserId ? [s.staffUserId] : [])))];
  return {
    orgId: v.organizationId,
    locationId: v.appointment.locationId,
    date,
    staffIds,
    event: {
      type,
      appointmentId: v.appointmentId,
      visitId,
      step: step?.stage ?? null,
      stepStatus: step?.status ?? null,
      status: v.status,
      eta: v.etaAt ? v.etaAt.toISOString() : null,
      at: new Date().toISOString(),
    },
  };
}
