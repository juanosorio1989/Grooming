import { describe, expect, it } from "vitest";
import { isReportEditable, REPORT_EDIT_WINDOW_MS, reportEditableUntil } from "./report-lock.js";

const T = new Date("2026-11-27T15:00:00.000Z");

describe("report edit lock", () => {
  it("the window is 24 h", () => {
    expect(REPORT_EDIT_WINDOW_MS).toBe(24 * 3600_000);
  });

  it("editableUntil = publish time + 24 h, null while unpublished", () => {
    expect(reportEditableUntil(null)).toBeNull();
    expect(reportEditableUntil(T)?.toISOString()).toBe("2026-11-28T15:00:00.000Z");
  });

  it("unpublished is always editable; published is editable strictly before publish + 24 h", () => {
    expect(isReportEditable(null, new Date("2030-01-01T00:00:00Z"))).toBe(true);
    expect(isReportEditable(T, new Date(T.getTime() + REPORT_EDIT_WINDOW_MS - 1))).toBe(true);
    expect(isReportEditable(T, new Date(T.getTime() + REPORT_EDIT_WINDOW_MS))).toBe(false);
    expect(isReportEditable(T, new Date(T.getTime() + REPORT_EDIT_WINDOW_MS + 60_000))).toBe(false);
  });
});
