import { blockEndFor, type Slot, type WorkStage } from "@grooming/availability";
import { MINUTE } from "@grooming/datetime";

/** The moved work segment: which pet and stage, its new start, employee and resource. */
export interface RetimeChange {
  petId: string;
  stage: WorkStage;
  start: number;
  employeeId: string | null;
  resourceId: string | null;
}

export interface RetimeOptions {
  /** Buffer of a stage's services (max `bufferAfterMin`, as the engine groups them). */
  bufferAfterMin: (serviceIds: string[]) => number;
  pickupGraceMin: number;
}

/**
 * A copy of `slot` with one work segment moved (duration kept), then made engine-consistent again:
 * every work segment of that pet gets its `blockEnd` from `blockEndFor` (Rule B depends on the
 * next segment), a drop-off KENNEL segment ends at the new last work end + `pickupGraceMin`,
 * `readyAt` is the latest work end and, in wait mode, `start` the earliest work start. It never
 * re-checks availability or order: `validatePlan` does that. Throws on an unknown pet or stage.
 */
export function retimeSlot(slot: Slot, change: RetimeChange, opts: RetimeOptions): Slot {
  const pets = slot.pets.map((p) => ({ ...p, segments: p.segments.map((s) => ({ ...s })) }));
  const pet = pets.find((p) => p.petId === change.petId);
  if (!pet) throw new Error(`retimeSlot: unknown pet ${change.petId}`);
  const work = pet.segments.filter((s) => s.stage !== "KENNEL");
  const target = work.find((s) => s.stage === change.stage);
  if (!target) throw new Error(`retimeSlot: pet ${change.petId} has no ${change.stage} segment`);
  target.start = change.start;
  target.end = change.start + target.durationMin * MINUTE;
  target.employeeId = change.employeeId;
  target.resourceId = change.resourceId;
  for (const [i, seg] of work.entries()) {
    seg.blockEnd = blockEndFor({ ...seg, bufferAfterMin: opts.bufferAfterMin(seg.serviceIds) }, work[i + 1] ?? null);
  }
  const lastEnd = Math.max(...work.map((s) => s.end));
  const kennel = slot.bookingMode === "DROP_OFF" ? pet.segments.find((s) => s.stage === "KENNEL") : undefined;
  if (kennel) {
    kennel.end = lastEnd + opts.pickupGraceMin * MINUTE;
    kennel.blockEnd = kennel.end;
    kennel.durationMin = Math.round((kennel.end - kennel.start) / MINUTE);
  }
  const allWork = pets.flatMap((p) => p.segments.filter((s) => s.stage !== "KENNEL"));
  return {
    ...slot,
    start: slot.bookingMode === "WAIT" ? Math.min(...allWork.map((s) => s.start)) : slot.start,
    readyAt: Math.max(...allWork.map((s) => s.end)),
    pets,
  };
}
