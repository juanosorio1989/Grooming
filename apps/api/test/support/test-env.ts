import { generateKeyPairSync, randomBytes } from "node:crypto";
import { loadEnv, type Env } from "../../src/config/env.js";

// Generated once per process: throwaway keys, never real secrets.
const JWT_PRIVATE_KEY_B64 = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "der", type: "pkcs8" })
  .toString("base64");
const DATA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const TRACKING_LINK_SECRET = randomBytes(32).toString("base64");

/**
 * A valid test `Env` (fake OTP, fake SMS, console email, org `test-salon` as in `seedFixture`).
 * The hold sweeper, the visit workers (ETA, kennel overstay, media purge) and the notification
 * workers (dispatch, send, reminders) are off (interval 0); notification SMS stay disabled.
 * S3 settings come from the process env (`.env` in `test:int`), falling back to the local
 * SeaweedFS (`http://localhost:9010`, bucket `pet-media`) and throwaway keys for unit tests.
 * `GOOGLE_OAUTH_CLIENT_IDS` stays unset (Google sign-in off) unless a test overrides it.
 */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL_TEST ?? "postgresql://u:p@localhost:5432/db_test",
    REDIS_URL: process.env.REDIS_URL_TEST ?? "redis://localhost:6379/1",
    WEB_ORIGIN: "http://localhost:3000",
    DEFAULT_ORG_SLUG: "test-salon",
    JWT_PRIVATE_KEY_B64,
    DATA_ENCRYPTION_KEY,
    OTP_PROVIDER: "fake",
    SMS_PROVIDER: "fake",
    EMAIL_PROVIDER: "console",
    HOLD_SWEEPER_INTERVAL_MS: "0",
    ETA_WORKER_INTERVAL_MS: "0",
    KENNEL_OVERSTAY_INTERVAL_MS: "0",
    MEDIA_PURGE_INTERVAL_MS: "0",
    NOTIFY_DISPATCH_INTERVAL_MS: "0",
    NOTIFY_SEND_INTERVAL_MS: "0",
    REMINDER_WORKER_INTERVAL_MS: "0",
    TRACKING_LINK_SECRET,
    S3_ENDPOINT: process.env.S3_ENDPOINT || "http://localhost:9010",
    S3_REGION: process.env.S3_REGION || "auto",
    S3_BUCKET: process.env.S3_BUCKET || "pet-media",
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID || "test-access-key",
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY || "test-secret-key",
    ...overrides,
  });
}
