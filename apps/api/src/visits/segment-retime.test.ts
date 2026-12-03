import type { Slot } from "@grooming/availability";
import { describe, expect, it } from "vitest";
import { retimeSlot } from "./segment-retime.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T13:00:00.000Z");
const PET = "pet-1";
const E1 = "emp-1";
const E2 = "emp-2";
const BATH = "svc-bath";
const GROOM = "svc-groom";
const K1 = "kennel-1";
const buffers: Record<string, number> = { [BATH]: 15, [GROOM]: 0 };
const opts = { bufferAfterMin: (ids: string[]) => Math.max(0, ...ids.map((id) => buffers[id] ?? 0)), pickupGraceMin: 60 };

/** Drop-off at T0: BATH (E1) 10-70, GROOM (E1) 70-160 back to back (BATH buffer dropped), kennel 0-220. */
function dropOff(): Slot {
  return {
    start: T0,
    readyAt: T0 + 160 * MIN,
    bookingMode: "DROP_OFF",
    pets: [
      {
        petId: PET,
        priceCents: 9500,
        segments: [
          { petId: PET, stage: "BATH", serviceIds: [BATH], employeeId: E1, resourceId: "tub", start: T0 + 10 * MIN, end: T0 + 70 * MIN, blockEnd: T0 + 70 * MIN, durationMin: 60, priceCents: 4500 },
          { petId: PET, stage: "GROOM", serviceIds: [GROOM], employeeId: E1, resourceId: null, start: T0 + 70 * MIN, end: T0 + 160 * MIN, blockEnd: T0 + 160 * MIN, durationMin: 90, priceCents: 5000 },
          { petId: PET, stage: "KENNEL", serviceIds: [], employeeId: null, resourceId: K1, start: T0, end: T0 + 220 * MIN, blockEnd: T0 + 220 * MIN, durationMin: 220, priceCents: 0 },
        ],
      },
    ],
  };
}

describe("retimeSlot", () => {
  it("moves GROOM 30 min later (same employee): duration kept, BATH's buffer comes back, kennel and readyAt follow the new end", () => {
    const out = retimeSlot(dropOff(), { petId: PET, stage: "GROOM", start: T0 + 100 * MIN, employeeId: E1, resourceId: null }, opts);
    const [bath, groom, kennel] = out.pets[0]!.segments;
    expect(groom).toMatchObject({ start: T0 + 100 * MIN, end: T0 + 190 * MIN, blockEnd: T0 + 190 * MIN, durationMin: 90, employeeId: E1 });
    expect(bath?.blockEnd).toBe(T0 + 85 * MIN);
    expect(kennel).toMatchObject({ start: T0, end: T0 + 250 * MIN, blockEnd: T0 + 250 * MIN, durationMin: 250 });
    expect(out.readyAt).toBe(T0 + 190 * MIN);
    expect(out.start).toBe(T0);
  });

  it("another employee and resource are applied; the input slot is not mutated", () => {
    const input = dropOff();
    const out = retimeSlot(input, { petId: PET, stage: "BATH", start: T0 + 10 * MIN, employeeId: E2, resourceId: "tub-2" }, opts);
    expect(out.pets[0]!.segments[0]).toMatchObject({ employeeId: E2, resourceId: "tub-2", blockEnd: T0 + 85 * MIN });
    expect(input.pets[0]!.segments[0]).toMatchObject({ employeeId: E1, resourceId: "tub" });
  });

  it("wait mode: moving the first segment moves the slot start; no kennel is touched", () => {
    const base = dropOff();
    const wait: Slot = { ...base, bookingMode: "WAIT", start: T0 + 10 * MIN, pets: [{ ...base.pets[0]!, segments: base.pets[0]!.segments.slice(0, 2) }] };
    const out = retimeSlot(wait, { petId: PET, stage: "BATH", start: T0 + 15 * MIN, employeeId: E1, resourceId: "tub" }, opts);
    expect(out.start).toBe(T0 + 15 * MIN);
    expect(out.pets[0]!.segments).toHaveLength(2);
  });

  it("an unknown pet or stage throws", () => {
    expect(() => retimeSlot(dropOff(), { petId: "x", stage: "BATH", start: T0, employeeId: E1, resourceId: null }, opts)).toThrow();
    expect(() => retimeSlot(dropOff(), { petId: PET, stage: "DRY", start: T0, employeeId: E1, resourceId: null }, opts)).toThrow();
  });
});
