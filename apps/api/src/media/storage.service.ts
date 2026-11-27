import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { ENV, type Env } from "../config/env.js";

/** Presigned PUT lifetime (spec: 5 min). */
export const PUT_URL_TTL_SEC = 300;
/** Presigned GET lifetime (spec: 10 min). */
export const GET_URL_TTL_SEC = 600;
/** Bytes read by `readStart` by default: enough for magic bytes and the EXIF/XMP segments at the start of a JPEG. */
export const READ_START_BYTES = 131_072;
const DELETE_BATCH = 1000;

/** `org/{orgId}/pets/{petId}/{mediaId}`: ids only, never names or phones. */
export function mediaObjectKey(orgId: string, petId: string, mediaId: string): string {
  return `org/${orgId}/pets/${petId}/${mediaId}`;
}

/**
 * `uploads/{orgId}/{mediaId}`: the only key that ever gets a presigned PUT.
 * `complete` copies it to `mediaObjectKey` and checks the copy, so bytes PUT
 * after the check never reach the final key. Top-level `uploads/` prefix so
 * one bucket lifecycle rule (Plan 09) expires leftovers of every organization.
 */
export function mediaStagingKey(orgId: string, mediaId: string): string {
  return `uploads/${orgId}/${mediaId}`;
}

/**
 * The only S3 user. One private bucket (`S3_BUCKET`); objects are reached only
 * through short-lived presigned URLs, never public ones. Works against
 * SeaweedFS locally and R2 in production (`S3_ENDPOINT`, path-style URLs).
 */
@Injectable()
export class StorageService implements OnModuleDestroy {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(@Inject(ENV) env: Env) {
    this.bucket = env.S3_BUCKET;
    this.s3 = new S3Client({
      region: env.S3_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
      // No default CRC32 checksum on presigned PUTs: the client does not know it, and R2/SeaweedFS do not need it.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  onModuleDestroy(): void {
    this.s3.destroy();
  }

  /**
   * Presigned PUT, valid 300 s. `Content-Type` and `Content-Length` are signed,
   * so the upload must send exactly the declared type and size (HTTP clients
   * set `Content-Length` from the body; `headers` holds what the client must add).
   */
  async presignPut(key: string, contentType: string, bytes: number): Promise<{ url: string; headers: Record<string, string>; expiresAt: Date }> {
    const expiresAt = new Date(Date.now() + PUT_URL_TTL_SEC * 1000);
    const cmd = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: bytes });
    const url = await getSignedUrl(this.s3, cmd, {
      expiresIn: PUT_URL_TTL_SEC,
      signableHeaders: new Set(["content-type", "content-length"]),
    });
    return { url, headers: { "Content-Type": contentType }, expiresAt };
  }

  /** Presigned GET, valid 600 s. */
  async presignGet(key: string): Promise<{ url: string; expiresAt: Date }> {
    const expiresAt = new Date(Date.now() + GET_URL_TTL_SEC * 1000);
    const url = await getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: GET_URL_TTL_SEC });
    return { url, expiresAt };
  }

  /** Size and stored content type, or null when the object does not exist. */
  async head(key: string): Promise<{ bytes: number; contentType: string | undefined } | null> {
    try {
      const out = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { bytes: out.ContentLength ?? 0, contentType: out.ContentType };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /** Server-side copy inside the bucket (keeps content type). Missing source → S3 error (404). */
  async copy(fromKey: string, toKey: string): Promise<void> {
    await this.s3.send(
      new CopyObjectCommand({ Bucket: this.bucket, CopySource: `${this.bucket}/${encodeURI(fromKey)}`, Key: toKey }),
    );
  }

  /** The first `n` bytes (Range GET); fewer when the object is smaller. */
  async readStart(key: string, n: number = READ_START_BYTES): Promise<Buffer> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${n - 1}` }));
    if (!out.Body) return Buffer.alloc(0);
    return Buffer.from(await out.Body.transformToByteArray());
  }

  /** Deletes the objects in batches of 1000. Missing keys are fine; any other per-key error throws. */
  async deleteMany(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const out = await this.s3.send(
        new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }),
      );
      const failed = (out.Errors ?? []).filter((e) => e.Code !== "NoSuchKey");
      if (failed.length > 0) {
        // Keys hold ids only (no PII), so they are safe to put in the error.
        throw new Error(`S3 delete failed for ${failed.length} object(s): ${failed.map((e) => `${e.Key ?? "?"} ${e.Code ?? ""}`).join(", ")}`);
      }
    }
  }
}

function isNotFound(err: unknown): boolean {
  if (err instanceof S3ServiceException) return err.$metadata.httpStatusCode === 404 || err.name === "NotFound" || err.name === "NoSuchKey";
  return false;
}
