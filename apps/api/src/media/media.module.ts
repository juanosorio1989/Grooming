import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { PetsModule } from "../pets/pets.module.js";
import { MediaAccess } from "./media-access.js";
import { MediaPurgeWorker } from "./media-purge.worker.js";
import { MediaController } from "./media.controller.js";
import { MediaService } from "./media.service.js";
import { StaffMediaController } from "./staff-media.controller.js";
import { StorageService } from "./storage.service.js";

@Module({
  imports: [PetsModule, AuditModule],
  controllers: [MediaController, StaffMediaController],
  providers: [StorageService, MediaAccess, MediaService, MediaPurgeWorker],
  exports: [StorageService, MediaService],
})
export class MediaModule {}
