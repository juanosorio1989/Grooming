import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { firstValueFrom } from "rxjs";
import { apptChannel, boardChannel, type VisitEnvelope } from "../../../src/realtime/channels.js";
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

async function waitFor(cond: () => Promise<boolean>, capMs = 2000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > capMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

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
    await waitFor(async () => (await numsub(ctx, ch)) === 1);
    await rt.publish(envelope());
    expect(await got).toEqual(envelope());
  });

  it("also delivers on the board channel", async () => {
    const ch = boardChannel(ORG, "loc-1", "2026-11-27");
    const got = firstValueFrom(rt.stream(ch));
    await waitFor(async () => (await numsub(ctx, ch)) === 1);
    await rt.publish(envelope());
    expect(await got).toEqual(envelope());
  });

  it("shares one Redis subscription between listeners and releases it with the last", async () => {
    const ch = apptChannel(ORG, APPT);
    const a = rt.stream(ch).subscribe();
    const b = rt.stream(ch).subscribe();
    await waitFor(async () => (await numsub(ctx, ch)) === 1);
    a.unsubscribe();
    await new Promise((r) => setTimeout(r, 100));
    expect(await numsub(ctx, ch)).toBe(1);
    b.unsubscribe();
    await waitFor(async () => (await numsub(ctx, ch)) === 0);
  });

  it("publish resolves without throwing when Redis PUBLISH fails", async () => {
    const spy = vi.spyOn(ctx.redis, "publish").mockRejectedValue(new Error("boom"));
    await expect(rt.publish(envelope())).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("errors the stream when SUBSCRIBE fails and a later stream gets a fresh subscription", async () => {
    const ch = apptChannel(ORG, APPT);
    const sub = (rt as unknown as { getSub(): { subscribe: (...a: unknown[]) => Promise<unknown> } }).getSub();
    const spy = vi.spyOn(sub, "subscribe").mockRejectedValueOnce(new Error("down"));
    await expect(firstValueFrom(rt.stream(ch))).rejects.toThrow("down");
    spy.mockRestore();
    const got = firstValueFrom(rt.stream(ch));
    await waitFor(async () => (await numsub(ctx, ch)) === 1);
    await rt.publish(envelope());
    expect(await got).toEqual(envelope());
  });
});
