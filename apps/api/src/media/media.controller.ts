import { Body, Controller, Get, HttpCode, Param, Post, Res, UnauthorizedException } from "@nestjs/common";
import type { Response } from "express";
import { ZodValidationPipe } from "nestjs-zod";
import {
  IdSchema,
  MediaUploadSchema,
  type AccessClaims,
  type MediaUpload,
  type MediaUploadResponse,
  type MediaUrl,
  type MediaView,
} from "@grooming/contracts";
import { OptionalCustomerOrStaffAuth, Principal } from "../auth/decorators.js";
import type { MediaActor } from "./media-access.js";
import { MediaService } from "./media.service.js";

const IdPipe = new ZodValidationPipe(IdSchema);
const UploadPipe = new ZodValidationPipe(MediaUploadSchema);

/**
 * Every route needs a token (customer or any staff role). The guard has no
 * "customer or staff, token required" policy, so the optional policy is used
 * and a missing principal is rejected here with 401.
 */
function actorOf(p: AccessClaims | undefined): MediaActor {
  if (!p) throw new UnauthorizedException({ code: "UNAUTHORIZED" });
  if (p.typ === "customer" || p.role === "CUSTOMER") return { type: "CUSTOMER", sub: p.sub };
  return { type: "STAFF", sub: p.sub, role: p.role };
}

/** Presigned media uploads and downloads for owners and staff. */
@Controller("media")
export class MediaController {
  constructor(private readonly media: MediaService) {}

  /** 201 with a presigned PUT; 200 when the same uploader repeats a `clientRef`. */
  @OptionalCustomerOrStaffAuth("OWNER", "RECEPTION", "EMPLOYEE")
  @Post("uploads")
  async createUpload(
    @Body(UploadPipe) body: MediaUpload,
    @Principal() p: AccessClaims | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MediaUploadResponse> {
    const { replayed, response } = await this.media.createUpload(actorOf(p), body);
    res.status(replayed ? 200 : 201);
    return response;
  }

  @OptionalCustomerOrStaffAuth("OWNER", "RECEPTION", "EMPLOYEE")
  @Post(":id/complete")
  @HttpCode(200)
  complete(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims | undefined): Promise<MediaView> {
    return this.media.complete(actorOf(p), id);
  }

  @OptionalCustomerOrStaffAuth("OWNER", "RECEPTION", "EMPLOYEE")
  @Get(":id/url")
  url(@Param("id", IdPipe) id: string, @Principal() p: AccessClaims | undefined): Promise<MediaUrl> {
    return this.media.url(actorOf(p), id);
  }
}
