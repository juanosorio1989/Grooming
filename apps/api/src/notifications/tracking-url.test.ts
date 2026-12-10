import { describe, expect, it } from "vitest";
import { trackingUrl } from "./tracking-url.js";

describe("trackingUrl", () => {
  it("is <webOrigin>/t/<token>", () => {
    expect(trackingUrl("https://wagcast.com", "v1.a.b.c")).toBe("https://wagcast.com/t/v1.a.b.c");
  });

  it("drops one trailing slash from the origin", () => {
    expect(trackingUrl("https://x.com/", "tok")).toBe("https://x.com/t/tok");
  });
});
