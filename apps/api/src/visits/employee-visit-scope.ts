import type { PetVisitStatus, Prisma } from "@prisma/client";

/** Visit statuses an EMPLOYEE never sees (plan 05 "Decisions": EMPLOYEE visit scope). */
export const EMPLOYEE_HIDDEN_VISIT_STATUSES: readonly PetVisitStatus[] = ["CANCELLED", "NO_SHOW"];

/**
 * The EMPLOYEE visit scope, as a `PetVisit` where-fragment: the visit has a
 * segment with `staff_user_id = staffId` and is not `CANCELLED`/`NO_SHOW`.
 * No day limit, so an offline queue that syncs late still lands. The caller
 * adds `id` and `organizationId`. This is the one definition; media and the
 * visit module (Task 6 `VisitAccess`) reuse it.
 */
export function employeeVisitWhere(staffId: string): Prisma.PetVisitWhereInput {
  return {
    status: { notIn: [...EMPLOYEE_HIDDEN_VISIT_STATUSES] },
    segments: { some: { staffUserId: staffId } },
  };
}
