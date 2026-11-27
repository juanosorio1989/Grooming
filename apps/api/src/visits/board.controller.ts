import { Body, Controller, Get, Param, Patch, Query, Req, Sse, type MessageEvent } from "@nestjs/common";
import type { Request } from "express";
import { ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import type { Observable } from "rxjs";
import {
  BoardQuerySchema,
  BoardStreamQuerySchema,
  BoardViewSchema,
  IdSchema,
  SegmentMoveSchema,
  StaffAppointmentViewSchema,
  type AccessClaims,
  type BoardQuery,
  type BoardStreamQuery,
  type BoardView,
  type SegmentMove,
  type StaffAppointmentView,
} from "@grooming/contracts";
import { Principal, StaffAuth } from "../auth/decorators.js";
import { requestMeta } from "../auth/request-meta.js";
import { LocationService } from "../location/location.service.js";
import { boardChannel } from "../realtime/channels.js";
import { RealtimeService } from "../realtime/realtime.service.js";
import { toSse } from "../realtime/sse.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { BoardService } from "./board.service.js";
import { SegmentMoveService } from "./segment-move.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);
const BoardQueryPipe = new ZodValidationPipe(BoardQuerySchema);
const BoardStreamQueryPipe = new ZodValidationPipe(BoardStreamQuerySchema);
const SegmentMovePipe = new ZodValidationPipe(SegmentMoveSchema);

class BoardViewDto extends createZodDto(BoardViewSchema) {}
class StaffAppointmentViewDto extends createZodDto(StaffAppointmentViewSchema) {}

/** The day board, its live stream (SSE) and the per-segment move. */
@Controller("staff")
export class BoardController {
  constructor(
    private readonly board: BoardService,
    private readonly segments: SegmentMoveService,
    private readonly realtime: RealtimeService,
    private readonly tenancy: TenancyService,
    private readonly locations: LocationService,
  ) {}

  /** All staff roles; EMPLOYEE only their own column and no kennels. */
  @StaffAuth()
  @Get("board")
  @ApiOkResponse({ type: BoardViewDto })
  get(@Query(BoardQueryPipe) q: BoardQuery, @Principal() p: AccessClaims): Promise<BoardView> {
    return this.board.get(p, q);
  }

  /**
   * All staff roles; SSE of the default location's board channel for the local `date`
   * (`Authorization` header). EMPLOYEE only receives events of visits with a segment of theirs.
   * Events carry the wire `VisitEvent` only (routing fields stripped); a `ping` every 25 s.
   * Ends after 30 min (`SSE_MAX_STREAM_MS` in `toSse`); the client reconnects and is checked again.
   */
  @StaffAuth()
  @Sse("board/stream")
  async stream(@Query(BoardStreamQueryPipe) q: BoardStreamQuery, @Principal() p: AccessClaims): Promise<Observable<MessageEvent>> {
    const orgId = await this.tenancy.getOrgId();
    const location = await this.locations.getDefault();
    const sub = p.sub;
    const filter = p.role === "EMPLOYEE" ? (e: { staffIds: string[] }) => e.staffIds.includes(sub) : () => true;
    return toSse(this.realtime.stream(boardChannel(orgId, location.id, q.date)), filter);
  }

  /** OWNER, RECEPTION: one work segment to a new start (and optionally employee / resource). */
  @StaffAuth("OWNER", "RECEPTION")
  @Patch("segments/:id")
  @ApiOkResponse({ type: StaffAppointmentViewDto })
  move(
    @Param("id", IdPipe) id: string,
    @Body(SegmentMovePipe) body: SegmentMove,
    @Principal() p: AccessClaims,
    @Req() req: Request,
  ): Promise<StaffAppointmentView> {
    return this.segments.move(p, id, body, requestMeta(req).ip);
  }
}
