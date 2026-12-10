import type { NotificationChannel, NotificationStatus } from "@prisma/client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GOOGLE_JWKS } from "../../../src/auth/google/google-jwks.js";
import { IDENTITY_LINKED_EVENT } from "../../../src/auth/google/identity-link.service.js";
import { DispatcherWorker } from "../../../src/notifications/dispatcher.worker.js";
import { FakeSmsProvider } from "../../../src/notifications/fake-sms.provider.js";
import { SenderWorker } from "../../../src/notifications/sender.worker.js";
import { SMS_PROVIDER } from "../../../src/notifications/sms-provider.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createTestGoogle, TEST_GOOGLE_CLIENT_ID, type TestGoogle } from "../google.js";
import { seedFixture, type Fixture } from "../helpers.js";
import { customerToken } from "../tokens.js";

type Ctx = Awaited<ReturnType<typeof createIntegrationApp>>;
type Agent = ReturnType<typeof request.agent>;

const MIN = 60_000;
const VARS = { shop: "Main", timezone: "America/New_York", petNames: ["Max"], startsAt: new Date(Date.now() + 26 * 60 * MIN).toISOString(), readyAt: null };

describe("DELETE /me and the notification log", () => {
  let ctx: Ctx;
  let f: Fixture;
  let seq = 0;

  beforeEach(async () => {
    ctx = await createIntegrationApp({ env: { SMS_NOTIFICATIONS_ENABLED: "true", API_PUBLIC_URL: "https://api.example.test" } });
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    ctx.app.get<FakeSmsProvider>(SMS_PROVIDER).reset();
  });
  afterEach(async () => {
    await ctx?.close();
  });

  const deleteMe = async () =>
    request(ctx.app.getHttpServer())
      .delete("/v1/me")
      .set("Authorization", `Bearer ${await customerToken(ctx.app, { sub: f.customerId, org: f.orgId })}`);

  async function logRow(o: { status: NotificationStatus; customerId?: string; channel?: NotificationChannel; templateKey?: string }) {
    seq += 1;
    const channel = o.channel ?? "SMS";
    const row = await ctx.prisma.notificationLog.create({
      data: {
        organizationId: f.orgId,
        customerId: o.customerId ?? f.customerId,
        templateKey: o.templateKey ?? "appointment.confirmed",
        locale: "en",
        channel,
        provider: channel === "SMS" ? "fake" : "email",
        status: o.status,
        dedupeKey: `privacy:${seq}`,
        vars: channel === "EMAIL" ? { to: "owner@example.test", googleEmail: "owner@gmail.com" } : VARS,
        nextAttemptAt: o.status === "QUEUED" ? new Date(Date.now() - MIN) : null,
        providerMessageId: o.status === "SENT" ? `fake-${seq}` : null,
        sentAt: o.status === "SENT" ? new Date(Date.now() - 5 * MIN) : null,
        error: o.status === "FAILED" ? "provider_error" : null,
        createdAt: new Date(Date.now() - 2 * MIN),
      },
    });
    return row.id;
  }

  async function grantSms(customerId: string): Promise<void> {
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId, channel: "SMS", granted: true, source: "BOOKING_FORM", changedAt: new Date(Date.now() - 60 * MIN) },
    });
  }

  it("DELETE /me skips queued rows and clears vars", async () => {
    await grantSms(f.customerId);
    const sms = await logRow({ status: "QUEUED" });
    const email = await logRow({ status: "QUEUED", channel: "EMAIL", templateKey: "customer.identity_linked" });

    const res = await deleteMe();
    expect(res.status).toBe(204);

    for (const id of [sms, email]) {
      expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: "SKIPPED",
        error: "customer_deleted",
        nextAttemptAt: null,
        customerId: null,
        vars: {},
      });
    }
    // Nothing goes out afterwards.
    await ctx.app.get(SenderWorker).runOnce();
    expect(ctx.app.get<FakeSmsProvider>(SMS_PROVIDER).sent).toHaveLength(0);
    // Consent rows stay as evidence.
    expect(await ctx.prisma.notificationConsent.count({ where: { customerId: f.customerId } })).toBe(1);
  });

  it("sent rows keep status but lose vars and customer_id", async () => {
    const sent = await logRow({ status: "SENT" });
    const failed = await logRow({ status: "FAILED" });
    const skipped = await logRow({ status: "SKIPPED" });
    const other = await ctx.prisma.customer.create({
      data: { organizationId: f.orgId, phoneE164: "+13055550299", locale: "en", createdVia: "ONLINE" },
    });
    const othersRow = await logRow({ status: "QUEUED", customerId: other.id });

    expect((await deleteMe()).status).toBe(204);

    expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: sent } })).toMatchObject({
      status: "SENT",
      error: null,
      customerId: null,
      vars: {},
      providerMessageId: expect.any(String),
      sentAt: expect.any(Date),
    });
    expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: failed } })).toMatchObject({
      status: "FAILED",
      error: "provider_error",
      customerId: null,
      vars: {},
    });
    expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: skipped } })).toMatchObject({ status: "SKIPPED", customerId: null, vars: {} });
    // Another customer's rows are untouched.
    expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: othersRow } })).toMatchObject({
      status: "QUEUED",
      customerId: other.id,
      vars: VARS,
    });
  });

  it("a row queued after the deletion is skipped and scrubbed by the sender (R17)", async () => {
    expect((await deleteMe()).status).toBe(204);
    // Inserted late, e.g. by a dispatch that read the customer before DELETE /me committed.
    const late = await logRow({ status: "QUEUED" });

    await ctx.app.get(SenderWorker).runOnce();
    expect(ctx.app.get<FakeSmsProvider>(SMS_PROVIDER).sent).toHaveLength(0);
    expect(await ctx.prisma.notificationLog.findUniqueOrThrow({ where: { id: late } })).toMatchObject({
      status: "SKIPPED",
      error: "customer_deleted",
      customerId: null,
      vars: {},
    });
  });

  it("dispatch strips the email addresses from a processed identity_linked payload (R18)", async () => {
    const event = await ctx.prisma.outboxEvent.create({
      data: {
        organizationId: f.orgId,
        type: IDENTITY_LINKED_EVENT,
        payload: { customerId: f.customerId, googleEmail: "g@example.test", notifyEmail: "owner@example.test" },
      },
    });
    const other = await ctx.prisma.outboxEvent.create({
      data: { organizationId: f.orgId, type: IDENTITY_LINKED_EVENT, payload: { customerId: f.customerId, googleEmail: "g2@example.test" } },
    });

    expect(await ctx.app.get(DispatcherWorker).runOnce()).toBe(2);

    for (const id of [event.id, other.id]) {
      const row = await ctx.prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
      expect(row.processedAt).not.toBeNull();
      expect(row.payload).toEqual({ customerId: f.customerId });
    }
    // The log rows carry what the sender needs.
    expect(await ctx.prisma.notificationLog.count({ where: { outboxEventId: event.id } })).toBe(2);
  });
});

