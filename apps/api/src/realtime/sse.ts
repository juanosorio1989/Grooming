import { Logger, type MessageEvent } from "@nestjs/common";
import { VisitEventSchema } from "@grooming/contracts";
import { EMPTY, filter as rxFilter, interval, map, merge, mergeMap, of, type Observable } from "rxjs";
import type { VisitEnvelope } from "./channels.js";

const logger = new Logger("Sse");

export const SSE_HEARTBEAT_MS = 25_000;

/** Maps envelopes to `{ type: env.event.type, data: env.event }` (filter applied first; the event is re-parsed with VisitEventSchema, invalid ones are dropped) and merges a heartbeat `{ type: "ping", data: {} }` every heartbeatMs. */
export function toSse(
  source: Observable<VisitEnvelope>,
  filter: (e: VisitEnvelope) => boolean = () => true,
  heartbeatMs: number = SSE_HEARTBEAT_MS,
): Observable<MessageEvent> {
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
  return merge(events, pings);
}
