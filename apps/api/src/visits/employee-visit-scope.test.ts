import { describe, expect, it } from "vitest";
import { employeeVisitWhere } from "./employee-visit-scope.js";

describe("employeeVisitWhere", () => {
  it("needs a segment of the employee and hides CANCELLED/NO_SHOW visits, with no day limit", () => {
    expect(employeeVisitWhere("s1")).toEqual({
      status: { notIn: ["CANCELLED", "NO_SHOW"] },
      segments: { some: { staffUserId: "s1" } },
    });
  });
});