const PHONE = "+13055550210";

describe("Google link notice decided in the verify transaction", () => {
  let ctx: Ctx;
  let f: Fixture;
  let google: TestGoogle;
  const browser = () => request.agent(ctx.app.getHttpServer());

  const getTicket = async (agent: Agent): Promise<string> => {
    const nonceRes = await agent.post("/v1/auth/google/nonce").send({});
    expect(nonceRes.status).toBe(200);
    const res = await agent
      .post("/v1/auth/google")
      .set("x-token-transport", "body")
      .send({ idToken: await google.sign({ nonce: nonceRes.body.nonce as string, sub: "g-sub-privacy" }) });
    expect(res.body.status).toBe("PHONE_REQUIRED");
    return res.body.linkTicket as string;
  };
  const verify = (agent: Agent, linkTicket: string) =>
    agent.post("/v1/auth/otp/verify").set("x-token-transport", "body").send({ phone: PHONE, code: "000000", linkTicket });
  const noticeRows = () => ctx.prisma.outboxEvent.findMany({ where: { type: IDENTITY_LINKED_EVENT } });
  const customerData = () => ({ organizationId: f.orgId, phoneE164: PHONE, name: "Existing Name", email: "old@example.test", locale: "en", createdVia: "ONLINE" as const });

  beforeAll(async () => {
    google = await createTestGoogle();
    ctx = await createIntegrationApp({
      env: { GOOGLE_OAUTH_CLIENT_IDS: TEST_GOOGLE_CLIENT_ID },
      override: (b) => b.overrideProvider(GOOGLE_JWKS).useValue(google.jwks),
    });
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
  });
  beforeEach(async () => {
    await ctx.redis.flushdb();
    await ctx.prisma.auditLog.deleteMany();
    await ctx.prisma.refreshToken.deleteMany();
    await ctx.prisma.outboxEvent.deleteMany();
    await ctx.prisma.customerIdentity.deleteMany();
    await ctx.prisma.customer.deleteMany({ where: { id: { not: f.customerId } } });
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it("a customer created by the same verify gets no identity_linked row", async () => {
    const agent = browser();
    const res = await verify(agent, await getTicket(agent));
    expect(res.status).toBe(200);
    expect(res.body.identityLinked).toBe(true);
    expect(await noticeRows()).toHaveLength(0);
  });

  it("notify is true for a customer that existed before the verify", async () => {
    const existing = await ctx.prisma.customer.create({ data: customerData() });
    const agent = browser();
    const res = await verify(agent, await getTicket(agent));
    expect(res.status).toBe(200);
    expect(res.body.identityLinked).toBe(true);
    const rows = await noticeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ customerId: existing.id, notifyEmail: "old@example.test" });
  });

  it("notify is true for a customer committed while the verify waits on its row (decided under the lock)", async () => {
    const agent = browser();
    const ticket = await getTicket(agent);
    let pending: Promise<request.Response> | undefined;
    // The customer is inserted in a transaction that commits only once the verify waits on it:
    // a read before the verify transaction would miss it, a read under the row lock sees it.
    const created = await ctx.prisma.$transaction(
      async (tx) => {
        const c = await tx.customer.create({ data: customerData() });
        pending = verify(agent, ticket).then((r) => r);
        const deadline = Date.now() + 10_000;
        for (;;) {
          const [w] = await ctx.prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'`;
          if ((w?.n ?? 0) > 0) break;
          if (Date.now() > deadline) throw new Error("verify never waited on the uncommitted customer");
          await new Promise((r) => setTimeout(r, 25));
        }
        return c;
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(200);
    expect(res.body.identityLinked).toBe(true);
    const rows = await noticeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ customerId: created.id });
    expect(await ctx.prisma.customer.count({ where: { organizationId: f.orgId, phoneE164: PHONE } })).toBe(1);
  });
});
