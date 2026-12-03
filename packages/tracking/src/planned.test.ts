import { describe, expect, it } from "vitest";
import { MINUTE } from "@grooming/datetime";
import { plannedStages, workStagesOf, type SegmentLike } from "./planned";

const T0 = Date.parse("2026-12-07T14:00:00Z");
const at = (hh: number, mm: number) => T0 + ((hh - 9) * 60 + mm) * MINUTE;

describe("plannedStages", () => {
  const segs: SegmentLike[] = [
    { stage: "GROOM", startsAt: at(10, 0), durationMin: 60 },
    { stage: "BATH", startsAt: at(9, 0), durationMin: 30 },
    { stage: "KENNEL", startsAt: at(8, 50), durationMin: 300 },
  ];

  it("orders by work stage and ignores KENNEL", () => {
    expect(plannedStages(segs)).toEqual([
      { stage: "BATH", plannedStart: at(9, 0), durationMin: 30 },
      { stage: "GROOM", plannedStart: at(10, 0), durationMin: 60 },
    ]);
    expect(workStagesOf(segs)).toEqual(["BATH", "GROOM"]);
  });

  it("throws on a duplicate stage", () => {
    const dup: SegmentLike[] = [
      { stage: "BATH", startsAt: at(9, 0), durationMin: 30 },
      { stage: "BATH", startsAt: at(9, 30), durationMin: 30 },
    ];
    expect(() => plannedStages(dup)).toThrow("DUPLICATE_STAGE");
    expect(() => workStagesOf(dup)).toThrow("DUPLICATE_STAGE");
  });

  it("returns [] for only KENNEL", () => {
    const k: SegmentLike[] = [{ stage: "KENNEL", startsAt: at(9, 0), durationMin: 60 }];
    expect(plannedStages(k)).toEqual([]);
    expect(workStagesOf(k)).toEqual([]);
  });
});
