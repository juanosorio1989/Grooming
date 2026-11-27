import { Inject, Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import type { Redis } from "ioredis";
import { EMPTY, Observable, Subject } from "rxjs";
import { REDIS } from "../redis/redis.module.js";
import { apptChannel, boardChannel, type VisitEnvelope } from "./channels.js";

interface Entry {
  subject: Subject<VisitEnvelope>;
  listeners: number;
}

@Injectable()
export class RealtimeService implements OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  private sub: Redis | undefined;
  private destroyed = false;
  private readonly channels = new Map<string, Entry>();
  /** Serializes SUBSCRIBE/UNSUBSCRIBE so a quick leave/join cannot reorder them. */
  private chain: Promise<void> = Promise.resolve();

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** PUBLISH the envelope JSON on apptChannel and boardChannel. Errors are logged, never thrown. */
  async publish(env: VisitEnvelope): Promise<void> {
    try {
      const json = JSON.stringify(env);
      await Promise.all([
        this.redis.publish(apptChannel(env.orgId, env.event.appointmentId), json),
        this.redis.publish(boardChannel(env.orgId, env.locationId, env.date), json),
      ]);
    } catch (err) {
      this.logger.error(`realtime publish failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One shared subscriber connection, SUBSCRIBE on first listener, UNSUBSCRIBE when the last one leaves. */
  stream(channel: string): Observable<VisitEnvelope> {
    if (this.destroyed) return EMPTY;
    return new Observable<VisitEnvelope>((subscriber) => {
      if (this.destroyed) {
        subscriber.complete();
        return undefined;
      }
      let entry = this.channels.get(channel);
      if (!entry) {
        const fresh: Entry = { subject: new Subject<VisitEnvelope>(), listeners: 0 };
        entry = fresh;
        this.channels.set(channel, fresh);
        this.enqueue(async () => {
          try {
            await this.getSub().subscribe(channel);
          } catch (err) {
            // A failed SUBSCRIBE must not leave a dead stream: drop the entry and error listeners so clients fall back to polling.
            if (this.channels.get(channel) === fresh) this.channels.delete(channel);
            fresh.subject.error(err);
            throw err;
          }
        });
      }
      const current = entry;
      current.listeners++;
      const inner = current.subject.subscribe(subscriber);
      return () => {
        inner.unsubscribe();
        if (this.channels.get(channel) !== current) return;
        if (--current.listeners > 0) return;
        this.channels.delete(channel);
        current.subject.complete();
        this.enqueue(() => this.getSub().unsubscribe(channel).then(() => undefined));
      };
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    for (const e of this.channels.values()) e.subject.complete();
    this.channels.clear();
    await this.chain;
    if (this.sub) {
      const sub = this.sub;
      this.sub = undefined;
      await sub.quit().catch(() => sub.disconnect());
    }
  }

  private enqueue(op: () => Promise<void>): void {
    this.chain = this.chain.then(op).catch((err: unknown) => {
      this.logger.error(`realtime subscription failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private getSub(): Redis {
    if (!this.sub) {
      this.sub = this.redis.duplicate();
      this.sub.on("message", (channel: string, message: string) => {
        const entry = this.channels.get(channel);
        if (!entry) return;
        try {
          entry.subject.next(JSON.parse(message) as VisitEnvelope);
        } catch {
          this.logger.warn(`realtime: dropped malformed message on ${channel}`);
        }
      });
      this.sub.on("error", (err: Error) => this.logger.error(`realtime subscriber error: ${err.message}`));
    }
    return this.sub;
  }
}
