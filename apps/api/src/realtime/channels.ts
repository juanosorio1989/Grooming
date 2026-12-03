import type { VisitEvent } from "@grooming/contracts";

export const apptChannel = (orgId: string, appointmentId: string) => `org:${orgId}:appt:${appointmentId}`;
export const boardChannel = (orgId: string, locationId: string, date: string) => `org:${orgId}:board:${locationId}:${date}`;

/** Internal envelope on Redis: the wire event plus routing fields that are never sent to clients. */
export interface VisitEnvelope {
  orgId: string;
  locationId: string;
  /** Local YYYY-MM-DD of the segment day. */
  date: string;
  staffIds: string[];
  event: VisitEvent;
}
