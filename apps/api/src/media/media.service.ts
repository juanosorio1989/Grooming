import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { Media, Prisma } from "@prisma/client";
import {
  MEDIA_MAX_BYTES,
  type MediaContentType,
  type MediaKind,
  type MediaUpload,
  type MediaUploadResponse,
  type MediaUrl,
  type MediaView,
  type StaffRole,
} from "@grooming/contracts";
import { AuditService } from "../audit/audit.service.js";
import { pgSqlState } from "../common/pg-error.js";
import { MEDIA_PURGE_EVENT } from "./media-purge.worker.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RateLimitService } from "../rate-limit/rate-limit.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";
import { MediaAccess, type MediaActor } from "./media-access.js";
import { assertMediaAttachable } from "./media-attach.js";
import { hasGpsTags, sniffImageType } from "./media-check.js";
import { StorageService, mediaObjectKey, mediaStagingKey } from "./storage.service.js";

/** Kinds an owner may upload (their own pets only). */
const CUSTOMER_KINDS: readonly MediaKind[] = ["PET_PHOTO", "VACCINE_CARD"];

/** Uploads per staff user per hour, per customer per day (spec security-quality). */
const STAFF_LIMIT = { limit: 60, windowSec: 3600 };
const CUSTOMER_LIMIT = { limit: 20, windowSec: 86_400 };
/** Visit media stay deletable for 24 h after the report is published (same window as report edits). */
export const MEDIA_DELETE_WINDOW_MS = 24 * 3600_000;
const VISIT_KINDS: readonly MediaKind[] = ["BEFORE", "AFTER", "STEP"];
/** `complete` holds the row lock while it copies and reads the object (≤ 10 MiB). */
const COMPLETE_TX_TIMEOUT_MS = 60_000;

const invalid = (detail: string) => new BadRequestException({ code: "MEDIA_INVALID", message: detail });
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

export interface CreateUploadResult {
  /** True when an earlier request with the same `clientRef` already created the media (answer 200, not 201). */
  replayed: boolean;
  response: MediaUploadResponse;
}

