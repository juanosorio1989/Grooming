import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { errTag } from "./err-tag.js";

describe("errTag", () => {
  it("name only for a plain error; never the message", () => {
    expect(errTag(new Error("connect failed for +13055550100"))).toBe("Error");
    expect(errTag(new RangeError("Invalid time zone specified: x"))).toBe("RangeError");
  });

  it("adds Prisma's code and the SQLSTATE", () => {
    const err = new Prisma.PrismaClientKnownRequestError("secret", { code: "P2010", clientVersion: "6", meta: { code: "40P01" } });
    expect(errTag(err)).toBe("PrismaClientKnownRequestError P2010 40P01");
  });

  it("non-errors", () => {
    expect(errTag(null)).toBe("unknown");
    expect(errTag("boom")).toBe("unknown");
  });
});
