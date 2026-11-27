import { Injectable, NotFoundException, UnauthorizedException, type MessageEvent } from "@nestjs/common";
import type { Request } from "express";
import type { Observable } from "rxjs";
import type { MediaUrl, TrackView } from "@grooming/contracts";
import { requestMeta } from "../auth/request-meta.js";
import { assertActiveCustomer } from "../customers/active-customer.js";
import { StorageService } from "../media/storage.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RateLimitService } from "../rate-limit/rate-limit.service.js";
import { apptChannel } from "../realtime/channels.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { SSE_MAX_STREAM_MS, toSse } from "../realtime/sse.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { TrackingLinkService } from "./tracking-link.service.js";
import { assertTrackable, REPORT_MEDIA_KINDS, trackView } from "./track-view.js";

/** Public tracking routes: requests per IP per window (spec: 120 per minute). */
export const TRACK_RATE_LIMIT = { limit: 120, windowSec: 60 };

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
const linkInvalid = () => new UnauthorizedException({ code: "LINK_INVALID", message: "This link is invalid or has expired" });

/** Shared logic of the public (`/track/:token`) and owner (`/me/appointments/:id/tracking`) tracking routes. */
@Injectable()
export class TrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly links: TrackingLinkService,
    private readonly rateLimit: RateLimitService,
    private readonly realtime: RealtimeService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Public routes: rate limit by IP (429 `RATE_LIMITED`), then the token (401
   * `LINK_INVALID`). The appointment id comes only from a verified token.
   */
  async fromToken(token: string, req: Request): Promise<{ orgId: string; appointmentId: string; exp: Date }> {
    const ip = requestMeta(req).ip ?? "unknown";
    await this.rateLimit.enforce(`track:ip:${this.rateLimit.hashKeyPart(ip)}`, TRACK_RATE_LIMIT.limit, TRACK_RATE_LIMIT.windowSec);
    const claims = this.links.verify(token);
    if (!claims) throw linkInvalid();
    return { orgId: await this.tenancy.getOrgId(), appointmentId: claims.appointmentId, exp: claims.exp };
  }

  /** Owner routes: an active customer (else 401); the appointment must be theirs (else 404). */
  async forCustomer(customerId: string): Promise<string> {
    const orgId = await this.tenancy.getOrgId();
    await assertActiveCustomer(this.prisma, orgId, customerId);
    return orgId;
  }

  view(orgId: string, appointmentId: string, customerId?: string): Promise<TrackView> {
    return trackView(this.prisma, orgId, appointmentId, customerId);
  }

  /**
   * SSE of the appointment channel (checked trackable first); only events of this appointment pass.
   * Ends after `SSE_MAX_STREAM_MS`, or at `linkExp` (public link expiry) if sooner; the client reconnects.
   */
  async stream(orgId: string, appointmentId: string, opts: { customerId?: string; linkExp?: Date } = {}): Promise<Observable<MessageEvent>> {
    await assertTrackable(this.prisma, orgId, appointmentId, opts.customerId);
    const lifetimeMs = opts.linkExp ? Math.min(opts.linkExp.getTime() - Date.now(), SSE_MAX_STREAM_MS) : SSE_MAX_STREAM_MS;
    return toSse(this.realtime.stream(apptChannel(orgId, appointmentId)), (e) => e.orgId === orgId && e.event.appointmentId === appointmentId, { lifetimeMs });
  }

  /** READY BEFORE/AFTER/STEP media of a live pet on a visit of this (trackable) appointment whose report is published, else 404. */
  async mediaUrl(orgId: string, appointmentId: string, mediaId: string): Promise<MediaUrl> {
    await assertTrackable(this.prisma, orgId, appointmentId);
    const row = await this.prisma.media.findFirst({
      where: {
        id: mediaId,
        organizationId: orgId,
        status: "READY",
        kind: { in: [...REPORT_MEDIA_KINDS] },
        visit: { appointmentId, organizationId: orgId, reportPublishedAt: { not: null } },
        // The pet must be live: a soft-deleted pet's photos are no longer served.
        pet: { deletedAt: null },
      },
      select: { objectKey: true },
    });
    if (!row) throw notFound();
    const get = await this.storage.presignGet(row.objectKey);
    return { url: get.url, expiresAt: get.expiresAt.toISOString() };
  }
}
