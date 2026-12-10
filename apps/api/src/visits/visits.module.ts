import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { AvailabilityModule } from "../availability/availability.module.js";
import { BookingModule } from "../booking/booking.module.js";
import { MediaModule } from "../media/media.module.js";
import { NotificationsModule } from "../notifications/notifications.module.js";
import { PetsModule } from "../pets/pets.module.js";
import { BoardController } from "./board.controller.js";
import { BoardService } from "./board.service.js";
import { CheckInService } from "./check-in.service.js";
import { CheckOutService } from "./check-out.service.js";
import { EtaWorker } from "./eta.worker.js";
import { KennelOverstayWorker } from "./kennel-overstay.worker.js";
import { MyVisitsService } from "./my-visits.service.js";
import { ObservationsService } from "./observations.service.js";
import { ReportService } from "./report.service.js";
import { SegmentMoveService } from "./segment-move.service.js";
import { StaffVisitsController } from "./staff-visits.controller.js";
import { StepsService } from "./steps.service.js";
import { VisitAccess } from "./visit-access.js";
import { VisitDetailService } from "./visit-detail.service.js";

/** Visits: check-in (Plan 05 Task 6), steps (Task 7), observations, report, detail, my-visits (Task 8), check-out (Task 9), board and segment move (Task 10), ETA and kennel overstay workers (Task 12). */
@Module({
  imports: [PetsModule, AuditModule, MediaModule, AvailabilityModule, BookingModule, NotificationsModule],
  controllers: [StaffVisitsController, BoardController],
  providers: [VisitAccess, CheckInService, CheckOutService, StepsService, ObservationsService, ReportService, VisitDetailService, MyVisitsService, BoardService, SegmentMoveService, EtaWorker, KennelOverstayWorker],
  exports: [VisitAccess],
})
export class VisitsModule {}
