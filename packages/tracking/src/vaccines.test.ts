import { describe, expect, it } from "vitest";
import { checkVaccines, type VaccineRecord } from "./vaccines";

const rec = (o: Partial<VaccineRecord> = {}): VaccineRecord => ({
  type: "RABIES",
  expiresOn: "2026-12-01",
  verified: true,
  ...o,
});

describe("checkVaccines", () => {
  it("reports a missing type", () => {
    expect(checkVaccines(["RABIES"], [], "2026-12-01")).toEqual({
      ok: false,
      missing: ["RABIES"],
      expired: [],
      unverified: [],
    });
  });

  it("treats the expiry day as valid and the next day as expired", () => {
    expect(checkVaccines(["RABIES"], [rec()], "2026-12-01").ok).toBe(true);
    expect(checkVaccines(["RABIES"], [rec()], "2026-12-02")).toEqual({
      ok: false,
      missing: [],
      expired: ["RABIES"],
      unverified: [],
    });
  });

  it("reports valid but unverified records", () => {
    expect(checkVaccines(["RABIES"], [rec({ verified: false })], "2026-12-01")).toEqual({
      ok: false,
      missing: [],
      expired: [],
      unverified: ["RABIES"],
    });
  });

  it("is ok with one expired and one valid verified record", () => {
    const records = [rec({ expiresOn: "2026-01-01" }), rec({ expiresOn: "2027-01-01" })];
    expect(checkVaccines(["RABIES"], records, "2026-12-01").ok).toBe(true);
  });

  it("is ok when nothing is required", () => {
    expect(checkVaccines([], [], "2026-12-01")).toEqual({
      ok: true,
      missing: [],
      expired: [],
      unverified: [],
    });
  });

  it("throws INVALID_DATE on malformed onDate", () => {
    expect(() => checkVaccines(["RABIES"], [rec()], "2026-1-5")).toThrow("INVALID_DATE");
  });

  it("throws INVALID_DATE on a malformed expiresOn", () => {
    expect(() =>
      checkVaccines(["RABIES"], [rec({ expiresOn: "2026-12-01T00:00:00Z" })], "2026-12-01"),
    ).toThrow("INVALID_DATE");
  });

  it("dedupes required types", () => {
    expect(checkVaccines(["RABIES", "RABIES"], [], "2026-12-01").missing).toEqual(["RABIES"]);
  });

  it("reports unverified when the only verified record is expired", () => {
    const records = [rec({ expiresOn: "2026-01-01" }), rec({ verified: false })];
    expect(checkVaccines(["RABIES"], records, "2026-12-01")).toEqual({
      ok: false,
      missing: [],
      expired: [],
      unverified: ["RABIES"],
    });
  });

  it("reports only the missing type when another is satisfied", () => {
    expect(checkVaccines(["RABIES", "DHPP"], [rec()], "2026-12-01")).toEqual({
      ok: false,
      missing: ["DHPP"],
      expired: [],
      unverified: [],
    });
  });
});
