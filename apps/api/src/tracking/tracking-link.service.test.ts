import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Env } from "../config/env.js";
import type { PrismaService } from "../prisma/prisma.service.js";
import type { TenancyService } from "../tenancy/tenancy.service.js";
import { testEnv } from "../../test/support/test-env.js";
import { TrackingLinkService } from "./tracking-link.service.js";

const ID = "0194b2a0-0000-7000-8000-000000000001";
const NOW = new Date("2026-03-07T20:00:00.000Z");
const EXP = new Date("2026-03-15T03:59:59.999Z");

const make = (env: Env = testEnv()) => new TrackingLinkService(env, {} as PrismaService, {} as TenancyService);

describe("TrackingLinkService", () => {
  it("signs v1.<id>.<expSec>.<base64url sig> and verifies the round trip", () => {
    const svc = make();
    const token = svc.sign(ID, EXP);
    expect(token).toMatch(/^v1\.[0-9a-f-]{36}\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(token.split(".")[2]).toBe(String(Math.floor(EXP.getTime() / 1000)));
    expect(svc.verify(token, NOW)).toEqual({ appointmentId: ID, exp: new Date(Math.floor(EXP.getTime() / 1000) * 1000) });
  });

  it("rejects a signature with any one character changed", () => {
    const svc = make();
    const token = svc.sign(ID, EXP);
    const sig = token.slice(token.lastIndexOf(".") + 1);
    const head = token.slice(0, token.lastIndexOf(".") + 1);
    for (let i = 0; i < sig.length; i++) {
      const c = sig[i] === "A" ? "B" : "A";
      expect(svc.verify(head + sig.slice(0, i) + c + sig.slice(i + 1), NOW)).toBeNull();
    }
  });

  it("rejects a changed appointment id or expiry, bad formats, and another secret", () => {
    const svc = make();
    const token = svc.sign(ID, EXP);
    const [, , exp, sig] = token.split(".");
    expect(svc.verify(`v1.0194b2a0-0000-7000-8000-000000000002.${exp}.${sig}`, NOW)).toBeNull();
    expect(svc.verify(`v1.${ID}.${Number(exp) + 1}.${sig}`, NOW)).toBeNull();
    expect(svc.verify(`v2.${ID}.${exp}.${sig}`, NOW)).toBeNull();
    expect(svc.verify(`${token}.x`, NOW)).toBeNull();
    expect(svc.verify("", NOW)).toBeNull();
    expect(svc.verify(`v1.not-a-uuid.${exp}.${sig}`, NOW)).toBeNull();
    const other = make(testEnv({ TRACKING_LINK_SECRET: randomBytes(32).toString("base64") }));
    expect(other.verify(token, NOW)).toBeNull();
  });

  it("rejects a token at or after its expiry", () => {
    const svc = make();
    const token = svc.sign(ID, EXP);
    const expSec = Math.floor(EXP.getTime() / 1000);
    expect(svc.verify(token, new Date(expSec * 1000 - 1))).toEqual({ appointmentId: ID, exp: new Date(expSec * 1000) });
    expect(svc.verify(token, new Date(expSec * 1000))).toBeNull();
    expect(svc.verify(token, new Date(expSec * 1000 + 60_000))).toBeNull();
  });

  it("expiryFor: end of the local day + 7 days, across the DST change", () => {
    const svc = make();
    // 2026-03-07 15:00 EST (UTC-5); DST starts 2026-03-08, so 2026-03-14 23:59:59.999 is EDT (UTC-4).
    expect(svc.expiryFor(new Date("2026-03-07T20:00:00.000Z"), "America/New_York").toISOString()).toBe("2026-03-15T03:59:59.999Z");
    // Late evening local time stays on the same local day.
    expect(svc.expiryFor(new Date("2026-11-28T04:30:00.000Z"), "America/New_York").toISOString()).toBe("2026-12-05T04:59:59.999Z");
  });
});
