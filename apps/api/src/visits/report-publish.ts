import { shouldNotifyEtaChange } from "@grooming/tracking";
import type { Prisma } from "@prisma/client";

/** Outbox type written when a visit becomes READY (payload `{ visitId }`); Plan 06 sends the message. */
export const VISIT_READY_EVENT = "visit.ready";
/** Outbox type written when the ETA moved past the notify threshold (payload `{ visitId }`), already debounced. */
export const VISIT_ETA_CHANGED_EVENT = "visit.eta_changed";

/**
 * Upserts visit_report (published_at = at), sets pet_visit.ready_at and
 * report_published_at, writes the visit.ready outbox row. Call it inside the
 * transaction that holds the visit row lock, once per visit (READY is final).
 */
export async function publishReport(tx: Prisma.TransactionClient, orgId: string, visitId: string, at: Date): Promise<void> {
  await tx.visitReport.upsert({
    where: { petVisitId: visitId },
    create: { petVisitId: visitId, organizationId: orgId, publishedAt: at },
    update: { publishedAt: at },
  });
  await tx.petVisit.update({ where: { id: visitId }, data: { readyAt: at, reportPublishedAt: at } });
  await tx.outboxEvent.create({ data: { organizationId: orgId, type: VISIT_READY_EVENT, payload: { visitId } } });
}

/**
 * After storeEta: when shouldNotifyEtaChange(baseline = eta_notified_eta ?? prev,
 * lastNotifiedAt = eta_notified_at, threshold = settings.etaNotifyThresholdMin)
 * writes a visit.eta_changed outbox row and sets eta_notified_eta = eta,
 * eta_notified_at = now. Never for READY/PICKED_UP visits. Without any
 * baseline (no notified ETA and no previous ETA) nothing is written.
 * Returns whether a notice was queued.
 */
export async function maybeQueueEtaNotice(
  tx: Prisma.TransactionClient,
  orgId: string,
  visitId: string,
  eta: Date,
  prev: Date | null,
  now: Date,
  thresholdMin: number,
): Promise<boolean> {
  const v = await tx.petVisit.findFirstOrThrow({
    where: { id: visitId, organizationId: orgId },
    select: { status: true, etaNotifiedEta: true, etaNotifiedAt: true },
  });
  if (v.status === "READY" || v.status === "PICKED_UP") return false;
  const baseline = v.etaNotifiedEta ?? prev;
  if (baseline === null) return false;
  const notify = shouldNotifyEtaChange({
    baselineEta: baseline.getTime(),
    lastNotifiedAt: v.etaNotifiedAt?.getTime() ?? null,
    nextEta: eta.getTime(),
    now: now.getTime(),
    thresholdMin,
  });
  if (!notify) return false;
  await tx.outboxEvent.create({ data: { organizationId: orgId, type: VISIT_ETA_CHANGED_EVENT, payload: { visitId } } });
  await tx.petVisit.update({ where: { id: visitId }, data: { etaNotifiedEta: eta, etaNotifiedAt: now } });
  return true;
}
