import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type Media } from "@prisma/client";
import {
  MEDIA_MAX_BYTES,
  type MediaContentType,
  type MediaKind,
  type MediaUpload,
  type MediaUploadResponse,
  type MediaUrl,
  type MediaView,
} from "@grooming/contracts";
import { pgSqlState } from "../common/pg-error.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RateLimitService } from "../rate-limit/rate-limit.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { MediaAccess, type MediaActor } from "./media-access.js";
import { hasGpsTags, sniffImageType } from "./media-check.js";
import { StorageService, mediaObjectKey } from "./storage.service.js";

/** Kinds an owner may upload (their own pets only). */
const CUSTOMER_KINDS: readonly MediaKind[] = ["PET_PHOTO", "VACCINE_CARD"];

/** Uploads per staff user per hour, per customer per day (spec security-quality). */
const STAFF_LIMIT = { limit: 60, windowSec: 3600 };
const CUSTOMER_LIMIT = { limit: 20, windowSec: 86_400 };

const invalid = (detail: string) => new BadRequestException({ code: "MEDIA_INVALID", message: detail });
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

export interface CreateUploadResult {
  /** True when an earlier request with the same `clientRef` already created the media (answer 200, not 201). */
  replayed: boolean;
  response: MediaUploadResponse;
}

/**
 * Presigned uploads and downloads of pet media. The row is `PENDING` until
 * `complete` has checked the stored object (exists, size, magic bytes, no GPS
 * tags); a failed check deletes the object and the row. While `PENDING`, the
 * row's `bytes` holds the declared size (hidden in the view); once `READY` it
 * holds the verified size.
 */
