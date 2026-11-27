import { Body, Controller, HttpCode, Param, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import {
  CheckInResultSchema,
  CheckInSchema,
  IdSchema,
  StaffVisitViewSchema,
  StepCorrectionSchema,
  StepStageSchema,
  StepWriteSchema,
  type AccessClaims,
  type CheckIn,
  type CheckInResult,
  type StaffVisitView,
  type StepCorrection,
  type StepStage,
  type StepWrite,
} from "@grooming/contracts";
import { Principal, StaffAuth } from "../auth/decorators.js";
import { requestMeta } from "../auth/request-meta.js";
import { CheckInService } from "./check-in.service.js";
import { StepsService } from "./steps.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);
const CheckInPipe = new ZodValidationPipe(CheckInSchema);
const StagePipe = new ZodValidationPipe(StepStageSchema);
const StepWritePipe = new ZodValidationPipe(StepWriteSchema);
const StepCorrectionPipe = new ZodValidationPipe(StepCorrectionSchema);

class CheckInResultDto extends createZodDto(CheckInResultSchema) {}
class StaffVisitViewDto extends createZodDto(StaffVisitViewSchema) {}

/** Staff visit routes: check-in, steps and step corrections (later: observations, report, check-out). */
@Controller("staff")
export class StaffVisitsController {
  constructor(
    private readonly checkIns: CheckInService,
    private readonly steps: StepsService,
  ) {}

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

  /** All staff roles; EMPLOYEE only on visits with a segment of theirs (else 404). */
  @StaffAuth()
  @Post("visits/:id/steps")
  @HttpCode(200)
  @ApiOkResponse({ type: StaffVisitViewDto })
  writeStep(
    @Param("id", IdPipe) id: string,
    @Body(StepWritePipe) body: StepWrite,
    @Principal() p: AccessClaims,
    @Req() req: Request,
  ): Promise<StaffVisitView> {
    return this.steps.write(p, id, body, requestMeta(req).ip);
  }

  @StaffAuth("OWNER", "RECEPTION")
  @Patch("visits/:id/steps/:stage")
  @ApiOkResponse({ type: StaffVisitViewDto })
  correctStep(
    @Param("id", IdPipe) id: string,
    @Param("stage", StagePipe) stage: StepStage,
    @Body(StepCorrectionPipe) body: StepCorrection,
    @Principal() p: AccessClaims,
    @Req() req: Request,
  ): Promise<StaffVisitView> {
    return this.steps.correct(p, id, stage, body, requestMeta(req).ip);
  }
}
