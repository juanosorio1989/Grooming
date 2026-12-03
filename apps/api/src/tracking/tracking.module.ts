import { Module } from "@nestjs/common";
import { MediaModule } from "../media/media.module.js";
import { MeTrackingController } from "./me-tracking.controller.js";
import { TrackController } from "./track.controller.js";
import { TrackingLinkService } from "./tracking-link.service.js";
import { TrackingService } from "./tracking.service.js";

/**
 * Signed tracking links, the public tracking page API and stream, and owner
 * tracking. `PetHistoryService` lives here too but is provided by `PetsModule`
 * (its `/me/pets/:id/history` route), so this module does not import `PetsModule`.
 */
@Module({
  imports: [MediaModule],
  controllers: [TrackController, MeTrackingController],
  providers: [TrackingLinkService, TrackingService],
  exports: [TrackingLinkService],
})
export class TrackingModule {}
