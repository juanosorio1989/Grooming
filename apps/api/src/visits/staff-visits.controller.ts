import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { ApiCreatedResponse, ApiOkResponse } from "@nestjs/swagger";
import { createZodDto, ZodValidationPipe } from "nestjs-zod";
import {
  CheckInResultSchema,
  CheckInSchema,
  IdSchema,
  MyVisitSchema,
  MyVisitsQuerySchema,
  ObservationCreateSchema,
  ObservationViewSchema,
  ReportPatchSchema,
  ReportViewSchema,
  StaffVisitDetailSchema,
  StaffVisitViewSchema,
  StepCorrectionSchema,
  StepStageSchema,
  StepWriteSchema,
  type AccessClaims,
  type CheckIn,
  type CheckInResult,
  type MyVisit,
  type MyVisitsQuery,
  type ObservationCreate,
  type ObservationView,
  type ReportPatch,
  type ReportView,
  type StaffVisitDetail,
  type StaffVisitView,
  type StepCorrection,
  type StepStage,
  type StepWrite,
} from "@grooming/contracts";
import { Principal, StaffAuth } from "../auth/decorators.js";
import { requestMeta } from "../auth/request-meta.js";
import { CheckInService } from "./check-in.service.js";
import { MyVisitsService } from "./my-visits.service.js";
import { ObservationsService } from "./observations.service.js";
import { ReportService } from "./report.service.js";
import { StepsService } from "./steps.service.js";
import { VisitDetailService } from "./visit-detail.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);
const CheckInPipe = new ZodValidationPipe(CheckInSchema);
const StagePipe = new ZodValidationPipe(StepStageSchema);
const StepWritePipe = new ZodValidationPipe(StepWriteSchema);
const StepCorrectionPipe = new ZodValidationPipe(StepCorrectionSchema);
const ObservationPipe = new ZodValidationPipe(ObservationCreateSchema);
const ReportPatchPipe = new ZodValidationPipe(ReportPatchSchema);
const MyVisitsQueryPipe = new ZodValidationPipe(MyVisitsQuerySchema);

class CheckInResultDto extends createZodDto(CheckInResultSchema) {}
class StaffVisitViewDto extends createZodDto(StaffVisitViewSchema) {}
class ObservationViewDto extends createZodDto(ObservationViewSchema) {}
class ReportViewDto extends createZodDto(ReportViewSchema) {}
class StaffVisitDetailDto extends createZodDto(StaffVisitDetailSchema) {}
class MyVisitDto extends createZodDto(MyVisitSchema) {}

/** Staff visit routes: check-in, steps, step corrections, observations, report edits, visit detail, my-visits (later: check-out). */
@Controller("staff")
export class StaffVisitsController {
  constructor(
    private readonly checkIns: CheckInService,
    private readonly steps: StepsService,
    private readonly observations: ObservationsService,
    private readonly reports: ReportService,
    private readonly details: VisitDetailService,
    private readonly myVisitsService: MyVisitsService,
  ) {}

  /** All staff roles; the caller's own segments of one local day (default today). */
  @StaffAuth()
  @Get("my-visits")
  @ApiOkResponse({ type: MyVisitDto, isArray: true })
  myVisits(@Query(MyVisitsQueryPipe) q: MyVisitsQuery, @Principal() p: AccessClaims): Promise<MyVisit[]> {
    return this.myVisitsService.list(p, q);
  }

  /** All staff roles; EMPLOYEE only on visits with a segment of theirs (else 404). */
  @StaffAuth()
  @Get("visits/:id")
  @ApiOkResponse({ type: StaffVisitDetailDto })
  detail(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims): Promise<StaffVisitDetail> {
    return this.details.get(p, id);
  }

  /** All staff roles (EMPLOYEE scope). 201 created; 200 for a replayed `clientRef`. */
  @StaffAuth()
  @Post("visits/:id/observations")
  @ApiCreatedResponse({ type: ObservationViewDto })
  async observe(
    @Param("id", IdPipe) id: string,
    @Body(ObservationPipe) body: ObservationCreate,
    @Principal() p: AccessClaims,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ObservationView> {
    const { replayed, view } = await this.observations.create(p, id, body);
    res.status(replayed ? 200 : 201);
    return view;
  }

  /** All staff roles (EMPLOYEE scope). */
  @StaffAuth()
  @Patch("visits/:id/report")
  @ApiOkResponse({ type: ReportViewDto })
  patchReport(
    @Param("id", IdPipe) id: string,
    @Body(ReportPatchPipe) body: ReportPatch,
    @Principal() p: AccessClaims,
    @Req() req: Request,
  ): Promise<ReportView> {
    return this.reports.patch(p, id, body, requestMeta(req).ip);
  }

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