@Injectable()
export class MediaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly access: MediaAccess,
    private readonly rateLimit: RateLimitService,
  ) {}

  async createUpload(actor: MediaActor, body: MediaUpload): Promise<CreateUploadResult> {
    const organizationId = await this.tenancy.getOrgId();
    if (actor.type === "CUSTOMER" && !CUSTOMER_KINDS.includes(body.kind)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "Owners upload pet photos and vaccine cards only" });
    }
    await this.access.assertPet(actor, body.petId);
    if (body.visitId !== undefined) await this.access.assertVisitUpload(actor, body.petId, body.visitId, body.kind);

    if (body.clientRef !== undefined) {
      const replay = await this.replay(organizationId, actor, body);
      if (replay) return replay;
    }

    const lim = actor.type === "STAFF" ? STAFF_LIMIT : CUSTOMER_LIMIT;
    await this.rateLimit.enforce(`media:${actor.type === "STAFF" ? "staff" : "customer"}:${actor.sub}`, lim.limit, lim.windowSec);

    const id = randomUUID();
    let row: Media;
    try {
      row = await this.prisma.media.create({
        data: {
          id,
          organizationId,
          kind: body.kind,
          objectKey: mediaObjectKey(organizationId, body.petId, id),
          contentType: body.contentType,
          bytes: body.bytes,
          petId: body.petId,
          visitId: body.visitId ?? null,
          uploadedByType: actor.type,
          uploadedById: actor.sub,
          clientRef: body.clientRef ?? null,
        },
      });
    } catch (err) {
      // Two requests with the same clientRef raced: the loser answers like a replay.
      if (body.clientRef !== undefined && pgSqlState(err) === "23505") {
        const replay = await this.replay(organizationId, actor, body);
        if (replay) return replay;
      }
      throw err;
    }
    return { replayed: false, response: await this.uploadResponse(row) };
  }

  /** The earlier media of this `clientRef`, or null. Another uploader or a different body → 409. */
  private async replay(organizationId: string, actor: MediaActor, body: MediaUpload): Promise<CreateUploadResult | null> {
    const row = await this.prisma.media.findUnique({ where: { organizationId_clientRef: { organizationId, clientRef: body.clientRef! } } });
    if (!row) return null;
    const sameUploader = row.uploadedByType === actor.type && row.uploadedById === actor.sub;
    const sameBody =
      row.kind === body.kind &&
      row.petId === body.petId &&
      row.visitId === (body.visitId ?? null) &&
      row.contentType === body.contentType &&
      row.bytes === body.bytes;
    if (!sameUploader || !sameBody) throw new ConflictException({ code: "CONFLICT", message: "clientRef already used for another upload" });
    return { replayed: true, response: await this.uploadResponse(row) };
  }

  private async uploadResponse(row: Media): Promise<MediaUploadResponse> {
    if (row.status === "READY") return { media: view(row), uploadUrl: null, uploadHeaders: {}, expiresAt: null };
    const put = await this.storage.presignPut(row.objectKey, row.contentType, row.bytes!);
    return { media: view(row), uploadUrl: put.url, uploadHeaders: put.headers, expiresAt: put.expiresAt.toISOString() };
  }

  /**
   * Uploader only (else 404). Checks, in order: object exists (else 400
   * "upload not found", row stays PENDING so the client may retry the PUT);
   * size ≤ max and equal to the declared size; magic bytes equal the declared
   * type; no GPS tags. A failed check after the object exists deletes the
   * object and the row and answers 400 MEDIA_INVALID with detail `size`,
   * `type` or `gps`. Already READY → unchanged.
   */
  async complete(actor: MediaActor, mediaId: string): Promise<MediaView> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.media.findFirst({
      where: { id: mediaId, organizationId, uploadedByType: actor.type, uploadedById: actor.sub },
    });
    if (!row) throw notFound();
    await this.access.assertPet(actor, row.petId); // also 401 for a deleted customer
    if (row.status === "READY") return view(row);

    const head = await this.storage.head(row.objectKey);
    if (!head) throw invalid("upload not found");
    const reason = await this.verify(row, head.bytes);
    if (reason) {
      await this.storage.deleteMany([row.objectKey]);
      await this.prisma.media.deleteMany({ where: { id: row.id, status: "PENDING" } });
      throw invalid(reason);
    }
    const done = await this.prisma.media.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "READY", bytes: head.bytes } });
    if (done.count === 0) {
      // A concurrent complete got there first (it ran the same checks on the same object).
      const now = await this.prisma.media.findFirst({ where: { id: row.id, organizationId, status: "READY" } });
      if (!now) throw notFound();
      return view(now);
    }
    return view(await this.prisma.media.findUniqueOrThrow({ where: { id: row.id } }));
  }

  /** The first failed check (`size`, `type`, `gps`), or null when the object is acceptable. */
  private async verify(row: Media, storedBytes: number): Promise<"size" | "type" | "gps" | null> {
    if (storedBytes > MEDIA_MAX_BYTES || storedBytes !== row.bytes) return "size";
    // The whole object (at most 10 MiB, checked above): WebP and HEIC may keep EXIF after the image data.
    const file = await this.storage.readStart(row.objectKey, storedBytes);
    if (sniffImageType(file) !== row.contentType) return "type";
    if (await hasGpsTags(file)) return "gps";
    return null;
  }

  /** Presigned GET for anyone `assertPet` allows. Unknown, other org or PENDING → 404. */
  async url(actor: MediaActor, mediaId: string): Promise<MediaUrl> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.media.findFirst({ where: { id: mediaId, organizationId, status: "READY" } });
    if (!row) throw notFound();
    await this.access.assertPet(actor, row.petId);
    const get = await this.storage.presignGet(row.objectKey);
    return { url: get.url, expiresAt: get.expiresAt.toISOString() };
  }

  /**
   * Used by Tasks 4, 7, 8 inside their transaction: a READY media of this
   * organization whose petId (and visitId when given) match and whose kind is
   * in `kinds`; else 400 MEDIA_INVALID. Takes `FOR SHARE` on the row so a
   * concurrent delete waits for the caller's transaction.
   */
  async assertAttachable(
    tx: Prisma.TransactionClient,
    orgId: string,
    mediaId: string,
    want: { petId: string; visitId?: string; kinds: MediaKind[] },
  ): Promise<void> {
    if (want.kinds.length === 0) throw invalid("media not attachable");
    const visit = want.visitId === undefined ? Prisma.empty : Prisma.sql`AND visit_id = ${want.visitId}::uuid`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM media
      WHERE id = ${mediaId}::uuid AND organization_id = ${orgId}::uuid AND status = 'READY'
        AND pet_id = ${want.petId}::uuid AND kind::text IN (${Prisma.join(want.kinds)}) ${visit}
      FOR SHARE`;
    if (rows.length === 0) throw invalid("media not attachable");
  }
}

export function view(row: Media): MediaView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    contentType: row.contentType as MediaContentType,
    bytes: row.status === "READY" ? row.bytes : null,
    petId: row.petId,
    visitId: row.visitId,
    createdAt: row.createdAt.toISOString(),
  };
}
