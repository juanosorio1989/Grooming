import { Body, Controller, HttpCode, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import { CheckInResultSchema, CheckInSchema, IdSchema, type AccessClaims, type CheckIn, type CheckInResult } from "@grooming/contracts";
import { Principal, StaffAuth } from "../auth/decorators.js";
import { requestMeta } from "../auth/request-meta.js";
import { CheckInService } from "./check-in.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);
const CheckInPipe = new ZodValidationPipe(CheckInSchema);

class CheckInResultDto extends createZodDto(CheckInResultSchema) {}

/** Staff visit routes: check-in (later: steps, observations, report, check-out). */
@Controller("staff")
export class StaffVisitsController {
  constructor(private readonly checkIns: CheckInService) {}

  @StaffAuth("OWNER", "RECEPTION")
  @Post("appointments/:id/check-in")
  @HttpCode(200)
  @ApiOkResponse({ type: CheckInResultDto })
  checkIn(
    @Param("id", IdPipe) id: string,
    @Body(CheckInPipe) body: CheckIn,
    @Principal() p: AccessClaims,
    @Req() req: Request,
  ): Promise<CheckInResult> {
    return this.checkIns.checkIn(p, id, body, requestMeta(req).ip);
  }
}
