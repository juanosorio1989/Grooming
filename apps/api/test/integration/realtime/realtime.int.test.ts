import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { firstValueFrom } from "rxjs";
import { apptChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
import { RealtimeService } from "../../../src/realtime/realtime.service.js";
import { createIntegrationApp, resetState } from "../app.js";

const ORG = "org-1";
const APPT = "11111111-1111-4111-8111-111111111111";
const VISIT = "22222222-2222-4222-8222-222222222222";

function envelope(): VisitEnvelope {
  return {
    orgId: ORG,
    locationId: "loc-1",
    date: "2026-11-27",
    staffIds: [],
    event: {
      type: "visit",
      appointmentId: APPT,
      visitId: VISIT,
      step: null,
      stepStatus: null,
      status: "RECEIVED",
      eta: null,
      at: "2026-11-27T10:00:00.000Z",
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function numsub(ctx: Awaited<ReturnType<typeof createIntegrationApp>>, ch: string): Promise<number> {
  const res = (await ctx.redis.pubsub("NUMSUB", ch)) as unknown[];
  return Number(res[1]);
}

describe("RealtimeService (real Redis)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let rt: RealtimeService;

  beforeAll(async () => {
    ctx = await createIntegrationApp();
    rt = ctx.app.get(RealtimeService);
  });
  beforeEach(async () => {
    await resetState(ctx.prisma, ctx.redis);
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it("delivers a published envelope to a stream subscriber", async () => {
    const ch = apptChannel(ORG, APPT);
    const got = firstValueFrom(rt.stream(ch));
    await sleep(100);
    await rt.publish(envelope());
    expect(await got).toEqual(envelope());
  });

  it("shares one Redis subscription between listeners and releases it with the last", async () => {
    const ch = apptChannel(ORG, APPT);
    const a = rt.stream(ch).subscribe();
    const b = rt.stream(ch).subscribe();
    await sleep(150);
    expect(await numsub(ctx, ch)).toBe(1);
    a.unsubscribe();
    await sleep(100);
    expect(await numsub(ctx, ch)).toBe(1);
    b.unsubscribe();
    await sleep(150);
    expect(await numsub(ctx, ch)).toBe(0);
  });

  it("publish resolves without throwing when Redis PUBLISH fails", async () => {
    const spy = vi.spyOn(ctx.redis, "publish").mockRejectedValue(new Error("boom"));
    await expect(rt.publish(envelope())).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
