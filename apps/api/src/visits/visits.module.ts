import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { PetsModule } from "../pets/pets.module.js";
import { CheckInService } from "./check-in.service.js";
import { StaffVisitsController } from "./staff-visits.controller.js";
import { StepsService } from "./steps.service.js";
import { VisitAccess } from "./visit-access.js";

/** Visits: check-in (Plan 05 Task 6), steps (Task 7); observations, report, check-out, board and workers follow. */
@Module({
  imports: [PetsModule, AuditModule],
  controllers: [StaffVisitsController],
  providers: [VisitAccess, CheckInService, StepsService],
  exports: [VisitAccess],
})
export class VisitsModule {}
