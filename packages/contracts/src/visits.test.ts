import { describe, expect, it } from "vitest";
import {
  CheckInResultSchema,
  CheckInSchema,
  CheckOutResultSchema,
  CheckOutSchema,
  PaymentViewSchema,
  MyVisitsQuerySchema,
  ObservationCreateSchema,
  ReportPatchSchema,
  StaffVisitViewSchema,
  StepCorrectionSchema,
  StepWriteSchema,
} from "./visits";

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

const REF = "0194b2a0-0000-4000-8000-0000000000aa";

describe("StepWriteSchema", () => {
  it("accepts START/SKIP with a stage and READY without one", () => {
    expect(StepWriteSchema.parse({ action: "START", stage: "BATH", clientRef: REF })).toEqual({ action: "START", stage: "BATH", clientRef: REF });
    expect(StepWriteSchema.parse({ action: "SKIP", stage: "GROOM", reason: " owner in a hurry ", clientRef: REF }).reason).toBe("owner in a hurry");
    expect(StepWriteSchema.parse({ action: "READY", clientRef: REF, performedBy: V1, occurredAt: "2026-11-27T15:00:00.000Z" }).action).toBe("READY");
  });

  it("rejects START/SKIP without a stage, READY with one, SKIP without (or with a blank) reason", () => {
    expect(StepWriteSchema.safeParse({ action: "START", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "SKIP", reason: "x", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "READY", stage: "BATH", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "SKIP", stage: "BATH", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "SKIP", stage: "BATH", reason: "  ", clientRef: REF }).success).toBe(false);
  });

  it("rejects stages RECEIVED/READY, a missing or non-uuid clientRef, unknown keys and a 201-char reason", () => {
    expect(StepWriteSchema.safeParse({ action: "START", stage: "RECEIVED", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "START", stage: "READY", clientRef: REF }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "START", stage: "BATH" }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "START", stage: "BATH", clientRef: "abc" }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "START", stage: "BATH", clientRef: REF, extra: 1 }).success).toBe(false);
    expect(StepWriteSchema.safeParse({ action: "SKIP", stage: "BATH", clientRef: REF, reason: "x".repeat(201) }).success).toBe(false);
  });
});

describe("StepCorrectionSchema", () => {
  it("accepts any one key, including null times", () => {
    expect(StepCorrectionSchema.parse({ startedAt: "2026-11-27T15:00:00.000Z" })).toEqual({ startedAt: "2026-11-27T15:00:00.000Z" });
    expect(StepCorrectionSchema.parse({ finishedAt: null })).toEqual({ finishedAt: null });
    expect(StepCorrectionSchema.parse({ performedBy: V1 })).toEqual({ performedBy: V1 });
  });

  it("rejects an empty body and unknown keys", () => {
    expect(StepCorrectionSchema.safeParse({}).success).toBe(false);
    expect(StepCorrectionSchema.safeParse({ startedAt: null, extra: 1 }).success).toBe(false);
  });
});

describe("ObservationCreateSchema", () => {
  const ref = "0194b2a0-0000-4000-8000-0000000000aa";
  it("accepts kind, severity, clientRef; trims the note; rejects unknown keys and a 501-char note", () => {
    expect(ObservationCreateSchema.parse({ kind: "MATTING", severity: "LOW", note: " knots ", clientRef: ref }).note).toBe("knots");
    expect(ObservationCreateSchema.safeParse({ kind: "MATTING", severity: "LOW", clientRef: ref, extra: 1 }).success).toBe(false);
    expect(ObservationCreateSchema.safeParse({ kind: "MATTING", severity: "LOW", clientRef: ref, note: "x".repeat(501) }).success).toBe(false);
    expect(ObservationCreateSchema.safeParse({ kind: "BITES", severity: "LOW", clientRef: ref }).success).toBe(false);
    expect(ObservationCreateSchema.safeParse({ kind: "MATTING", severity: "LOW" }).success).toBe(false);
  });
});

describe("ReportPatchSchema", () => {
  it("needs at least one key; null clears; nextVisitWeeks 1..52; strict", () => {
    expect(ReportPatchSchema.safeParse({}).success).toBe(false);
    expect(ReportPatchSchema.parse({ summaryNote: null })).toEqual({ summaryNote: null });
    expect(ReportPatchSchema.parse({ nextVisitWeeks: 6 })).toEqual({ nextVisitWeeks: 6 });
    expect(ReportPatchSchema.safeParse({ nextVisitWeeks: 0 }).success).toBe(false);
    expect(ReportPatchSchema.safeParse({ nextVisitWeeks: 53 }).success).toBe(false);
    expect(ReportPatchSchema.safeParse({ summaryNote: "x".repeat(2001) }).success).toBe(false);
    expect(ReportPatchSchema.safeParse({ summaryNote: "ok", extra: 1 }).success).toBe(false);
  });
});

