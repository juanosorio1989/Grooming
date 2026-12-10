import { Logger } from "@nestjs/common";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsentService } from "../../../src/notifications/consent.service.js";
import { twilioSignature } from "../../../src/notifications/twilio-signature.js";
import { createIntegrationApp, resetState } from "../app.js";
import { seedFixture, type Fixture } from "../helpers.js";

// Throwaway test values, never real credentials.
const API = "https://api.example.test";
const TOKEN = "test-twilio-auth-token";
const INBOUND = "/v1/webhooks/twilio/inbound";
const STATUS = "/v1/webhooks/twilio/status";
const PHONE = "+13055550100"; // seedFixture's customer phone, in every org
const BEFORE = new Date("2026-12-01T10:00:00.000Z");

describe("Twilio webhooks", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;

  beforeEach(async () => {
    ctx = await createIntegrationApp({ env: { TRUST_PROXY: "1", API_PUBLIC_URL: API, TWILIO_AUTH_TOKEN: TOKEN } });
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const form = (params: Record<string, string>) => new URLSearchParams(params).toString();
  /** POST `params` form-encoded, signed for `path` unless `signature` is given (null = no header). */
  function post(path: string, params: Record<string, string>, signature?: string | null, ip = "203.0.113.50") {
    const req = request(server()).post(path).set("X-Forwarded-For", ip).type("form");
    const sig = signature === undefined ? twilioSignature(TOKEN, `${API}${path}`, params) : signature;
    if (sig !== null) req.set("X-Twilio-Signature", sig);
    return req.send(form(params));
  }
  const inbound = (body: string, extra: Record<string, string> = {}) =>
    post(INBOUND, { MessageSid: "SM00000000000000000000000000000001", AccountSid: "AC1", From: PHONE, To: "+18885550000", Body: body, ...extra });

  const grant = (orgId: string, customerId: string, granted: boolean, source: "PROFILE" | "INBOUND_STOP" = "PROFILE") =>
    ctx.prisma.notificationConsent.create({ data: { organizationId: orgId, customerId, channel: "SMS", granted, source, changedAt: BEFORE } });
  const smsRows = (customerId: string) =>
    ctx.prisma.notificationConsent.findMany({ where: { customerId, channel: "SMS" }, orderBy: [{ changedAt: "asc" }, { id: "asc" }] });
  const consentOf = (orgId: string, customerId: string) => ctx.app.get(ConsentService).smsConsent(ctx.prisma, orgId, customerId);

  function expectTwiml(res: request.Response): void {
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/xml/);
    expect(res.text).toBe("<Response/>");
  }

  it("rejects a bad signature with 403 and changes no consent", async () => {
    await grant(f.orgId, f.customerId, true);
    const params = { From: PHONE, To: "+18885550000", Body: "STOP", OptOutType: "STOP" };
    const forged = [
      await post(INBOUND, params, null),
      await post(INBOUND, params, ""),
      await post(INBOUND, params, twilioSignature("another-token", `${API}${INBOUND}`, params)),
      await post(INBOUND, params, twilioSignature(TOKEN, `${API}${STATUS}`, params)),
      await post(INBOUND, params, twilioSignature(TOKEN, `${API}${INBOUND}`, { ...params, Body: "HELP" })),
    ];
    for (const res of forged) expect(res.status).toBe(403);
    expect(await smsRows(f.customerId)).toHaveLength(1);
    expect(await consentOf(f.orgId, f.customerId)).toBe(true);
    expect(await ctx.prisma.auditLog.count({ where: { action: "customer.consent" } })).toBe(0);

    const row = await ctx.prisma.notificationLog.create({ data: logRow("SENT", "SM_forged") });
    const status = { MessageSid: "SM_forged", MessageStatus: "delivered" };
    expect((await post(STATUS, status, twilioSignature("another-token", `${API}${STATUS}`, status))).status).toBe(403);
    expect((await post(STATUS, status, null)).status).toBe(403);
    expect((await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("SENT");
  });

  it("answers 403 to everything when API_PUBLIC_URL or the auth token is not configured", async () => {
    await ctx.close();
    for (const env of [{ TWILIO_AUTH_TOKEN: TOKEN }, { API_PUBLIC_URL: API }] as Record<string, string>[]) {
      ctx = await createIntegrationApp({ env: { TRUST_PROXY: "1", ...env } });
      await grant(f.orgId, f.customerId, true);
      const res = await inbound("STOP");
      expect(res.status).toBe(403);
      expect(await consentOf(f.orgId, f.customerId)).toBe(true);
      await ctx.prisma.notificationConsent.deleteMany({});
      await ctx.close();
    }
    ctx = await createIntegrationApp({ env: { TRUST_PROXY: "1", API_PUBLIC_URL: API, TWILIO_AUTH_TOKEN: TOKEN } });
  });

  it("STOP turns consent off for the phone in two orgs with INBOUND_STOP rows", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    await grant(f.orgId, f.customerId, true);
    await grant(other.orgId, other.customerId, true);

    expectTwiml(await inbound(" stop "));

    for (const [orgId, customerId] of [
      [f.orgId, f.customerId],
      [other.orgId, other.customerId],
    ] as const) {
      expect((await smsRows(customerId)).at(-1)).toMatchObject({ organizationId: orgId, granted: false, source: "INBOUND_STOP" });
      const audits = await ctx.prisma.auditLog.findMany({ where: { action: "customer.consent", entityId: customerId } });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ organizationId: orgId, actorType: "SYSTEM", actorId: null, ip: null });
    }
  });

  it("ALTO works like STOP", async () => {
    await grant(f.orgId, f.customerId, true);
    expectTwiml(await inbound("Alto"));
    expect((await smsRows(f.customerId)).at(-1)).toMatchObject({ granted: false, source: "INBOUND_STOP" });
  });

  it("OptOutType wins over the body", async () => {
    await grant(f.orgId, f.customerId, true);
    expectTwiml(await inbound("please stop texting me", { OptOutType: "STOP" }));
    expect(await consentOf(f.orgId, f.customerId)).toBe(false);
    expectTwiml(await inbound("STOP", { OptOutType: "HELP" }));
    expect(await smsRows(f.customerId)).toHaveLength(2);
  });

  it("START restores only rows stopped by INBOUND_STOP", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const third = await seedFixture(ctx.prisma, { slug: "third-salon" });
    await grant(f.orgId, f.customerId, true);
    await grant(other.orgId, other.customerId, true);
    await grant(third.orgId, third.customerId, true);
    expectTwiml(await inbound("STOP"));
    // After the STOP, the other org's customer turns consent on and then off from the profile.
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: other.orgId, customerId: other.customerId, channel: "SMS", granted: false, source: "PROFILE", changedAt: new Date(Date.now() + 60_000) },
    });

    expectTwiml(await inbound("start"));

    expect((await smsRows(f.customerId)).at(-1)).toMatchObject({ granted: true, source: "INBOUND_START" });
    expect((await smsRows(third.customerId)).at(-1)).toMatchObject({ granted: true, source: "INBOUND_START" });
    expect(await consentOf(other.orgId, other.customerId)).toBe(false);
    expect((await smsRows(other.customerId)).at(-1)).toMatchObject({ granted: false, source: "PROFILE" });
    const startAudits = await ctx.prisma.auditLog.findMany({ where: { action: "customer.consent", after: { path: ["source"], equals: "INBOUND_START" } } });
    expect(startAudits.map((a) => a.entityId).sort()).toEqual([f.customerId, third.customerId].sort());
    for (const a of startAudits) {
      expect(a).toMatchObject({ actorType: "SYSTEM", actorId: null, ip: null });
      expect(a.after).toEqual({ channel: "SMS", granted: true, source: "INBOUND_START" });
    }

    // Idempotent: a second START writes nothing.
    const rowsBefore = await ctx.prisma.notificationConsent.count();
    expectTwiml(await inbound("UNSTOP"));
    expect(await ctx.prisma.notificationConsent.count()).toBe(rowsBefore);
  });

  it("START never grants a customer without an INBOUND_STOP row", async () => {
    expectTwiml(await inbound("YES"));
    expect(await smsRows(f.customerId)).toHaveLength(0);
  });

  it("HELP changes nothing", async () => {
    await grant(f.orgId, f.customerId, true);
    expectTwiml(await inbound("HELP"));
    expectTwiml(await inbound("see you at 10"));
    expectTwiml(await inbound("", { OptOutType: "HELP" }));
    expect(await smsRows(f.customerId)).toHaveLength(1);
    expect(await consentOf(f.orgId, f.customerId)).toBe(true);
  });

  it("verifies the params exactly as sent (bracketed keys are not nested, repeated keys are refused)", async () => {
    await grant(f.orgId, f.customerId, true);
    const params = { From: PHONE, Body: "STOP", "AddOns[status]": "successful" };
    expectTwiml(await post(INBOUND, params));
    expect(await consentOf(f.orgId, f.customerId)).toBe(false);

    const repeated = request(server()).post(INBOUND).set("X-Forwarded-For", "203.0.113.50").type("form");
    repeated.set("X-Twilio-Signature", twilioSignature(TOKEN, `${API}${INBOUND}`, { From: PHONE, Body: "START" }));
    expect((await repeated.send(`From=${encodeURIComponent(PHONE)}&Body=START&Body=START`)).status).toBe(403);
  });

  it("answers 500 without logging the phone when applying the opt-out fails", async () => {
    const errors = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const warns = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    vi.spyOn(ctx.app.get(ConsentService), "applyStop").mockRejectedValue(new Error(`boom for ${PHONE}`));
    const res = await inbound("STOP");
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("3055550100");
    const logged = JSON.stringify([...errors.mock.calls, ...warns.mock.calls]);
    expect(logged).not.toContain("3055550100");
    expect(logged).not.toContain("boom");
  });

  it("rate limits inbound to 120 per minute per IP, in its own bucket", async () => {
    const params = { From: PHONE, Body: "HELP" };
    for (let i = 0; i < 120; i++) expect((await post(INBOUND, params, null, "203.0.113.60")).status).toBe(403);
    expect((await post(INBOUND, params, undefined, "203.0.113.60")).status).toBe(429);
    // The status bucket is separate: still open for the same IP.
    expect((await post(STATUS, { MessageSid: "SMx", MessageStatus: "sent" }, undefined, "203.0.113.60")).status).toBe(204);
    expectTwiml(await post(INBOUND, params, undefined, "203.0.113.61"));
    expect(await ctx.redis.keys("rl:twilio:ip:inbound:*")).toHaveLength(2);
  });

  it("rate limits status to 600 per minute per IP; a status burst never blocks an inbound STOP", async () => {
    await grant(f.orgId, f.customerId, true);
    const sent = { MessageSid: "SMx", MessageStatus: "sent" };
    for (let i = 0; i < 600; i++) expect((await post(STATUS, sent, undefined, "203.0.113.70")).status).toBe(204);
    expect((await post(STATUS, sent, undefined, "203.0.113.70")).status).toBe(429);
    expectTwiml(await post(INBOUND, { From: PHONE, Body: "STOP" }, undefined, "203.0.113.70"));
    expect(await consentOf(f.orgId, f.customerId)).toBe(false);
  });

  function logRow(status: "QUEUED" | "SENT" | "DELIVERED" | "FAILED" | "SKIPPED", providerMessageId: string | null, dedupeKey = `test:${providerMessageId}`) {
    return {
      organizationId: f.orgId,
      customerId: f.customerId,
      templateKey: "appointment.confirmed",
      locale: "en",
      channel: "SMS" as const,
      provider: "twilio",
      providerMessageId,
      status,
      dedupeKey,
    };
  }
  const status = (sid: string, messageStatus: string, extra: Record<string, string> = {}) =>
    post(STATUS, { MessageSid: sid, SmsSid: sid, AccountSid: "AC1", MessageStatus: messageStatus, SmsStatus: messageStatus, To: PHONE, ...extra });
  const logOf = (id: string) => ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id } });

  it("status delivered → DELIVERED; a later failed does not override", async () => {
    const row = await ctx.prisma.notificationLog.create({ data: logRow("SENT", "SM_a") });
    expect((await status("SM_a", "sent")).status).toBe(204);
    expect((await logOf(row.id)).status).toBe("SENT");
    expect((await status("SM_a", "delivered")).status).toBe(204);
    expect(await logOf(row.id)).toMatchObject({ status: "DELIVERED", error: null });
    expect((await status("SM_a", "failed", { ErrorCode: "30008" })).status).toBe(204);
    expect((await status("SM_a", "undelivered", { ErrorCode: "30003" })).status).toBe(204);
    expect(await logOf(row.id)).toMatchObject({ status: "DELIVERED", error: null });
  });

  it("status undelivered or failed → FAILED with the ErrorCode", async () => {
    const a = await ctx.prisma.notificationLog.create({ data: logRow("SENT", "SM_b") });
    const b = await ctx.prisma.notificationLog.create({ data: logRow("SENT", "SM_c") });
    expect((await status("SM_b", "undelivered", { ErrorCode: "30003" })).status).toBe(204);
    expect((await status("SM_c", "failed")).status).toBe(204);
    expect(await logOf(a.id)).toMatchObject({ status: "FAILED", error: "30003" });
    expect(await logOf(b.id)).toMatchObject({ status: "FAILED", error: "failed" });
    // A later delivered wins: Twilio's delivery receipt is the final word.
    expect((await status("SM_b", "delivered")).status).toBe(204);
    expect(await logOf(a.id)).toMatchObject({ status: "DELIVERED", error: null });
  });

  it("status leaves SKIPPED and QUEUED rows alone", async () => {
    const skipped = await ctx.prisma.notificationLog.create({ data: { ...logRow("SKIPPED", "SM_d"), error: "not_relevant" } });
    const queued = await ctx.prisma.notificationLog.create({ data: logRow("QUEUED", "SM_e") });
    expect((await status("SM_d", "delivered")).status).toBe(204);
    expect((await status("SM_e", "failed", { ErrorCode: "30008" })).status).toBe(204);
    expect(await logOf(skipped.id)).toMatchObject({ status: "SKIPPED", error: "not_relevant" });
    expect(await logOf(queued.id)).toMatchObject({ status: "QUEUED", error: null });
  });

  it("unknown MessageSid → 204, no change", async () => {
    const row = await ctx.prisma.notificationLog.create({ data: logRow("SENT", "SM_known") });
    expect((await status("SM_unknown", "delivered")).status).toBe(204);
    expect((await post(STATUS, { MessageStatus: "delivered" })).status).toBe(204);
    expect((await logOf(row.id)).status).toBe("SENT");
  });
});
