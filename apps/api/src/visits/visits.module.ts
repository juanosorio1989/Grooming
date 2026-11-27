import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { MediaModule } from "../media/media.module.js";
import { PetsModule } from "../pets/pets.module.js";
import { CheckInService } from "./check-in.service.js";
import { CheckOutService } from "./check-out.service.js";
import { MyVisitsService } from "./my-visits.service.js";
import { ObservationsService } from "./observations.service.js";
import { ReportService } from "./report.service.js";
import { StaffVisitsController } from "./staff-visits.controller.js";
import { StepsService } from "./steps.service.js";
import { VisitAccess } from "./visit-access.js";
import { VisitDetailService } from "./visit-detail.service.js";

/** Visits: check-in (Plan 05 Task 6), steps (Task 7), observations, report, detail, my-visits (Task 8); check-out, board and workers follow. */
@Module({
  imports: [PetsModule, AuditModule, MediaModule],
  controllers: [StaffVisitsController],
  providers: [VisitAccess, CheckInService, CheckOutService, StepsService, ObservationsService, ReportService, VisitDetailService, MyVisitsService],
  exports: [VisitAccess],
})
export class VisitsModule {}
