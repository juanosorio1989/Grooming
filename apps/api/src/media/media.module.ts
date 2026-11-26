import { Module } from "@nestjs/common";
import { PetsModule } from "../pets/pets.module.js";
import { MediaAccess } from "./media-access.js";
import { MediaController } from "./media.controller.js";
import { MediaService } from "./media.service.js";
import { StorageService } from "./storage.service.js";

@Module({
  imports: [PetsModule],
  controllers: [MediaController],
  providers: [StorageService, MediaAccess, MediaService],
  exports: [StorageService, MediaService],
})
export class MediaModule {}
