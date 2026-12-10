import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaffAppointmentViewSchema } from "@grooming/contracts";
import { ApplyStopError, ConsentService } from "../../../src/notifications/consent.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { FROM, seedBookableTuesday } from "../bookable-day.js";
import { seedFixture, type Fixture } from "../helpers.js";
import { customerToken, staffToken } from "../tokens.js";

type SlotView = { startsAt: string; readyAt: string; bookingMode: string; pets: { petId?: string; ref?: string }[] };

describe("SMS consent capture and views", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;

  // A fresh app per test: TenancyService and LocationService cache the seeded org and location.
  beforeEach(async () => {
    ctx = await createIntegrationApp({ env: { TRUST_PROXY: "1" } });
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    await seedBookableTuesday(ctx.prisma, f);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const auth = <T extends request.Test>(req: T, token: string) => req.set("Authorization", `Bearer ${token}`);
  const ownerToken = () => customerToken(ctx.app, { sub: f.customerId, org: f.orgId });
  const reception = () => staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "RECEPTION" });
  const savedPet = () => ({ petId: f.petId, serviceIds: [f.serviceId] });
  const smsRows = (customerId = f.customerId) =>
    ctx.prisma.notificationConsent.findMany({ where: { customerId, channel: "SMS" }, orderBy: [{ changedAt: "asc" }, { id: "asc" }] });
  const consentAudits = (customerId = f.customerId) =>
    ctx.prisma.auditLog.findMany({ where: { action: "customer.consent", entityId: customerId }, orderBy: [{ at: "asc" }, { id: "asc" }] });
  const patchMe = (token: string, body: object) => auth(request(server()).patch("/v1/me").set("X-Forwarded-For", "203.0.113.7").send(body), token);

  async function firstSlot(token: string, extra: Record<string, string> = {}): Promise<SlotView> {
    const res = await auth(request(server()).get("/v1/availability").query({ from: FROM, pets: JSON.stringify([savedPet()]), ...extra }), token);
    expect(res.status).toBe(200);
    return (res.body.slots as SlotView[])[0]!;
  }

  /** A customer hold for the fixture's saved pet on the first slot. */
  async function hold(token: string): Promise<string> {
    const slot = await firstSlot(token);
    const res = await auth(request(server()).post("/v1/holds").set("X-Forwarded-For", "203.0.113.20").send({ pets: [savedPet()], slot }), token);
    expect(res.status).toBe(201);
    return res.body.holdId as string;
  }
  const confirm = (token: string, body: object) =>
    auth(request(server()).post("/v1/appointments").set("X-Forwarded-For", "203.0.113.9").send(body), token);

  it("confirm with smsConsent true writes one BOOKING_FORM row and GET /me shows smsConsent true", async () => {
    const token = await ownerToken();
    const holdId = await hold(token);
    const res = await confirm(token, { holdId, smsConsent: true });
    expect(res.status).toBe(201);

    const rows = await smsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organizationId: f.orgId, channel: "SMS", granted: true, source: "BOOKING_FORM" });
    const audits = await consentAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: f.orgId,
      actorType: "CUSTOMER",
      actorId: f.customerId,
      entity: "customer",
      after: { channel: "SMS", granted: true, source: "BOOKING_FORM" },
      ip: "203.0.113.9",
    });

    const me = await auth(request(server()).get("/v1/me"), token);
    expect(me.status).toBe(200);
    expect(me.body.smsConsent).toBe(true);
  });

  it("confirm without smsConsent writes nothing", async () => {
    const token = await ownerToken();
    const holdId = await hold(token);
    expect((await confirm(token, { holdId })).status).toBe(201);
    expect(await ctx.prisma.notificationConsent.count()).toBe(0);
    expect(await consentAudits()).toHaveLength(0);
    expect((await auth(request(server()).get("/v1/me"), token)).body.smsConsent).toBe(false);
  });

  it("confirm with smsConsent true when already granted writes nothing more", async () => {
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "PROFILE" },
    });
    const token = await ownerToken();
    const holdId = await hold(token);
    expect((await confirm(token, { holdId, smsConsent: true })).status).toBe(201);
    expect((await smsRows()).map((r) => r.source)).toEqual(["PROFILE"]);
    expect(await consentAudits()).toHaveLength(0);
  });

  it("PATCH /me smsConsent false after true appends a PROFILE row; same value again writes nothing", async () => {
    const token = await ownerToken();
    const on = await patchMe(token, { smsConsent: true });
    expect(on.status).toBe(200);
    expect(on.body.smsConsent).toBe(true);
    const off = await patchMe(token, { smsConsent: false });
    expect(off.status).toBe(200);
    expect(off.body.smsConsent).toBe(false);
    const again = await patchMe(token, { smsConsent: false });
    expect(again.status).toBe(200);
    expect(again.body.smsConsent).toBe(false);

    expect((await smsRows()).map((r) => [r.granted, r.source])).toEqual([
      [true, "PROFILE"],
      [false, "PROFILE"],
    ]);
    const audits = await consentAudits();
    expect(audits.map((a) => a.after)).toEqual([
      { channel: "SMS", granted: true, source: "PROFILE" },
      { channel: "SMS", granted: false, source: "PROFILE" },
    ]);
    expect(audits.every((a) => a.actorType === "CUSTOMER" && a.actorId === f.customerId && a.ip === "203.0.113.7")).toBe(true);
    // The profile audit rows never carry the consent value (it has its own audit action).
    const updates = await ctx.prisma.auditLog.findMany({ where: { action: "customer.update", entityId: f.customerId } });
    expect(updates).toHaveLength(3);
    for (const u of updates) {
      expect(u.before).not.toHaveProperty("smsConsent");
      expect(u.after).not.toHaveProperty("smsConsent");
    }
  });

  it("two concurrent PATCH /me with the same new value append exactly one row", async () => {
    const token = await ownerToken();
    const results = await Promise.all([patchMe(token, { smsConsent: true }), patchMe(token, { smsConsent: true }), patchMe(token, { smsConsent: true })]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await smsRows()).toHaveLength(1);
    expect(await consentAudits()).toHaveLength(1);
  });

  it("staff create with smsConsent true writes a RECEPTION row and an audit row", async () => {
    const token = await reception();
    const res = await auth(request(server()).post("/v1/staff/customers").set("X-Forwarded-For", "203.0.113.5"), token).send({
      name: "Bea",
      phone: "+13055550200",
      locale: "en",
      smsConsent: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.smsConsent).toBe(true);
    const id = res.body.id as string;

    const rows = await smsRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organizationId: f.orgId, granted: true, source: "RECEPTION" });
    const audits = await consentAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: "STAFF",
      actorId: f.staffA,
      entity: "customer",
      after: { channel: "SMS", granted: true, source: "RECEPTION" },
      ip: "203.0.113.5",
    });
    const created = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "customer.create", entityId: id } });
    expect(created.after).not.toHaveProperty("smsConsent");
  });

  it("staff create without smsConsent and false write no row; staff patch grants and withdraws with RECEPTION rows", async () => {
    const token = await reception();
    const create = (phone: string, extra: object) =>
      auth(request(server()).post("/v1/staff/customers"), token).send({ name: "Bea", phone, locale: "en", ...extra });
    const a = await create("+13055550201", {});
    const b = await create("+13055550202", { smsConsent: false });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.body.smsConsent, b.body.smsConsent]).toEqual([false, false]);
    expect(await ctx.prisma.notificationConsent.count()).toBe(0);

    const patch = (body: object) => auth(request(server()).patch(`/v1/staff/customers/${f.customerId}`), token).send(body);
    const on = await patch({ smsConsent: true });
    expect(on.status).toBe(200);
    expect(on.body.smsConsent).toBe(true);
    // A patch without smsConsent leaves it as is.
    const other = await patch({ name: "Ana Maria" });
    expect(other.body.smsConsent).toBe(true);
    const off = await patch({ smsConsent: false });
    expect(off.body.smsConsent).toBe(false);
    expect((await smsRows()).map((r) => [r.granted, r.source])).toEqual([
      [true, "RECEPTION"],
      [false, "RECEPTION"],
    ]);
    const updates = await ctx.prisma.auditLog.findMany({ where: { action: "customer.update", entityId: f.customerId } });
    for (const u of updates) {
      expect(u.before).not.toHaveProperty("smsConsent");
      expect(u.after).not.toHaveProperty("smsConsent");
    }
  });

  it("staff customer search and get return each customer's current smsConsent", async () => {
    const bea = await ctx.prisma.customer.create({
      data: { organizationId: f.orgId, phoneE164: "+13055550200", name: "Bea", locale: "en", createdVia: "ONLINE" },
    });
    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    // Ana: granted then withdrawn; Bea: granted. Inserted out of time order on purpose.
    await ctx.prisma.notificationConsent.createMany({
      data: [
        { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: false, source: "PROFILE", changedAt: t1 },
        { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "BOOKING_FORM", changedAt: t0 },
        { organizationId: f.orgId, customerId: bea.id, channel: "SMS", granted: true, source: "RECEPTION", changedAt: t0 },
        // Another channel never counts.
        { organizationId: f.orgId, customerId: f.customerId, channel: "WHATSAPP", granted: true, source: "PROFILE", changedAt: t1 },
      ],
    });
    const token = await reception();
    const list = await auth(request(server()).get("/v1/staff/customers"), token);
    expect(list.status).toBe(200);
    expect(list.body.map((c: { name: string; smsConsent: boolean }) => [c.name, c.smsConsent])).toEqual([
      ["Ana", false],
      ["Bea", true],
    ]);
    expect((await auth(request(server()).get(`/v1/staff/customers/${bea.id}`), token)).body.smsConsent).toBe(true);
  });

  it("smsConsentMany answers every id, false without rows, and only within the organization", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: other.orgId, customerId: other.customerId, channel: "SMS", granted: true, source: "PROFILE" },
    });
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "PROFILE" },
    });
    const consent = ctx.app.get(ConsentService);
    const map = await consent.smsConsentMany(ctx.prisma, f.orgId, [f.customerId, other.customerId, f.customerId]);
    expect([...map.entries()].sort()).toEqual([[f.customerId, true], [other.customerId, false]].sort());
    expect(await consent.smsConsentMany(ctx.prisma, f.orgId, [])).toEqual(new Map());
    expect(await consent.smsConsent(ctx.prisma, f.orgId, other.customerId)).toBe(false);
  });

  it("setSms orders rows strictly after the latest one, even when that row is in the future", async () => {
    const future = new Date(Date.now() + 3_600_000);
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "PROFILE", changedAt: future },
    });
    const consent = ctx.app.get(ConsentService);
    const wrote = await ctx.prisma.$transaction((tx) => consent.setSms(tx, f.orgId, f.customerId, false, "INBOUND_STOP"));
    expect(wrote).toBe(true);
    expect(await consent.smsConsent(ctx.prisma, f.orgId, f.customerId)).toBe(false);
    const rows = await smsRows();
    expect(rows.map((r) => r.source)).toEqual(["PROFILE", "INBOUND_STOP"]);
    expect(rows[1]!.changedAt.getTime()).toBeGreaterThan(future.getTime());
    expect(await ctx.prisma.$transaction((tx) => consent.setSms(tx, f.orgId, f.customerId, false, "INBOUND_STOP"))).toBe(false);
  });

  it("concurrent setSms calls for one customer append once (customer row lock)", async () => {
    const consent = ctx.app.get(ConsentService);
    // A writes and keeps its transaction open until released. B starts only once A holds the
    // lock. A is released when B is seen waiting on a lock, or when B has finished (which only
    // happens without the lock: B then read "no consent" before A committed and wrote too).
    // No step depends on timing; the poll only decides when to release A.
    let aHolds!: () => void;
    const aHolding = new Promise<void>((r) => (aHolds = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const a = ctx.prisma.$transaction(
      async (tx) => {
        const wrote = await consent.setSms(tx, f.orgId, f.customerId, true, "INBOUND_START");
        aHolds();
        await released;
        return wrote;
      },
      { timeout: 30_000 },
    );
    await aHolding;
    let bDone = false;
    const b = ctx.prisma
      .$transaction((tx) => consent.setSms(tx, f.orgId, f.customerId, true, "INBOUND_START"), { timeout: 30_000 })
      .finally(() => (bDone = true));
    for (;;) {
      if (bDone) break;
      const [w] = await ctx.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if ((w?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    const results = await Promise.all([a, b]);
    expect(results).toEqual([true, false]);
    expect(await smsRows()).toHaveLength(1);
  });

  it("applyStop turns consent off for that phone in every organization, writes opt-out evidence, and leaves the rest alone", async () => {
    const consent = ctx.app.get(ConsentService);
    const phone = "+13055550100";
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const noRows = await seedFixture(ctx.prisma, { slug: "third-salon" });
    const alreadyOff = await seedFixture(ctx.prisma, { slug: "fourth-salon" });
    const deleted = await seedFixture(ctx.prisma, { slug: "fifth-salon" });
    const otherPhone = await ctx.prisma.customer.create({
      data: { organizationId: f.orgId, phoneE164: "+13055550199", name: "Bea", locale: "en", createdVia: "ONLINE" },
    });
    const before = new Date("2026-12-01T10:00:00.000Z");
    const grant = (orgId: string, customerId: string, granted: boolean) =>
      ctx.prisma.notificationConsent.create({ data: { organizationId: orgId, customerId, channel: "SMS", granted, source: "PROFILE", changedAt: before } });
    await grant(f.orgId, f.customerId, true);
    await grant(other.orgId, other.customerId, true);
    await grant(alreadyOff.orgId, alreadyOff.customerId, false);
    await grant(deleted.orgId, deleted.customerId, true);
    await grant(f.orgId, otherPhone.id, true);
    await ctx.prisma.customer.update({ where: { id: deleted.customerId }, data: { deletedAt: before } });
    const now = new Date("2026-12-01T12:00:00.000Z");

    expect(await consent.applyStop(phone, now)).toBe(3);

    for (const [orgId, customerId] of [
      [f.orgId, f.customerId],
      [other.orgId, other.customerId],
      [noRows.orgId, noRows.customerId],
    ] as const) {
      const rows = await smsRows(customerId);
      expect(rows.at(-1)).toMatchObject({ organizationId: orgId, granted: false, source: "INBOUND_STOP", changedAt: now });
      const audits = await consentAudits(customerId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ organizationId: orgId, actorType: "SYSTEM", actorId: null, ip: null });
      expect(audits[0]!.after).toEqual({ channel: "SMS", granted: false, source: "INBOUND_STOP" });
    }
    expect(await smsRows(alreadyOff.customerId)).toHaveLength(1);
    expect(await smsRows(deleted.customerId)).toHaveLength(1);
    expect(await consent.smsConsent(ctx.prisma, f.orgId, otherPhone.id)).toBe(true);
    // Idempotent: a second STOP writes nothing.
    expect(await consent.applyStop(phone, now)).toBe(0);
    expect(await ctx.prisma.auditLog.count({ where: { action: "customer.consent" } })).toBe(3);
  });

  it("applyStop goes on after one customer fails, then throws an error without the phone", async () => {
    const consent = ctx.app.get(ConsentService);
    const phone = "+13055550100";
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const third = await seedFixture(ctx.prisma, { slug: "third-salon" });
    const ids = [f.customerId, other.customerId, third.customerId];
    const realTx = ctx.prisma.$transaction.bind(ctx.prisma);
    let n = 0;
    // The first customer's transaction fails; the others must still be written.
    vi.spyOn(ctx.prisma, "$transaction").mockImplementation(((...args: Parameters<typeof realTx>) => {
      n += 1;
      if (n === 1) return Promise.reject(new Error("deadlock detected"));
      return realTx(...args);
    }) as typeof realTx);

    const err = await consent.applyStop(phone, new Date("2026-12-01T12:00:00.000Z")).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApplyStopError);
    expect(err).toMatchObject({ changed: 2, total: 3 });
    expect((err as Error).message).toBe("applyStop: 1 of 3 customer(s) failed (2 changed)");
    expect((err as Error).message).not.toContain("3055550100");
    vi.restoreAllMocks();
    const stopped = await ctx.prisma.notificationConsent.findMany({ where: { customerId: { in: ids }, source: "INBOUND_STOP" } });
    expect(stopped).toHaveLength(2);
    expect(await ctx.prisma.auditLog.count({ where: { action: "customer.consent" } })).toBe(2);
  });

  it("staff appointment view has customerSmsConsent", async () => {
    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: true, source: "BOOKING_FORM" },
    });
    const token = await reception();
    const slot = await firstSlot(token, { customerId: f.customerId });
    const created = await auth(request(server()).post("/v1/staff/appointments"), token).send({ customerId: f.customerId, pets: [savedPet()], slot });
    expect(created.status).toBe(201);
    expect(StaffAppointmentViewSchema.strict().parse(created.body)).toEqual(created.body);
    expect(created.body.customerSmsConsent).toBe(true);

    await ctx.prisma.notificationConsent.create({
      data: { organizationId: f.orgId, customerId: f.customerId, channel: "SMS", granted: false, source: "INBOUND_STOP", changedAt: new Date(Date.now() + 1000) },
    });
    const got = await auth(request(server()).get(`/v1/staff/appointments/${created.body.id}`), token);
    expect(got.status).toBe(200);
    expect(got.body.customerSmsConsent).toBe(false);
  });

  it("GET /me/export lists the consent rows in order and customer.smsConsent matches the latest SMS row", async () => {
    const token = await ownerToken();
    expect((await patchMe(token, { smsConsent: true })).status).toBe(200);
    expect((await patchMe(token, { smsConsent: false })).status).toBe(200);
    expect((await patchMe(token, { smsConsent: true })).status).toBe(200);

    const res = await auth(request(server()).get("/v1/me/export"), token);
    expect(res.status).toBe(200);
    expect(res.body.consents.map((c: { channel: string; granted: boolean; source: string }) => [c.channel, c.granted, c.source])).toEqual([
      ["SMS", true, "PROFILE"],
      ["SMS", false, "PROFILE"],
      ["SMS", true, "PROFILE"],
    ]);
    const times = res.body.consents.map((c: { changedAt: string }) => Date.parse(c.changedAt));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(res.body.customer.smsConsent).toBe(true);
  });
});
