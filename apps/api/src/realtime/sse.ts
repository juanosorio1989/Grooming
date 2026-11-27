import type { MessageEvent } from "@nestjs/common";
import { filter as rxFilter, interval, map, merge, type Observable } from "rxjs";
import type { VisitEnvelope } from "./channels.js";

export const SSE_HEARTBEAT_MS = 25_000;

/** Maps envelopes to `{ type: env.event.type, data: env.event }` (filter applied first) and merges a heartbeat `{ type: "ping", data: {} }` every heartbeatMs. */
export function toSse(
  source: Observable<VisitEnvelope>,
  filter: (e: VisitEnvelope) => boolean = () => true,
  heartbeatMs: number = SSE_HEARTBEAT_MS,
): Observable<MessageEvent> {
  const events = source.pipe(
    rxFilter(filter),
    map((env): MessageEvent => ({ type: env.event.type, data: env.event })),
  );
  const pings = interval(heartbeatMs).pipe(map((): MessageEvent => ({ type: "ping", data: {} })));
  return merge(events, pings);
}
