import type { AppointmentStatus, PetVisitStatus } from "@prisma/client";
import type { SmsTemplateKey } from "./templates.js";

/** The current state a notification depends on; read fresh from the database by the caller. */
export interface RelevanceState {
  customerDeleted: boolean;
  /** `startsAt` = `appointmentStartsAt` (null when the appointment has no times). Appointment templates only. */
  appointment?: { status: AppointmentStatus; startsAt: Date | null } | null;
  /** Visit templates only. */
  visit?: { status: PetVisitStatus } | null;
}

const ETA_STATUSES: ReadonlySet<PetVisitStatus> = new Set(["RECEIVED", "IN_PROGRESS"]);
/** The pet is in the shop: a "received" notice still means something. */
const IN_SHOP_STATUSES: ReadonlySet<PetVisitStatus> = new Set(["RECEIVED", "IN_PROGRESS", "READY"]);

/**
 * The event table's enqueue rule (`docs/api/notifications.md#events`): whether a message of `key`
 * is still worth sending given the current state. The dispatcher uses it to enqueue or skip; the
 * sender calls it again at send time. A deleted customer, or missing state, is never relevant.
 * Reminder start-time checks (`startsAtEpoch`) are the sender's, not this function's.
 */
export function isRelevant(key: SmsTemplateKey, s: RelevanceState, now: Date): boolean {
  if (s.customerDeleted) return false;
  const appt = s.appointment ?? null;
  const visit = s.visit ?? null;
  const startsInFuture = appt?.startsAt != null && appt.startsAt.getTime() > now.getTime();
  switch (key) {
    case "appointment.confirmed":
    case "appointment.changed":
      // IN_SHOP moves are covered by the ETA notice; a start already past is old news (ruling R21).
      return appt?.status === "BOOKED" && startsInFuture;
    case "appointment.reminder_24h":
    case "appointment.reminder_2h":
      return appt?.status === "BOOKED" && startsInFuture;
    case "appointment.cancelled":
      return appt?.status === "CANCELLED" && startsInFuture;
    case "visit.received":
      // Ruling R21: not once the pet is picked up (or the visit never started).
      return visit !== null && IN_SHOP_STATUSES.has(visit.status);
    case "visit.eta_changed":
      return visit !== null && ETA_STATUSES.has(visit.status);
    case "visit.ready":
      return visit?.status === "READY";
    case "customer.identity_linked":
      return true;
  }
}
