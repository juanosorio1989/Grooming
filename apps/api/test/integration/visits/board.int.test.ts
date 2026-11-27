import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoardViewSchema } from "@grooming/contracts";
import { localDayBoundsUtc, todayIn, weekdayOf, type IsoDate } from "@grooming/datetime";
import { boardChannel } from "../../../src/realtime/channels.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt } from "./visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

const t = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00.000Z`);

/** An open SSE response read with raw `http` (supertest buffers the whole body). */
interface OpenStream {
  status: number;
  body(): string;
  close(): void;
}

describe("staff day board and board stream", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  /** Bather Bea = f.staffA, groomer Gus = f.staffB. */
  let A: string;
  let B: string;
  let reception: string;
  let owner: string;
  let today: IsoDate;
  /** 01:00 local today: multi-hour seeds never cross local midnight. */
  let anchor: number;
  const streams: OpenStream[] = [];

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    groomId = await seedGroomService(ctx.prisma, f);
    A = f.staffA;
    B = f.staffB;
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: A, displayName: "Bea", skills: ["BATHER"] } });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: B, displayName: "Gus", skills: ["GROOMER"] } });
    const receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
    const ownerId = (await createStaff(ctx.prisma, f, { email: "own@test.dev", role: "OWNER" })).id;
    owner = await staffToken(ctx.app, { sub: ownerId, org: f.orgId, role: "OWNER" });
    today = todayIn(TZ, Date.now());
    anchor = localDayBoundsUtc(today, TZ).start + HOUR;
  });

  afterEach(async () => {
    for (const s of streams.splice(0)) s.close();
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const board = (query: Record<string, string>, token: string) =>
    request(server()).get("/v1/staff/board").query(query).set("Authorization", `Bearer ${token}`);
  const checkIn = async (appointmentId: string, visitId: string) => {
    const res = await request(server())
      .post(`/v1/staff/appointments/${appointmentId}/check-in`)
      .set("Authorization", `Bearer ${reception}`)
      .send({ pets: [{ visitId }] });
    expect(res.status).toBe(200);
  };
  const startBath = async (visitId: string, token: string) => {
    const res = await request(server())
      .post(`/v1/staff/visits/${visitId}/steps`)
      .set("Authorization", `Bearer ${token}`)
      .send({ action: "START", stage: "BATH", clientRef: randomUUID() });
    expect(res.status).toBe(200);
  };

  /** A staff member with an employee profile; `hours` adds working hours today (weekday) at this location. */
  async function employee(email: string, displayName: string, opts: { hours?: boolean; active?: boolean } = {}): Promise<string> {
    const { id } = await createStaff(ctx.prisma, f, { email, role: "EMPLOYEE", active: opts.active ?? true });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: id, displayName, skills: ["GROOMER"] } });
    if (opts.hours) {
      await ctx.prisma.workingHours.create({
        data: { organizationId: f.orgId, staffUserId: id, locationId: f.locationId, weekday: weekdayOf(today), startTime: t("08:00"), endTime: t("17:00") },
      });
    }
    return id;
  }

  async function openStream(path: string, token: string): Promise<OpenStream> {
    const srv = server();
    if (!srv.listening) await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const { port } = srv.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path, headers: { Authorization: `Bearer ${token}` } }, (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (buf += d));
        res.on("error", () => undefined);
        const s: OpenStream = { status: res.statusCode ?? 0, body: () => buf, close: () => req.destroy() };
        streams.push(s);
        resolve(s);
      });
      req.on("error", reject);
    });
  }

  async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 250; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  const subscribers = async (ch: string) => Number(((await ctx.redis.pubsub("NUMSUB", ch)) as unknown[])[1]);

  /** The `event:`/`data:` pairs of an SSE body (pings included). */
  function sseEvents(body: string): { type: string; data: Record<string, unknown> }[] {
    return body
      .split("\n\n")
      .filter((block) => block.includes("data:"))
      .map((block) => {
        const lines = block.split("\n");
        const type = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "message";
        const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
        return { type, data: JSON.parse(data) as Record<string, unknown> };
      });
  }

  it("shows only live appointments of the day per staff column and kennel; checked-in pets carry currentStep and etaAt; EMPLOYEE sees only their column", async () => {
    await ctx.prisma.pet.update({ where: { id: f.petId }, data: { allergies: ["chicken"] } });
    const rex = await ctx.prisma.pet.create({
      data: { organizationId: f.orgId, customerId: f.customerId, name: "Rex", species: "DOG", breed: "Pug", sizeClass: "L", coatType: "SMOOTH" },
    });
    const Z = await employee("zoe@test.dev", "Zoe");
    const Y = await employee("yan@test.dev", "Yan", { hours: true });
    await employee("old@test.dev", "Old", { hours: true, active: false });

    // Live 1 (wait): BATH Bea 01:00-02:00, GROOM Gus 02:00-03:30.
    const live1 = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, staff: [A, B] });
    // Live 2 (drop-off, Kennel 1): BATH Bea 02:00-03:00, GROOM Zoe 03:00-04:30, KENNEL 02:00-05:30.
    const live2 = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: rex.id, sizeClass: "L", kennel: f.kennel1 }], {
      mode: "DROP_OFF",
      startAt: anchor + HOUR,
      staff: [A, Z],
    });
    // Cancelled and held appointments the same day, and a live one tomorrow: never on today's board.
    await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor + 6 * HOUR, staff: [A, B], status: "CANCELLED" });
    const held = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor + 10 * HOUR, staff: [A, B] });
    await ctx.prisma.appointment.update({ where: { id: held.appointmentId }, data: { status: "HELD", holdExpiresAt: new Date(Date.now() + HOUR) } });
    await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, dayOffset: 1, staff: [A, B] });

    await checkIn(live1.appointmentId, live1.visitIds[0]!);
    const bea = await staffToken(ctx.app, { sub: A, org: f.orgId, role: "EMPLOYEE" });
    await startBath(live1.visitIds[0]!, bea);

    const res = await board({ date: today }, reception);
    expect(res.status).toBe(200);
    expect(BoardViewSchema.strict().parse(res.body)).toEqual(res.body);
    expect(res.body).toMatchObject({ date: today, locationId: f.locationId });
    expect(res.body.columns.map((c: { staffId: string; displayName: string }) => [c.displayName, c.staffId])).toEqual([
      ["Bea", A],
      ["Gus", B],
      ["Yan", Y],
      ["Zoe", Z],
    ]);
    const col = (name: string) => res.body.columns.find((c: { displayName: string }) => c.displayName === name);
    expect(col("Bea").segments.map((s: { appointmentId: string; stage: string }) => [s.appointmentId, s.stage])).toEqual([
      [live1.appointmentId, "BATH"],
      [live2.appointmentId, "BATH"],
    ]);
    expect(col("Yan").segments).toEqual([]);
    expect(col("Zoe").segments).toHaveLength(1);

    const groom1 = col("Gus").segments;
    expect(groom1).toHaveLength(1);
    expect(groom1[0]).toMatchObject({
      appointmentId: live1.appointmentId,
      visitId: live1.visitIds[0],
      petId: f.petId,
      petName: "Max",
      species: "DOG",
      sizeClass: "M",
      stage: "GROOM",
      startsAt: new Date(anchor + HOUR).toISOString(),
      endsAt: new Date(anchor + 150 * MIN).toISOString(),
      appointmentStatus: "IN_SHOP",
      visitStatus: "IN_PROGRESS",
      currentStep: "BATH",
      kennelConflict: false,
      allergies: ["chicken"],
    });
    expect(groom1[0].etaAt).not.toBeNull();

    const zoe = col("Zoe").segments[0];
    expect(zoe).toMatchObject({ petName: "Rex", sizeClass: "L", appointmentStatus: "BOOKED", visitStatus: "BOOKED", currentStep: null, etaAt: null, allergies: [] });

    expect(res.body.kennels.map((k: { name: string; resourceId: string }) => [k.name, k.resourceId])).toEqual([
      ["Kennel 1", f.kennel1],
      ["Kennel 2", f.kennel2],
    ]);
    expect(res.body.kennels[0].segments).toHaveLength(1);
    expect(res.body.kennels[0].segments[0]).toMatchObject({ stage: "KENNEL", visitId: live2.visitIds[0], startsAt: new Date(anchor + HOUR).toISOString() });
    expect(res.body.kennels[1].segments).toEqual([]);

    // A kennel conflict flag shows on every segment of that visit.
    await ctx.prisma.petVisit.update({ where: { id: live2.visitIds[0]! }, data: { kennelConflictAt: new Date() } });
    const flagged = await board({ date: today }, reception);
    expect(flagged.body.kennels[0].segments[0].kennelConflict).toBe(true);

    // EMPLOYEE Gus: only his own column, no kennels.
    const gus = await staffToken(ctx.app, { sub: B, org: f.orgId, role: "EMPLOYEE" });
    const mine = await board({ date: today }, gus);
    expect(mine.status).toBe(200);
    expect(mine.body.columns).toHaveLength(1);
    expect(mine.body.columns[0]).toMatchObject({ staffId: B, displayName: "Gus" });
    expect(mine.body.columns[0].segments).toHaveLength(1);
    expect(mine.body.kennels).toEqual([]);
  });

  it("locationId: the default location → 200; another organization's or an unknown id → 404; a bad date or an unknown key → 400", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    expect((await board({ date: today, locationId: f.locationId }, owner)).status).toBe(200);
    for (const locationId of [other.locationId, randomUUID()]) {
      const res = await board({ date: today, locationId }, owner);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    }
    expect((await board({ date: "2026-13-01" }, owner)).status).toBe(400);
    expect((await board({}, owner)).status).toBe(400);
    expect((await board({ date: today, extra: "1" }, owner)).status).toBe(400);
  });

  it("stream: EMPLOYEE Gus gets no event for a visit where only Bea works, and gets his visit's event without routing fields; OWNER gets both", async () => {
    // Visit X: BATH and GROOM by Bea (01:00-03:30). Visit G: BATH Bea, GROOM Gus (04:00-06:30).
    const x = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, staff: [A, A] });
    const g = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor + 3 * HOUR, staff: [A, B] });
    await checkIn(x.appointmentId, x.visitIds[0]!);
    await checkIn(g.appointmentId, g.visitIds[0]!);

    const gus = await staffToken(ctx.app, { sub: B, org: f.orgId, role: "EMPLOYEE" });
    const path = `/v1/staff/board/stream?date=${today}`;
    const gusStream = await openStream(path, gus);
    const ownerStream = await openStream(path, owner);
    expect(gusStream.status).toBe(200);
    expect(ownerStream.status).toBe(200);
    const ch = boardChannel(f.orgId, f.locationId, today);
    await until(async () => (await subscribers(ch)) === 1, "SUBSCRIBE");

    const bea = await staffToken(ctx.app, { sub: A, org: f.orgId, role: "EMPLOYEE" });
    await startBath(x.visitIds[0]!, bea);
    await startBath(g.visitIds[0]!, bea);
    await until(() => gusStream.body().includes(g.visitIds[0]!), "Gus's event");
    await until(() => ownerStream.body().includes(g.visitIds[0]!), "the owner's second event");

    const gusEvents = sseEvents(gusStream.body()).filter((e) => e.type !== "ping");
    expect(gusEvents).toHaveLength(1);
    expect(gusEvents[0]).toMatchObject({
      type: "visit",
      data: { type: "visit", appointmentId: g.appointmentId, visitId: g.visitIds[0], step: "BATH", stepStatus: "IN_PROGRESS" },
    });
    for (const key of ["orgId", "staffIds", "locationId", "date", "event"]) expect(gusEvents[0]!.data).not.toHaveProperty(key);
    expect(gusStream.body()).not.toContain(x.visitIds[0]!);
    expect(gusStream.body()).not.toContain(f.orgId);

    const ownerEvents = sseEvents(ownerStream.body()).filter((e) => e.type !== "ping");
    expect(ownerEvents.map((e) => e.data.visitId)).toEqual([x.visitIds[0], g.visitIds[0]]);
  });

  it("stream: no token → 401; a bad date → 400", async () => {
    const srv = server();
    const unauth = await request(srv).get(`/v1/staff/board/stream?date=${today}`);
    expect(unauth.status).toBe(401);
    const bad = await request(srv).get("/v1/staff/board/stream?date=nope").set("Authorization", `Bearer ${owner}`);
    expect(bad.status).toBe(400);
  });
});