describe("MyVisitsQuerySchema", () => {
  it("accepts an optional ISO date; rejects bad dates and unknown keys", () => {
    expect(MyVisitsQuerySchema.parse({})).toEqual({});
    expect(MyVisitsQuerySchema.parse({ date: "2026-11-27" })).toEqual({ date: "2026-11-27" });
    expect(MyVisitsQuerySchema.safeParse({ date: "2026-02-30" }).success).toBe(false);
    expect(MyVisitsQuerySchema.safeParse({ date: "2026-11-27", x: "1" }).success).toBe(false);
  });
});

describe("CheckOutSchema", () => {
  it("defaults pets and payments to [] and trims pickedUpByName", () => {
    expect(CheckOutSchema.parse({ payments: [{ amountCents: 4000, method: "CASH", clientRef: V2 }] }).pets).toEqual([]);
    const r = CheckOutSchema.parse({ pets: [{ visitId: V1, pickedUpByName: "  Ana  " }] });
    expect(r).toEqual({ pets: [{ visitId: V1, pickedUpByName: "Ana" }], payments: [] });
  });

  it("lower-cases payments[].clientRef, so a retry with an upper-case key is the same key", () => {
    const upper = "0194B2A0-0000-7000-8000-00000000ABCD";
    const r = CheckOutSchema.parse({ payments: [{ amountCents: 4000, method: "CASH", clientRef: upper }] });
    expect(r.payments[0]!.clientRef).toBe(upper.toLowerCase());
    expect(CheckOutSchema.safeParse({ payments: [{ amountCents: 4000, method: "CASH", clientRef: "NOT-A-UUID" }] }).success).toBe(false);
  });

  it("rejects an empty body and empty lists", () => {
    expect(CheckOutSchema.safeParse({}).success).toBe(false);
    expect(CheckOutSchema.safeParse({ pets: [], payments: [] }).success).toBe(false);
  });

  it("rejects unknown keys, a blank or long name, bad amounts and methods, and too many entries", () => {
    expect(CheckOutSchema.safeParse({ pets: [{ visitId: V1, pickedUpByName: "Ana" }], tip: 1 }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ pets: [{ visitId: V1, pickedUpByName: "Ana", phone: "1" }] }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ pets: [{ visitId: V1, pickedUpByName: "   " }] }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ pets: [{ visitId: V1, pickedUpByName: "x".repeat(81) }] }).success).toBe(false);
    for (const amountCents of [0, -1, 1.5, 10_000_001]) {
      expect(CheckOutSchema.safeParse({ payments: [{ amountCents, method: "CASH", clientRef: V2 }] }).success).toBe(false);
    }
    expect(CheckOutSchema.safeParse({ payments: [{ amountCents: 100, method: "CARD", clientRef: V2 }] }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ payments: [{ amountCents: 100, method: "CASH", clientRef: V2, card: "4242" }] }).success).toBe(false);
    const pay = { amountCents: 100, method: "ZELLE", clientRef: V2 };
    expect(CheckOutSchema.safeParse({ payments: Array(5).fill(pay) }).success).toBe(true);
    expect(CheckOutSchema.safeParse({ payments: Array(6).fill(pay) }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ payments: [{ amountCents: 100, method: "CASH" }] }).success).toBe(false);
    expect(CheckOutSchema.safeParse({ payments: [{ amountCents: 100, method: "CASH", clientRef: "x" }] }).success).toBe(false);
    const pet = { visitId: V1, pickedUpByName: "Ana" };
    expect(CheckOutSchema.safeParse({ pets: Array(5).fill(pet) }).success).toBe(false);
  });
});

describe("CheckOutResultSchema", () => {
  it("parses a result with a payment view", () => {
    const payment = { id: V2, amountCents: 4000, method: "CARD_EXTERNAL", recordedBy: V1, recordedAt: "2026-11-20T15:00:00.000Z", clientRef: V1 };
    expect(PaymentViewSchema.parse(payment)).toEqual(payment);
    const r = { appointmentStatus: "COMPLETED", visits: [], payments: [payment], totalDueCents: 9500, totalPaidCents: 4000 };
    expect(CheckOutResultSchema.parse(r)).toEqual(r);
  });
});