/**
 * Presigned uploads and downloads of pet media. Clients PUT to a staging key;
 * the row is `PENDING` until `complete` has copied it to the final key and
 * checked the copy (size, magic bytes, no GPS tags); a failed check deletes
 * both objects and the row. While `PENDING`, the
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
    private readonly audit: AuditService,
  ) {}

  async createUpload(actor: MediaActor, body: MediaUpload): Promise<CreateUploadResult> {
    const organizationId = await this.tenancy.getOrgId();
    if (actor.type === "CUSTOMER" && !CUSTOMER_KINDS.includes(body.kind)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "Owners upload pet photos and vaccine cards only" });
    }
    await this.access.assertMedia(actor, { kind: body.kind, petId: body.petId, visitId: body.visitId ?? null }, "upload");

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
    // The PUT goes to the staging key only; the final key never gets a PUT URL.
    const put = await this.storage.presignPut(mediaStagingKey(row.organizationId, row.id), row.contentType, row.bytes!);
    return { media: view(row), uploadUrl: put.url, uploadHeaders: put.headers, expiresAt: put.expiresAt.toISOString() };
  }

  /**
   * Uploader only, and `assertMedia` must still allow it (else 404). Both
   * checks run before the transaction on an unlocked read, so the transaction
   * never waits for a second pool connection. Inside it the row is locked
   * (`FOR UPDATE`) and re-read, so concurrent completes run one after the
   * other: the second sees READY (or no row) and never deletes a READY object.
   *
   * Steps: the staging object exists (else 400 "upload not found", row stays
   * PENDING so the client may PUT again); its size ≤ max and equal to the
   * declared size (else `size`, before any copy) → server-side copy to the
   * final key → on the copy: size again (the staging object may have been
   * replaced), magic bytes equal the declared type, no GPS tags. A failed
   * check deletes the objects and the row and answers 400 MEDIA_INVALID with
   * detail `size`, `type` or `gps`. Success marks the row READY with the
   * verified size and drops the staging object. Bytes PUT to the staging key
   * after the copy never reach the final key. Already READY → unchanged.
   */
  async complete(actor: MediaActor, mediaId: string): Promise<MediaView> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.media.findFirst({ where: { id: mediaId, organizationId } });
    if (!row || row.uploadedByType !== actor.type || row.uploadedById !== actor.sub) throw notFound();
    await this.access.assertMedia(actor, { kind: row.kind, petId: row.petId, visitId: row.visitId }, "complete");
    if (row.status === "READY") return view(row);

    const staging = mediaStagingKey(organizationId, row.id);
    const outcome = await this.prisma.$transaction(
      async (tx): Promise<{ ok: MediaView } | { fail: string }> => {
        // Only `tx` below: no other pool connection while the lock is held.
        const locked = await tx.$queryRaw<{ status: string }[]>`
          SELECT status::text AS status FROM media WHERE id = ${row.id}::uuid FOR UPDATE`;
        const now = locked[0];
        if (!now) throw notFound(); // a concurrent complete rejected and deleted it
        if (now.status === "READY") return { ok: view(await tx.media.findUniqueOrThrow({ where: { id: row.id } })) };

        const head = await this.storage.head(staging);
        if (!head) return { fail: "upload not found" };
        let result: { bytes: number } | { reason: "size" | "type" | "gps" };
        if (head.bytes > MEDIA_MAX_BYTES || head.bytes !== row.bytes) {
          result = { reason: "size" };
        } else {
          await this.storage.copy(staging, row.objectKey);
          result = await this.verify(row);
        }
        if ("reason" in result) {
          await this.storage.deleteMany([row.objectKey, staging]);
          await tx.media.delete({ where: { id: row.id } });
          return { fail: result.reason };
        }
        const done = await tx.media.update({ where: { id: row.id }, data: { status: "READY", bytes: result.bytes } });
        return { ok: view(done) };
      },
      // Reads up to 10 MiB from S3 while the row is locked.
      { timeout: COMPLETE_TX_TIMEOUT_MS, maxWait: COMPLETE_TX_TIMEOUT_MS },
    );
    if ("fail" in outcome) throw invalid(outcome.fail);
    // Best effort after commit: a leftover staging object is never served (Plan 09 `uploads/` lifecycle rule).
    await this.storage.deleteMany([staging]).catch(() => undefined);
    return outcome.ok;
  }

  /** Checks the copied (final) object: the verified size, or the first failed check (`size`, `type`, `gps`). */
  private async verify(row: Media): Promise<{ bytes: number } | { reason: "size" | "type" | "gps" }> {
    const head = await this.storage.head(row.objectKey);
    if (!head || head.bytes > MEDIA_MAX_BYTES || head.bytes !== row.bytes) return { reason: "size" };
    // The whole object (at most 10 MiB, checked above): WebP and HEIC may keep EXIF after the image data.
    const file = await this.storage.readStart(row.objectKey, head.bytes);
    if (sniffImageType(file) !== row.contentType) return { reason: "type" };
    if (await hasGpsTags(file)) return { reason: "gps" };
    return { bytes: head.bytes };
  }

  /**
   * Presigned GET for anyone `assertMedia(…, "read")` allows (customers see
   * visit photos only after the report is published). Unknown, other org or
   * PENDING → 404.
   */
  async url(actor: MediaActor, mediaId: string): Promise<MediaUrl> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.media.findFirst({ where: { id: mediaId, organizationId, status: "READY" } });
    if (!row) throw notFound();
    await this.access.assertMedia(actor, { kind: row.kind, petId: row.petId, visitId: row.visitId }, "read");
    const get = await this.storage.presignGet(row.objectKey);
    return { url: get.url, expiresAt: get.expiresAt.toISOString() };
  }

  /**
   * `DELETE /staff/media/:id`. Unknown or other org → 404; not a visit kind
   * (`BEFORE`, `AFTER`, `STEP`) → 400 VALIDATION_FAILED; EMPLOYEE on media
   * they did not upload → 403. Then one transaction: visit row `FOR UPDATE`
   * (visit writes lock the visit first), media row `FOR UPDATE` (gone → 404).
   * The visit's report must be unpublished or published less than 24 h ago
   * (the report-edit lock, whatever the visit status); else 409 REPORT_LOCKED. Unlinks observations, deletes the row,
   * writes one `media.purge` outbox row (final key; the staging key too while
   * PENDING) and audits `media.delete`. The worker deletes the objects later,
   * so a rolled-back delete never loses a file.
   */
  async deleteVisitMedia(actor: { sub: string; role: StaffRole }, mediaId: string, ip: string | null): Promise<void> {
    const organizationId = await this.tenancy.getOrgId();
    const row = await this.prisma.media.findFirst({ where: { id: mediaId, organizationId } });
    if (!row) throw notFound();
    if (!VISIT_KINDS.includes(row.kind) || row.visitId === null) {
      throw new BadRequestException({ code: "VALIDATION_FAILED", message: "Only visit photos (BEFORE, AFTER, STEP) can be deleted here" });
    }
    if (actor.role === "EMPLOYEE" && !(row.uploadedByType === "STAFF" && row.uploadedById === actor.sub)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "Employees delete only their own uploads" });
    }
    const visitId = row.visitId;

    await this.prisma.$transaction(async (tx) => {
      const visits = await tx.$queryRaw<{ report_published_at: Date | null }[]>`
        SELECT report_published_at FROM pet_visit
        WHERE id = ${visitId}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE`;
      const locked = await tx.$queryRaw<{ object_key: string; status: string }[]>`
        SELECT object_key, status::text AS status FROM media
        WHERE id = ${mediaId}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE`;
      const visit = visits[0];
      const media = locked[0];
      if (!visit || !media) throw notFound(); // deleted concurrently
      // Same lock as report edits: open before publish and for 24 h after it, whatever the visit status.
      const published = visit.report_published_at;
      const open = published === null || Date.now() - published.getTime() < MEDIA_DELETE_WINDOW_MS;
      if (!open) throw new ConflictException({ code: "REPORT_LOCKED", message: "The report is locked; its photos can no longer be deleted" });

      await tx.visitObservation.updateMany({ where: { organizationId, mediaId }, data: { mediaId: null } });
      await tx.media.delete({ where: { id: mediaId } });
      const objectKeys = media.status === "PENDING" ? [media.object_key, mediaStagingKey(organizationId, mediaId)] : [media.object_key];
      await tx.outboxEvent.create({ data: { organizationId, type: MEDIA_PURGE_EVENT, payload: { objectKeys } } });
      await this.audit.record(
        {
          orgId: organizationId,
          actorType: "STAFF",
          actorId: actor.sub,
          action: "media.delete",
          entity: "media",
          entityId: mediaId,
          before: { id: mediaId, kind: row.kind, status: media.status, petId: row.petId, visitId },
          after: null,
          ip,
        },
        tx,
      );
    });
  }

  /**
   * Used by Tasks 4, 7, 8 inside their transaction: a READY media of this
   * organization whose petId (and visitId when given) match and whose kind is
   * in `kinds`; else 400 MEDIA_INVALID. Takes `FOR SHARE` on the row so a
   * concurrent delete waits for the caller's transaction.
   */
  assertAttachable(
    tx: Prisma.TransactionClient,
    orgId: string,
    mediaId: string,
    want: { petId: string; visitId?: string; kinds: MediaKind[] },
  ): Promise<void> {
    return assertMediaAttachable(tx, orgId, mediaId, want);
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
