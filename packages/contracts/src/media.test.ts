import { describe, expect, it } from "vitest";
import { MEDIA_MAX_BYTES, MediaUploadResponseSchema, MediaUploadSchema } from "./media";

const PET = "0194b2a0-0000-7000-8000-000000000002";
const VISIT = "0194b2a0-0000-7000-8000-000000000003";
const base = { kind: "PET_PHOTO", petId: PET, contentType: "image/jpeg", bytes: 1000 };

function issuePaths(input: unknown): string[] {
  const r = MediaUploadSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
}

describe("MediaUploadSchema", () => {
  it("accepts a pet photo and a visit photo", () => {
    expect(MediaUploadSchema.safeParse(base).success).toBe(true);
    expect(MediaUploadSchema.safeParse({ ...base, kind: "AFTER", visitId: VISIT, clientRef: "0194b2a0-0000-7000-8000-0000000000aa" }).success).toBe(true);
  });

  it("BEFORE, AFTER and STEP need visitId (issue on visitId)", () => {
    for (const kind of ["BEFORE", "AFTER", "STEP"]) expect(issuePaths({ ...base, kind })).toEqual(["visitId"]);
  });

  it("PET_PHOTO and VACCINE_CARD forbid visitId (issue on visitId)", () => {
    for (const kind of ["PET_PHOTO", "VACCINE_CARD"]) expect(issuePaths({ ...base, kind, visitId: VISIT })).toEqual(["visitId"]);
  });

  it("rejects more than 10 MB, zero bytes, non-integer bytes", () => {
    expect(MEDIA_MAX_BYTES).toBe(10_485_760);
    expect(MediaUploadSchema.safeParse({ ...base, bytes: MEDIA_MAX_BYTES }).success).toBe(true);
    expect(MediaUploadSchema.safeParse({ ...base, bytes: 10_485_761 }).success).toBe(false);
    expect(MediaUploadSchema.safeParse({ ...base, bytes: 0 }).success).toBe(false);
    expect(MediaUploadSchema.safeParse({ ...base, bytes: 1.5 }).success).toBe(false);
  });

  it("rejects other content types, unknown keys and a non-uuid clientRef", () => {
    expect(MediaUploadSchema.safeParse({ ...base, contentType: "image/gif" }).success).toBe(false);
    expect(MediaUploadSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(MediaUploadSchema.safeParse({ ...base, clientRef: "abc" }).success).toBe(false);
  });
});

describe("MediaUploadResponseSchema", () => {
  it("allows a null uploadUrl for a replay that is already READY", () => {
    const media = { id: VISIT, kind: "PET_PHOTO", status: "READY", contentType: "image/png", bytes: 10, petId: PET, visitId: null, createdAt: "2026-12-01T14:00:00.000Z" };
    expect(MediaUploadResponseSchema.safeParse({ media, uploadUrl: null, uploadHeaders: {}, expiresAt: null }).success).toBe(true);
  });
});
