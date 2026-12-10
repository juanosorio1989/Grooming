import { generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvSchema, loadEnv } from "../src/config/env.js";
import { testEnv } from "./support/test-env.js";

const jwtKey = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");

const base: Record<string, string> = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  WEB_ORIGIN: "http://localhost:3000",
  DEFAULT_ORG_SLUG: "demo-salon",
  JWT_PRIVATE_KEY_B64: jwtKey,
  DATA_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  TRACKING_LINK_SECRET: randomBytes(32).toString("base64"),
  S3_ENDPOINT: "http://localhost:9010",
  S3_ACCESS_KEY_ID: "test-access-key",
  S3_SECRET_ACCESS_KEY: "test-secret-key",
};

/** `base` without one key. */
function without(key: string): Record<string, string> {
  const rest = { ...base };
  delete rest[key];
  return rest;
}

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected loadEnv to throw");
}

/** Path and message of each schema issue (for checks on messages, which `loadEnv` keeps out of its error). */
function EnvSchemaIssues(source: Record<string, string>): { path: string; message: string }[] {
  const result = EnvSchema.safeParse(source);
  return result.success ? [] : result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("loadEnv", () => {
  it("accepts all required keys and applies defaults", () => {
    const env = loadEnv(base);
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.JWT_KEY_ID).toBe("k1");
    expect(env.DATA_ENCRYPTION_KEY_ID).toBe("k1");
    expect(env.OTP_PROVIDER).toBe("console");
    expect(env.EMAIL_PROVIDER).toBe("console");
    expect(env.TRUST_PROXY).toBe(false);
  });

  it("parses COOKIE_SECURE", () => {
    expect(loadEnv({ ...base, COOKIE_SECURE: "true" }).COOKIE_SECURE).toBe(true);
  });

  it("TRUST_PROXY \"false\" is false", () => {
    expect(loadEnv({ ...base, TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
  });

  it("TRUST_PROXY as a hop count is a number", () => {
    expect(loadEnv({ ...base, TRUST_PROXY: "1" }).TRUST_PROXY).toBe(1);
    expect(loadEnv({ ...base, TRUST_PROXY: "2" }).TRUST_PROXY).toBe(2);
  });

  it("TRUST_PROXY as a list of IPs/CIDRs is a trimmed string array", () => {
    expect(loadEnv({ ...base, TRUST_PROXY: "10.0.0.0/8, 127.0.0.1" }).TRUST_PROXY).toEqual(["10.0.0.0/8", "127.0.0.1"]);
    expect(loadEnv({ ...base, TRUST_PROXY: "10.0.0.0/8,127.0.0.1" }).TRUST_PROXY).toEqual(["10.0.0.0/8", "127.0.0.1"]);
  });

  it.each(["", "  "])("TRUST_PROXY blank %j is false", (value) => {
    expect(loadEnv({ ...base, TRUST_PROXY: value }).TRUST_PROXY).toBe(false);
  });

  it.each(["true", "0", "-1", "1.5", "loopback", "10.0.0.0/8,", "not-an-ip", "0.0.0.0/0", "::/0", "10.0.0.0/8, 0.0.0.0/0"])(
    "TRUST_PROXY %j is rejected and named",
    (value) => {
      expect(() => loadEnv({ ...base, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    },
  );

  it("production with default providers names OTP_PROVIDER and EMAIL_PROVIDER", () => {
    const msg = errorOf(() => loadEnv({ ...base, NODE_ENV: "production" }));
    expect(msg).toMatch(/OTP_PROVIDER/);
    expect(msg).toMatch(/EMAIL_PROVIDER/);
  });

  it("production with twilio and resend passes and defaults COOKIE_SECURE to true", () => {
    const env = loadEnv({
      ...base,
      NODE_ENV: "production",
      OTP_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: "AC1",
      TWILIO_AUTH_TOKEN: "t",
      TWILIO_VERIFY_SERVICE_SID: "VA1",
      SMS_PROVIDER: "twilio",
      TWILIO_MESSAGING_SERVICE_SID: "MG1",
      API_PUBLIC_URL: "https://api.example.com",
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "re_1",
      EMAIL_FROM: "Salon <hi@example.com>",
    });
    expect(env.COOKIE_SECURE).toBe(true);
  });

  it("twilio without credentials names the Twilio keys", () => {
    const msg = errorOf(() => loadEnv({ ...base, OTP_PROVIDER: "twilio" }));
    expect(msg).toMatch(/TWILIO_ACCOUNT_SID/);
    expect(msg).toMatch(/TWILIO_AUTH_TOKEN/);
    expect(msg).toMatch(/TWILIO_VERIFY_SERVICE_SID/);
  });

  it("resend without key names RESEND_API_KEY and EMAIL_FROM", () => {
    const msg = errorOf(() => loadEnv({ ...base, EMAIL_PROVIDER: "resend" }));
    expect(msg).toMatch(/RESEND_API_KEY/);
    expect(msg).toMatch(/EMAIL_FROM/);
  });

  it("fake OTP outside test names OTP_PROVIDER", () => {
    expect(() => loadEnv({ ...base, OTP_PROVIDER: "fake" })).toThrow(/OTP_PROVIDER/);
  });

  it("fake OTP in test passes", () => {
    expect(loadEnv({ ...base, NODE_ENV: "test", OTP_PROVIDER: "fake" }).OTP_PROVIDER).toBe("fake");
  });

  it("a 16-byte DATA_ENCRYPTION_KEY names it", () => {
    expect(() => loadEnv({ ...base, DATA_ENCRYPTION_KEY: randomBytes(16).toString("base64") })).toThrow(
      /DATA_ENCRYPTION_KEY/,
    );
  });

  it("a non-Ed25519 JWT key names JWT_PRIVATE_KEY_B64", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64");
    expect(() => loadEnv({ ...base, JWT_PRIVATE_KEY_B64: rsa })).toThrow(/JWT_PRIVATE_KEY_B64/);
  });

  it("GOOGLE_OAUTH_CLIENT_IDS unset is an empty list", () => {
    expect(loadEnv(base).GOOGLE_OAUTH_CLIENT_IDS).toEqual([]);
  });

  it.each(["", "  ", " , ,"])("GOOGLE_OAUTH_CLIENT_IDS blank %j is an empty list", (value) => {
    expect(loadEnv({ ...base, GOOGLE_OAUTH_CLIENT_IDS: value }).GOOGLE_OAUTH_CLIENT_IDS).toEqual([]);
  });

  it("GOOGLE_OAUTH_CLIENT_IDS is split on commas, trimmed, empty entries dropped", () => {
    expect(loadEnv({ ...base, GOOGLE_OAUTH_CLIENT_IDS: " a.apps , ,b.apps " }).GOOGLE_OAUTH_CLIENT_IDS).toEqual([
      "a.apps",
      "b.apps",
    ]);
  });

  it("testEnv keeps Google sign-in off even when the process env sets client IDs", () => {
    const saved = process.env.GOOGLE_OAUTH_CLIENT_IDS;
    process.env.GOOGLE_OAUTH_CLIENT_IDS = "from-process.apps";
    try {
      expect(testEnv().GOOGLE_OAUTH_CLIENT_IDS).toEqual([]);
      expect(testEnv({ GOOGLE_OAUTH_CLIENT_IDS: "x.apps" }).GOOGLE_OAUTH_CLIENT_IDS).toEqual(["x.apps"]);
    } finally {
      if (saved === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_IDS;
      else process.env.GOOGLE_OAUTH_CLIENT_IDS = saved;
    }
  });

  it("OTP_CHANNELS unset defaults to sms only", () => {
    expect(loadEnv(base).OTP_CHANNELS).toEqual(["sms"]);
  });

  it.each([
    ["whatsapp,sms", ["whatsapp", "sms"]],
    [" sms , whatsapp ", ["sms", "whatsapp"]],
  ])("OTP_CHANNELS %j keeps its order", (value, expected) => {
    expect(loadEnv({ ...base, OTP_CHANNELS: value }).OTP_CHANNELS).toEqual(expected);
  });

  it.each([",", " , ", "sms,,whatsapp", "email", "sms,sms", "SMS"])("OTP_CHANNELS %j is rejected and named", (value) => {
    expect(errorOf(() => loadEnv({ ...base, OTP_CHANNELS: value }))).toBe("Invalid environment: OTP_CHANNELS");
  });

  it("empty values count as missing", () => {
    const msg = errorOf(() => loadEnv({ ...base, JWT_PRIVATE_KEY_B64: "", DEFAULT_ORG_SLUG: "" }));
    expect(msg).toMatch(/JWT_PRIVATE_KEY_B64/);
    expect(msg).toMatch(/DEFAULT_ORG_SLUG/);
  });

  it("never includes secret values in the error message", () => {
    const msg = errorOf(() => loadEnv({ ...base, NODE_ENV: "production", DATA_ENCRYPTION_KEY: "short" }));
    expect(msg).not.toContain(base.JWT_PRIVATE_KEY_B64);
    expect(msg).not.toContain("short");
  });

  it("HOLD_SWEEPER_INTERVAL_MS defaults to 60000, accepts 0 (off) and rejects negatives by name", () => {
    expect(loadEnv(base).HOLD_SWEEPER_INTERVAL_MS).toBe(60000);
    expect(loadEnv({ ...base, HOLD_SWEEPER_INTERVAL_MS: "0" }).HOLD_SWEEPER_INTERVAL_MS).toBe(0);
    expect(loadEnv({ ...base, HOLD_SWEEPER_INTERVAL_MS: "1500" }).HOLD_SWEEPER_INTERVAL_MS).toBe(1500);
    expect(errorOf(() => loadEnv({ ...base, HOLD_SWEEPER_INTERVAL_MS: "-1" }))).toBe("Invalid environment: HOLD_SWEEPER_INTERVAL_MS");
    expect(errorOf(() => loadEnv({ ...base, HOLD_SWEEPER_INTERVAL_MS: "1.5" }))).toBe("Invalid environment: HOLD_SWEEPER_INTERVAL_MS");
    // Above the setInterval limit Node fires every 1 ms.
    expect(errorOf(() => loadEnv({ ...base, HOLD_SWEEPER_INTERVAL_MS: "2147483648" }))).toBe("Invalid environment: HOLD_SWEEPER_INTERVAL_MS");
  });

  it("testEnv turns the hold sweeper off", () => {
    expect(testEnv().HOLD_SWEEPER_INTERVAL_MS).toBe(0);
  });

  it("TRACKING_LINK_SECRET missing names it", () => {
    expect(errorOf(() => loadEnv(without("TRACKING_LINK_SECRET")))).toBe("Invalid environment: TRACKING_LINK_SECRET");
  });

  it("a 16-byte TRACKING_LINK_SECRET names it", () => {
    expect(errorOf(() => loadEnv({ ...base, TRACKING_LINK_SECRET: randomBytes(16).toString("base64") }))).toBe(
      "Invalid environment: TRACKING_LINK_SECRET",
    );
  });

  it.each(["ETA_WORKER_INTERVAL_MS", "KENNEL_OVERSTAY_INTERVAL_MS", "MEDIA_PURGE_INTERVAL_MS"] as const)(
    "%s follows the HOLD_SWEEPER_INTERVAL_MS rule (0 = off, int, max 2147483647)",
    (key) => {
      expect(loadEnv({ ...base, [key]: "0" })[key]).toBe(0);
      expect(loadEnv({ ...base, [key]: "1500" })[key]).toBe(1500);
      for (const bad of ["-1", "1.5", "2147483648"]) {
        expect(errorOf(() => loadEnv({ ...base, [key]: bad }))).toBe(`Invalid environment: ${key}`);
      }
    },
  );

  it("worker intervals default to ETA 300000, kennel overstay 300000, media purge 60000", () => {
    const env = loadEnv(base);
    expect(env.ETA_WORKER_INTERVAL_MS).toBe(300000);
    expect(env.KENNEL_OVERSTAY_INTERVAL_MS).toBe(300000);
    expect(env.MEDIA_PURGE_INTERVAL_MS).toBe(60000);
  });

  it("S3 defaults: region auto, bucket pet-media, path style on", () => {
    const env = loadEnv(base);
    expect(env.S3_REGION).toBe("auto");
    expect(env.S3_BUCKET).toBe("pet-media");
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
    expect(loadEnv({ ...base, S3_FORCE_PATH_STYLE: "false" }).S3_FORCE_PATH_STYLE).toBe(false);
  });

  it("S3_ENDPOINT must be a URL", () => {
    expect(loadEnv({ ...base, S3_ENDPOINT: "http://localhost:9010" }).S3_ENDPOINT).toBe("http://localhost:9010");
    expect(errorOf(() => loadEnv({ ...base, S3_ENDPOINT: "not a url" }))).toBe("Invalid environment: S3_ENDPOINT");
  });

  it("S3_ENDPOINT must be http(s)", () => {
    expect(errorOf(() => loadEnv({ ...base, S3_ENDPOINT: "localhost:9010" }))).toContain("S3_ENDPOINT");
    expect(errorOf(() => loadEnv({ ...base, S3_ENDPOINT: "ftp://x" }))).toContain("S3_ENDPOINT");
  });

  it("S3_REGION=auto needs S3_ENDPOINT", () => {
    expect(errorOf(() => loadEnv(without("S3_ENDPOINT")))).toContain("S3_REGION");
    expect(loadEnv({ ...without("S3_ENDPOINT"), S3_REGION: "us-east-1" }).S3_REGION).toBe("us-east-1");
    expect(loadEnv(base).S3_REGION).toBe("auto");
  });

  it.each(["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"])("%s missing names it", (key) => {
    expect(errorOf(() => loadEnv(without(key)))).toBe(`Invalid environment: ${key}`);
  });

  it("testEnv turns the visit workers off and sets a 32-byte tracking secret and S3 values", () => {
    const env = testEnv();
    expect(env.ETA_WORKER_INTERVAL_MS).toBe(0);
    expect(env.KENNEL_OVERSTAY_INTERVAL_MS).toBe(0);
    expect(env.MEDIA_PURGE_INTERVAL_MS).toBe(0);
    expect(Buffer.from(env.TRACKING_LINK_SECRET, "base64")).toHaveLength(32);
    expect(env.S3_ENDPOINT).toBe(process.env.S3_ENDPOINT || "http://localhost:9010");
    expect(env.S3_BUCKET).toBe(process.env.S3_BUCKET || "pet-media");
  });

  it("SMS defaults: console provider, notifications off, intervals 10000/10000/60000", () => {
    const env = loadEnv(base);
    expect(env.SMS_PROVIDER).toBe("console");
    expect(env.SMS_NOTIFICATIONS_ENABLED).toBe(false);
    expect(env.NOTIFY_DISPATCH_INTERVAL_MS).toBe(10000);
    expect(env.NOTIFY_SEND_INTERVAL_MS).toBe(10000);
    expect(env.REMINDER_WORKER_INTERVAL_MS).toBe(60000);
  });

  it("SMS_NOTIFICATIONS_ENABLED parses \"true\" and rejects other values by name", () => {
    expect(loadEnv({ ...base, SMS_NOTIFICATIONS_ENABLED: "true" }).SMS_NOTIFICATIONS_ENABLED).toBe(true);
    expect(loadEnv({ ...base, SMS_NOTIFICATIONS_ENABLED: "false" }).SMS_NOTIFICATIONS_ENABLED).toBe(false);
    expect(errorOf(() => loadEnv({ ...base, SMS_NOTIFICATIONS_ENABLED: "yes" }))).toBe(
      "Invalid environment: SMS_NOTIFICATIONS_ENABLED",
    );
  });

  const smsTwilio: Record<string, string> = {
    SMS_PROVIDER: "twilio",
    TWILIO_ACCOUNT_SID: "AC1",
    TWILIO_AUTH_TOKEN: "t",
    TWILIO_MESSAGING_SERVICE_SID: "MG1",
    API_PUBLIC_URL: "https://api.example.com",
  };

  it("SMS_PROVIDER=twilio with all keys passes", () => {
    const env = loadEnv({ ...base, ...smsTwilio });
    expect(env.SMS_PROVIDER).toBe("twilio");
    expect(env.API_PUBLIC_URL).toBe("https://api.example.com");
  });

  it.each(["TWILIO_MESSAGING_SERVICE_SID", "API_PUBLIC_URL", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"])(
    "SMS_PROVIDER=twilio without %s names it",
    (key) => {
      const env = { ...base, ...smsTwilio };
      delete env[key];
      expect(errorOf(() => loadEnv(env))).toBe(`Invalid environment: ${key}`);
    },
  );

  it("API_PUBLIC_URL must be a URL without a trailing slash", () => {
    expect(errorOf(() => loadEnv({ ...base, ...smsTwilio, API_PUBLIC_URL: "not a url" }))).toBe(
      "Invalid environment: API_PUBLIC_URL",
    );
    expect(errorOf(() => loadEnv({ ...base, ...smsTwilio, API_PUBLIC_URL: "https://api.example.com/" }))).toBe(
      "Invalid environment: API_PUBLIC_URL",
    );
  });

  it("production with SMS_PROVIDER=console fails with production requires twilio", () => {
    const result = EnvSchemaIssues({
      ...base,
      NODE_ENV: "production",
      OTP_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: "AC1",
      TWILIO_AUTH_TOKEN: "t",
      TWILIO_VERIFY_SERVICE_SID: "VA1",
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "re_1",
      EMAIL_FROM: "Salon <hi@example.com>",
      SMS_PROVIDER: "console",
    });
    expect(result).toEqual([{ path: "SMS_PROVIDER", message: "production requires twilio" }]);
  });

  it("fake SMS outside test names SMS_PROVIDER; in test it passes", () => {
    expect(errorOf(() => loadEnv({ ...base, SMS_PROVIDER: "fake" }))).toBe("Invalid environment: SMS_PROVIDER");
    expect(loadEnv({ ...base, NODE_ENV: "test", SMS_PROVIDER: "fake" }).SMS_PROVIDER).toBe("fake");
  });

  it("testEnv uses the fake SMS provider and turns the notification workers off", () => {
    const env = testEnv();
    expect(env.SMS_PROVIDER).toBe("fake");
    expect(env.SMS_NOTIFICATIONS_ENABLED).toBe(false);
    expect(env.NOTIFY_DISPATCH_INTERVAL_MS).toBe(0);
    expect(env.NOTIFY_SEND_INTERVAL_MS).toBe(0);
    expect(env.REMINDER_WORKER_INTERVAL_MS).toBe(0);
  });
});
