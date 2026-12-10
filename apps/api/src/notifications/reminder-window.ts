import { MINUTE } from "@grooming/datetime";

const HOUR = 60 * MINUTE;

export type ReminderKind = "24h" | "2h";

/** Reminders are sent only while the location's local hour is in `[8, 21)`. */
export const REMINDER_FIRST_HOUR = 8;
export const REMINDER_END_HOUR = 21;

/**
 * Per kind: the send window `[start − open, start − close)` and the latest creation time
 * (strictly before `start − createdBefore`). A booking made too close to the start gets no
 * reminder of that kind; outside its window a reminder is never sent late.
 */
const WINDOWS: Readonly<Record<ReminderKind, { open: number; close: number; createdBefore: number }>> = {
  "24h": { open: 24 * HOUR, close: 22 * HOUR, createdBefore: 24 * HOUR },
  "2h": { open: 2 * HOUR, close: 1 * HOUR, createdBefore: 3 * HOUR },
};

/**
 * Whether the `kind` reminder of an appointment is due at `now` (all ms since the epoch).
 * `localHour` is the hour (0–23) of `now` in the appointment location's timezone.
 */
export function reminderDue(kind: ReminderKind, a: { startsAt: number; createdAt: number }, now: number, localHour: number): boolean {
  if (localHour < REMINDER_FIRST_HOUR || localHour >= REMINDER_END_HOUR) return false;
  const w = WINDOWS[kind];
  return now >= a.startsAt - w.open && now < a.startsAt - w.close && a.createdAt < a.startsAt - w.createdBefore;
}
