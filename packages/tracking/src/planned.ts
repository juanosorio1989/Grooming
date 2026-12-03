import type { PlannedStage } from "./eta.js";
import { WORK_STAGE_ORDER, type Ms, type WorkStage } from "./types.js";

export interface SegmentLike {
  stage: WorkStage | "KENNEL";
  startsAt: Ms;
  durationMin: number;
}

/** One PlannedStage per work stage, in WORK_STAGE_ORDER; KENNEL ignored. Two segments of one stage → throws Error("DUPLICATE_STAGE"). */
export function plannedStages(segments: SegmentLike[]): PlannedStage[] {
  const byStage = new Map<WorkStage, SegmentLike>();
  for (const seg of segments) {
    if (seg.stage === "KENNEL") continue;
    if (byStage.has(seg.stage)) throw new Error("DUPLICATE_STAGE");
    byStage.set(seg.stage, seg);
  }
  const out: PlannedStage[] = [];
  for (const stage of WORK_STAGE_ORDER) {
    const seg = byStage.get(stage);
    if (seg) out.push({ stage, plannedStart: seg.startsAt, durationMin: seg.durationMin });
  }
  return out;
}

/** The work stages present, in order (input for buildInitialSteps). */
export function workStagesOf(segments: SegmentLike[]): WorkStage[] {
  return plannedStages(segments).map((p) => p.stage);
}
