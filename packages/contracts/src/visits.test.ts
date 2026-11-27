import { describe, expect, it } from "vitest";
import { CheckInResultSchema, CheckInSchema, StaffVisitViewSchema } from "./visits";

const V1 = "0194b2a0-0000-7000-8000-000000000001";
const V2 = "0194b2a0-0000-7000-8000-000000000002";

describe("CheckInSchema", () => {
  it("accepts a minimal pet and defaults verifyVaccineIds to []", () => {
    const r = CheckInSchema.parse({ pets: [{ visitId: V1 }] });
    expect(r.pets[0]?.verifyVaccineIds).toEqual([]);
  });

  it("accepts weight, kennel, verifications and a price adjust with reason", () => {
    const body = {
      pets: [{ visitId: V1, weightG: 25_000, kennelResourceId: V2, verifyVaccineIds: [V2], priceAdjust: { cents: -500, reason: " matting " } }],
    };
    const r = CheckInSchema.parse(body);
    expect(r.pets[0]?.priceAdjust).toEqual({ cents: -500, reason: "matting" });
  });

  it("rejects a priceAdjust without reason or with a blank one", () => {
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, priceAdjust: { cents: 1500 } }] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, priceAdjust: { cents: 1500, reason: "  " } }] }).success).toBe(false);
  });

  it("rejects 0 or 5 pets, unknown keys, and out-of-range values", () => {
    expect(CheckInSchema.safeParse({ pets: [] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: Array.from({ length: 5 }, () => ({ visitId: V1 })) }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, extra: 1 }] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1 }], extra: 1 }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, weightG: 0 }] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, weightG: 150_001 }] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, priceAdjust: { cents: 100_001, reason: "x" } }] }).success).toBe(false);
    expect(CheckInSchema.safeParse({ pets: [{ visitId: V1, verifyVaccineIds: Array.from({ length: 11 }, () => V2) }] }).success).toBe(false);
  });
});

describe("CheckInResultSchema", () => {
  it("parses a result with one visit", () => {
    const visit = {
      id: V1,
      appointmentId: V2,
      petId: V2,
      petName: "Max",
      status: "RECEIVED",
      sizeClass: "M",
      etaAt: "2026-11-27T15:00:00.000Z",
      readyAt: null,
      pickedUpAt: null,
      kennelResourceId: null,
      kennelConflict: false,
      priceCentsQuoted: 4500,
      priceCentsFinal: null,
      steps: [
        { stage: "RECEIVED", sort: 0, status: "DONE", startedAt: "2026-11-27T14:00:00.000Z", finishedAt: "2026-11-27T14:00:00.000Z", performedBy: { id: V1, displayName: "Staff" }, skipReason: null },
      ],
    };
    expect(StaffVisitViewSchema.parse(visit)).toEqual(visit);
    const result = { appointmentStatus: "IN_SHOP", pets: [{ visit, sizeClassChanged: false, requote: null, vaccines: { ok: true, missing: [], expired: [], unverified: [] } }] };
    expect(CheckInResultSchema.parse(result)).toEqual(result);
  });
});
