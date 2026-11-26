import { z } from "zod";
import { IdSchema, IsoInstantSchema } from "./common";

export const MediaKindSchema = z.enum(["PET_PHOTO", "VACCINE_CARD", "BEFORE", "AFTER", "STEP"]);
export type MediaKind = z.infer<typeof MediaKindSchema>;

/** Kinds that belong to a visit (need `visitId`); the others belong to the pet only. */
export const VISIT_MEDIA_KINDS = ["BEFORE", "AFTER", "STEP"] as const satisfies readonly MediaKind[];

export const MediaContentTypeSchema = z.enum(["image/jpeg", "image/png", "image/webp", "image/heic"]);
export type MediaContentType = z.infer<typeof MediaContentTypeSchema>;

/** 10 MiB. */
export const MEDIA_MAX_BYTES = 10_485_760;

/** `POST /media/uploads`. `clientRef` (offline queue) makes a retry return the same media. */
export const MediaUploadSchema = z
  .object({
    kind: MediaKindSchema,
    petId: IdSchema,
    visitId: IdSchema.optional(),
    contentType: MediaContentTypeSchema,
    bytes: z.number().int().min(1).max(MEDIA_MAX_BYTES),
    clientRef: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const visitKind = (VISIT_MEDIA_KINDS as readonly string[]).includes(b.kind);
    if (visitKind && b.visitId === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["visitId"], message: `${b.kind} needs visitId` });
    }
    if (!visitKind && b.visitId !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["visitId"], message: `${b.kind} does not take visitId` });
    }
  });
export type MediaUpload = z.infer<typeof MediaUploadSchema>;

export const MediaStatusSchema = z.enum(["PENDING", "READY"]);

export const MediaViewSchema = z.object({
  id: IdSchema,
  kind: MediaKindSchema,
  status: MediaStatusSchema,
  contentType: MediaContentTypeSchema,
  bytes: z.number().int().nullable(),
  petId: IdSchema,
  visitId: IdSchema.nullable(),
  createdAt: IsoInstantSchema,
});
export type MediaView = z.infer<typeof MediaViewSchema>;

/** `uploadUrl`, `expiresAt` are null when a `clientRef` replay is already READY (nothing left to upload). */
export const MediaUploadResponseSchema = z.object({
  media: MediaViewSchema,
  uploadUrl: z.string().url().nullable(),
  uploadHeaders: z.record(z.string()),
  expiresAt: IsoInstantSchema.nullable(),
});
export type MediaUploadResponse = z.infer<typeof MediaUploadResponseSchema>;

/** `GET /media/:id/url`: a presigned GET URL, never a public one. */
export const MediaUrlSchema = z.object({ url: z.string().url(), expiresAt: IsoInstantSchema });
export type MediaUrl = z.infer<typeof MediaUrlSchema>;
