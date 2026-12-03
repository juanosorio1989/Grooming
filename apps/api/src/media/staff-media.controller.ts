import { Controller, Delete, HttpCode, Param, Req } from "@nestjs/common";
import type { Request } from "express";
import { ZodValidationPipe } from "nestjs-zod";
import { IdSchema, type AccessClaims, type StaffRole } from "@grooming/contracts";
import { Principal, StaffAuth } from "../auth/decorators.js";
import { requestMeta } from "../auth/request-meta.js";
import { MediaService } from "./media.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);

/** Staff removal of visit photos (`BEFORE`, `AFTER`, `STEP`). The file is deleted later by `MediaPurgeWorker`. */
@Controller("staff/media")
export class StaffMediaController {
  constructor(private readonly media: MediaService) {}

  /** OWNER and RECEPTION any visit photo; EMPLOYEE only their own uploads (403). */
  @StaffAuth("OWNER", "RECEPTION", "EMPLOYEE")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims, @Req() req: Request): Promise<void> {
    // `StaffAuth` only lets staff roles through.
    await this.media.deleteVisitMedia({ sub: p.sub, role: p.role as StaffRole }, id, requestMeta(req).ip);
  }
}
