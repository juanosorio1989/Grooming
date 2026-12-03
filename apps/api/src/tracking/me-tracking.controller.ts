import { Controller, Get, Param, Sse, type MessageEvent } from "@nestjs/common";
import { ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import type { Observable } from "rxjs";
import { IdSchema, TrackViewSchema, type AccessClaims, type TrackView } from "@grooming/contracts";
import { CustomerAuth, Principal } from "../auth/decorators.js";
import { TrackingService } from "./tracking.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);

class TrackViewDto extends createZodDto(TrackViewSchema) {}

/** Tracking for the signed-in owner: same view and stream as the public link, for their own appointments only (else 404). */
@Controller("me/appointments")
export class MeTrackingController {
  constructor(private readonly tracking: TrackingService) {}

  @CustomerAuth()
  @Get(":id/tracking")
  @ApiOkResponse({ type: TrackViewDto })
  async view(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims): Promise<TrackView> {
    const orgId = await this.tracking.forCustomer(p.sub);
    return this.tracking.view(orgId, id, p.sub);
  }

  /** SSE (`Authorization` header) of the appointment's channel; a `ping` every 25 s; ends after 30 min (`SSE_MAX_STREAM_MS`), the client reconnects. */
  @CustomerAuth()
  @Sse(":id/tracking/stream")
  async stream(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims): Promise<Observable<MessageEvent>> {
    const orgId = await this.tracking.forCustomer(p.sub);
    return this.tracking.stream(orgId, id, { customerId: p.sub });
  }
}
