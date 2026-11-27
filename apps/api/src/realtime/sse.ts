import { Logger, type MessageEvent } from "@nestjs/common";
import { VisitEventSchema } from "@grooming/contracts";
import { EMPTY, filter as rxFilter, interval, map, merge, mergeMap, of, takeUntil, timer, type Observable } from "rxjs";
import type { VisitEnvelope } from "./channels.js";

const logger = new Logger("Sse");

export const SSE_HEARTBEAT_MS = 25_000;

/**
 * Longest life of any SSE stream (public tracking, owner tracking, staff board).
 * The stream then completes and the client reconnects, so its credential and
 * access are checked again (a revoked staff member, a deleted customer, an
 * expired link). The public stream also ends at its link's expiry if sooner.
 */
export const SSE_MAX_STREAM_MS = 30 * 60_000;

export interface SseOptions {
  heartbeatMs?: number;
  /** Completes the stream after this many ms (default `SSE_MAX_STREAM_MS`; ≤ 0 completes at once). */
  lifetimeMs?: number;
}

/**
 * Maps envelopes to `{ type: env.event.type, data: env.event }` (filter applied first; the event is
 * re-parsed with VisitEventSchema, invalid ones are dropped), merges a heartbeat
 * `{ type: "ping", data: {} }` every heartbeatMs, and completes after `lifetimeMs`.
 */
export function toSse(
  source: Observable<VisitEnvelope>,
  filter: (e: VisitEnvelope) => boolean = () => true,
  opts: SseOptions = {},
): Observable<MessageEvent> {
  const heartbeatMs = opts.heartbeatMs ?? SSE_HEARTBEAT_MS;
  const lifetimeMs = Math.min(opts.lifetimeMs ?? SSE_MAX_STREAM_MS, SSE_MAX_STREAM_MS);
  const events = source.pipe(
    rxFilter(filter),
    mergeMap((env) => {
      // Zod strips unknown keys, so extra fields never reach clients.
      const parsed = VisitEventSchema.safeParse(env.event);
      if (!parsed.success) {
        logger.warn(`dropped invalid visit event: ${parsed.error.message}`);
        return EMPTY;
      }
      return of<MessageEvent>({ type: parsed.data.type, data: parsed.data });
    }),
  );
  const pings = interval(heartbeatMs).pipe(map((): MessageEvent => ({ type: "ping", data: {} })));
  return merge(events, pings).pipe(takeUntil(timer(Math.max(0, lifetimeMs))));
}
