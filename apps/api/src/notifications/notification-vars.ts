import type { Prisma } from "@prisma/client";
import type { TemplateVars } from "./templates.js";

/**
 * The vars every appointment template shares: `shop` (location name), `timezone`, `petNames`
 * (visits in `position` order; pass them ordered) and `startsAt`. Null when the appointment has
 * no start time or no named pet: such an appointment gets no message. Used by the dispatcher and
 * the reminder worker.
 */
export function appointmentVars(
  location: { name: string; timezone: string },
  petVisits: { pet: { name: string } | null }[],
  startsAt: Date | null,
): TemplateVars | null {
  const petNames = petVisits.map((v) => v.pet?.name).filter((n): n is string => typeof n === "string");
  if (startsAt === null || petNames.length === 0) return null;
  return { shop: location.name, timezone: location.timezone, petNames, startsAt: startsAt.toISOString() };
}

/** `vars` as stored: undefined keys dropped (JSON has no undefined). */
export function jsonVars(v: TemplateVars): Prisma.InputJsonObject {
  const out: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [k, x] of Object.entries(v) as [string, Prisma.InputJsonValue | null | undefined][]) {
    if (x !== undefined) out[k] = x;
  }
  return out;
}
