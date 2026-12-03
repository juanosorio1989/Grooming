import { Controller, Get, Param, Req, Sse, type MessageEvent } from "@nestjs/common";
import type { Request } from "express";
import { ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import type { Observable } from "rxjs";
import { IdSchema, TrackViewSchema, type MediaUrl, type TrackView } from "@grooming/contracts";
import { Public } from "../auth/decorators.js";
import { TrackingService } from "./tracking.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);

class TrackViewDto extends createZodDto(TrackViewSchema) {}

/**
 * The public tracking page API, reached from the signed WhatsApp/email link.
 * The token in the path is the only credential: invalid, altered or expired →
 * 401 `LINK_INVALID`; an appointment that is not trackable → 404. Every route
 * shares one rate limit of 120 requests per IP per minute.
 */
@Controller("track")
export class TrackController {
  constructor(private readonly tracking: TrackingService) {}

  @Public()
  @Get(":token")
  @ApiOkResponse({ type: TrackViewDto })
  async view(@Param("token") token: string, @Req() req: Request): Promise<TrackView> {
    const { orgId, appointmentId } = await this.tracking.fromToken(token, req);
    return this.tracking.view(orgId, appointmentId);
  }

  /**
   * SSE of the appointment's channel: wire `VisitEvent`s only (routing fields stripped), a `ping` every 25 s.
   * Ends at the link's expiry or after 30 min (`SSE_MAX_STREAM_MS`), whichever is first.
   */
  @Public()
  @Sse(":token/stream")
  async stream(@Param("token") token: string, @Req() req: Request): Promise<Observable<MessageEvent>> {
    const { orgId, appointmentId, exp } = await this.tracking.fromToken(token, req);
    return this.tracking.stream(orgId, appointmentId, { linkExp: exp });
  }

  /** Presigned GET (600 s) of a READY BEFORE/AFTER/STEP photo of a visit of this appointment whose report is published; else 404. */
  @Public()
  @Get(":token/media/:mediaId")
  async media(@Param("token") token: string, @Param("mediaId", IdPipe) mediaId: string, @Req() req: Request): Promise<MediaUrl> {
    const { orgId, appointmentId } = await this.tracking.fromToken(token, req);
    return this.tracking.mediaUrl(orgId, appointmentId, mediaId);
  }
}
