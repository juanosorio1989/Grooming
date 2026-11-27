import { Subject } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitEvent } from "@grooming/contracts";
import type { VisitEnvelope } from "./channels.js";
import { SSE_HEARTBEAT_MS, SSE_MAX_STREAM_MS, toSse } from "./sse.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_V = "22222222-2222-4222-8222-222222222222";

function env(type: VisitEvent["type"], staffId: string): VisitEnvelope {
  return {
    orgId: "o1",
    locationId: "l1",
    date: "2026-11-27",
    staffIds: [staffId],
    event: {
      type,
      appointmentId: ID_A,
      visitId: ID_V,
      step: "BATH",
      stepStatus: "IN_PROGRESS",
      status: "IN_PROGRESS",
      eta: null,
      at: "2026-11-27T10:00:00.000Z",
    },
  };
}

describe("toSse", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("filters envelopes and sends only the wire event", () => {
    const src = new Subject<VisitEnvelope>();
    const out: unknown[] = [];
    const sub = toSse(src, (e) => e.staffIds.includes("s1")).subscribe((m) => out.push(m));
    src.next(env("visit", "s1"));
    src.next(env("segment", "s2"));
    expect(out).toHaveLength(1);
    const msg = out[0] as { type: string; data: Record<string, unknown> };
    expect(msg.type).toBe("visit");
    expect(msg.data).not.toHaveProperty("orgId");
    expect(msg.data).not.toHaveProperty("staffIds");
    expect(msg.data.appointmentId).toBe(ID_A);
    sub.unsubscribe();
  });

  it("strips unknown event keys and drops events that fail the schema", () => {
    const src = new Subject<VisitEnvelope>();
    const out: Array<{ type: string; data: Record<string, unknown> }> = [];
    const sub = toSse(src).subscribe((m) => out.push(m as { type: string; data: Record<string, unknown> }));
    const withExtra = env("visit", "s1");
    (withExtra.event as unknown as Record<string, unknown>).secretNote = "x";
    src.next(withExtra);
    const bad = env("visit", "s1");
    (bad.event as unknown as Record<string, unknown>).visitId = "not-a-uuid";
    src.next(bad);
    src.next(env("segment", "s1"));
    expect(out).toHaveLength(2);
    expect(out[0]?.data).not.toHaveProperty("secretNote");
    expect(out[1]?.type).toBe("segment");
    sub.unsubscribe();
  });

  it("emits a ping heartbeat every heartbeat interval", () => {
    expect(SSE_HEARTBEAT_MS).toBe(25_000);
    const src = new Subject<VisitEnvelope>();
    const out: Array<{ type: string; data: unknown }> = [];
    const sub = toSse(src).subscribe((m) => out.push(m as { type: string; data: unknown }));
    vi.advanceTimersByTime(24_999);
    expect(out).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(out).toEqual([{ type: "ping", data: {} }]);
    sub.unsubscribe();
  });

  it("completes after SSE_MAX_STREAM_MS (30 min) by default, so clients reconnect and are checked again", () => {
    expect(SSE_MAX_STREAM_MS).toBe(30 * 60_000);
    const src = new Subject<VisitEnvelope>();
    let done = false;
    const sub = toSse(src).subscribe({ complete: () => (done = true) });
    vi.advanceTimersByTime(SSE_MAX_STREAM_MS - 1);
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    expect(done).toBe(true);
    sub.unsubscribe();
  });

  it("a shorter lifetime ends the stream earlier; events before it still pass", () => {
    const src = new Subject<VisitEnvelope>();
    const out: unknown[] = [];
    let done = false;
    const sub = toSse(src, undefined, { lifetimeMs: 1_000 }).subscribe({ next: (m) => out.push(m), complete: () => (done = true) });
    src.next(env("visit", "s1"));
    vi.advanceTimersByTime(999);
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    expect(done).toBe(true);
    src.next(env("visit", "s1"));
    expect(out).toHaveLength(1);
    sub.unsubscribe();
  });

  it("a lifetime of 0 or less completes at once", () => {
    let done = false;
    const sub = toSse(new Subject<VisitEnvelope>(), undefined, { lifetimeMs: -5 }).subscribe({ complete: () => (done = true) });
    vi.advanceTimersByTime(0);
    expect(done).toBe(true);
    sub.unsubscribe();
  });
});
