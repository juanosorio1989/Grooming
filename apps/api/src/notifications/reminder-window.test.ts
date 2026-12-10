import { describe, expect, it } from "vitest";
import { reminderDue } from "./reminder-window.js";

const H = 3_600_000;
const START = Date.UTC(2026, 11, 2, 15, 0, 0);
const LONG_AGO = START - 72 * H;
const appt = (createdAt = LONG_AGO) => ({ startsAt: START, createdAt });

describe("reminderDue", () => {
  it("24h: due at start−24h, due at start−22h+1ms, not due at start−22h", () => {
    expect(reminderDue("24h", appt(), START - 24 * H, 12)).toBe(true);
    expect(reminderDue("24h", appt(), START - 22 * H - 1, 12)).toBe(true);
    expect(reminderDue("24h", appt(), START - 22 * H, 12)).toBe(false);
    expect(reminderDue("24h", appt(), START - 24 * H - 1, 12)).toBe(false);
  });

  it("24h: not due when created 20 h before start", () => {
    expect(reminderDue("24h", appt(START - 20 * H), START - 20 * H + 1, 12)).toBe(false);
    expect(reminderDue("24h", appt(START - 20 * H), START - 23 * H, 12)).toBe(false);
    // Created exactly at start−24h is not "before" it.
    expect(reminderDue("24h", appt(START - 24 * H), START - 23 * H, 12)).toBe(false);
  });

  it("2h: due at start−2h; not due at start−1h", () => {
    expect(reminderDue("2h", appt(), START - 2 * H, 12)).toBe(true);
    expect(reminderDue("2h", appt(), START - H - 1, 12)).toBe(true);
    expect(reminderDue("2h", appt(), START - H, 12)).toBe(false);
    expect(reminderDue("2h", appt(), START - 2 * H - 1, 12)).toBe(false);
  });

  it("2h: not due when created 2.5 h before", () => {
    expect(reminderDue("2h", appt(START - 2.5 * H), START - 1.5 * H, 12)).toBe(false);
    expect(reminderDue("2h", appt(START - 3 * H), START - 1.5 * H, 12)).toBe(false);
    expect(reminderDue("2h", appt(START - 3 * H - 1), START - 1.5 * H, 12)).toBe(true);
  });

  it("not due at local 07:59 or 21:00", () => {
    for (const kind of ["24h", "2h"] as const) {
      const now = START - (kind === "24h" ? 23 : 1.5) * H;
      expect(reminderDue(kind, appt(), now, 7)).toBe(false);
      expect(reminderDue(kind, appt(), now, 21)).toBe(false);
      expect(reminderDue(kind, appt(), now, 8)).toBe(true);
      expect(reminderDue(kind, appt(), now, 20)).toBe(true);
    }
  });
});
