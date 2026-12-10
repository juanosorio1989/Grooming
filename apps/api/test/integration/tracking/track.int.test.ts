import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrackViewSchema, type TrackView } from "@grooming/contracts";
import { localDayBoundsUtc, todayIn } from "@grooming/datetime";
import { apptChannel } from "../../../src/realtime/channels.js";
import { TrackingLinkService } from "../../../src/tracking/tracking-link.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createStaff, seedFixture, type Fixture } from "../helpers.js";
import { customerToken, staffToken } from "../tokens.js";
import { seedGroomService, seedTodayAppt } from "../visits/visit-fixture.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = "America/New_York";

type Body = Record<string, unknown>;

/** An open SSE response read with raw `http` (supertest buffers the whole body). */
interface OpenStream {
  status: number;
  /** True once the server ended the response. */
  ended(): boolean;
  body(): string;
  close(): void;
}

/** Every key of a JSON value, at any depth. */
function allKeys(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(v)) for (const x of v) allKeys(x, out);
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      allKeys(x, out);
    }
  }
  return out;
}

describe("tracking links, /track and owner tracking", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let groomId: string;
  let links: TrackingLinkService;
  let bather: string;
  let groomer: string;
  let reception: string;
  let customer: string;
  /** A second customer of the same organization, with pet Rex. */
  let otherCustomerId: string;
  let rex: string;
  /** 01:00 local today: multi-hour seeds never cross local midnight. */
  let anchor: number;
  const streams: OpenStream[] = [];

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    groomId = await seedGroomService(ctx.prisma, f);
    links = ctx.app.get(TrackingLinkService);
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: f.staffA, displayName: "Bea", skills: ["BATHER"] } });
    await ctx.prisma.employeeProfile.create({ data: { staffUserId: f.staffB, displayName: "Gus", skills: ["GROOMER"] } });
    bather = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
    groomer = await staffToken(ctx.app, { sub: f.staffB, org: f.orgId, role: "EMPLOYEE" });
    const receptionId = (await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" })).id;
    reception = await staffToken(ctx.app, { sub: receptionId, org: f.orgId, role: "RECEPTION" });
    customer = await customerToken(ctx.app, { sub: f.customerId, org: f.orgId });
    const other = await ctx.prisma.customer.create({
      data: { organizationId: f.orgId, phoneE164: "+13055550111", name: "Bob", email: "bob@test.dev", locale: "en", createdVia: "ONLINE" },
    });
    otherCustomerId = other.id;
    rex = (
      await ctx.prisma.pet.create({
        data: { organizationId: f.orgId, customerId: other.id, name: "Rex", species: "DOG", breed: "Pug", sizeClass: "M", coatType: "SMOOTH" },
      })
    ).id;
    anchor = localDayBoundsUtc(todayIn(TZ, Date.now()), TZ).start + HOUR;
  });

  afterEach(async () => {
    for (const s of streams.splice(0)) s.close();
    await ctx?.close();
  });

  const server = () => ctx.app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const step = (visitId: string, body: Body, token: string) =>
    request(server()).post(`/v1/staff/visits/${visitId}/steps`).set(auth(token)).send(body);
  const track = (token: string) => request(server()).get(`/v1/track/${token}`);
  const trackMedia = (token: string, mediaId: string) => request(server()).get(`/v1/track/${token}/media/${mediaId}`);

  /** Today's appointment for `petId` (01:00 local; another customer's at 04:00, so staff never overlap), checked in by reception. */
  async function checkedIn(petId: string, customerId: string = f.customerId): Promise<{ appointmentId: string; visitId: string }> {
    const startAt = customerId === f.customerId ? anchor : anchor + 3 * HOUR;
    const s = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId }], { startAt });
    if (customerId !== f.customerId) await ctx.prisma.appointment.update({ where: { id: s.appointmentId }, data: { customerId } });
    const res = await request(server())
      .post(`/v1/staff/appointments/${s.appointmentId}/check-in`)
      .set(auth(reception))
      .send({ pets: [{ visitId: s.visitIds[0] }] });
    expect(res.status).toBe(200);
    return { appointmentId: s.appointmentId, visitId: s.visitIds[0]! };
  }

  async function photo(visitId: string | null, petId: string, opts: { kind?: "AFTER" | "BEFORE" | "STEP" | "PET_PHOTO"; status?: "READY" | "PENDING" } = {}): Promise<string> {
    const id = randomUUID();
    await ctx.prisma.media.create({
      data: {
        id,
        organizationId: f.orgId,
        kind: opts.kind ?? "STEP",
        objectKey: `org/${f.orgId}/pets/${petId}/${id}`,
        contentType: "image/jpeg",
        bytes: 1000,
        petId,
        visitId,
        uploadedByType: "STAFF",
        uploadedById: f.staffB,
        status: opts.status ?? "READY",
      },
    });
    return id;
  }

  /** AFTER photo, START BATH (Bea), START GROOM (Gus), READY (Gus): publishes the report. */
  async function toReady(visitId: string, petId: string): Promise<string> {
    const after = await photo(visitId, petId, { kind: "AFTER" });
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect((await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer)).status).toBe(200);
    return after;
  }

  async function openStream(path: string, token?: string): Promise<OpenStream> {
    const srv = server();
    if (!srv.listening) await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const { port } = srv.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path, headers: token ? auth(token) : {} }, (res) => {
        let buf = "";
        let ended = false;
        res.setEncoding("utf8");
        res.on("data", (d: string) => (buf += d));
        res.on("end", () => (ended = true));
        res.on("error", () => undefined);
        const s: OpenStream = { status: res.statusCode ?? 0, ended: () => ended, body: () => buf, close: () => req.destroy() };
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

  const expectLinkInvalid = (res: request.Response) => {
    expect(res.status).toBe(401);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body.code).toBe("LINK_INVALID");
  };

  it("lists steps with display names and no owner or staff contact fields; the report appears only once published, with its media", async () => {
    const { appointmentId, visitId } = await checkedIn(f.petId);
    const before = await photo(visitId, f.petId, { kind: "BEFORE" });
    expect((await step(visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    const token = await links.linkFor(appointmentId);

    const res = await track(token);
    expect(res.status).toBe(200);
    const view: TrackView = TrackViewSchema.parse(res.body);
    expect(view).toMatchObject({ appointmentId, status: "IN_SHOP", bookingMode: "WAIT", pollAfterSec: 30 });
    expect(view.startsAt).toBe(new Date(anchor).toISOString());
    const pet = view.pets[0]!;
    expect(pet).toMatchObject({ visitId, petName: "Max", species: "DOG", status: "IN_PROGRESS", report: null });
    expect(pet.services).toEqual([
      { en: "Bath", es: "Baño" },
      { en: "Groom", es: "Corte" },
    ]);
    expect(pet.steps.map((s) => [s.stage, s.status, s.by])).toEqual([
      ["RECEIVED", "DONE", "Staff"],
      ["BATH", "IN_PROGRESS", "Bea"],
      ["GROOM", "PENDING", null],
      ["READY", "PENDING", null],
    ]);
    expect(pet.steps[1]!.at).not.toBeNull();
    expect(pet.steps[2]!.at).toBeNull();
    const keys = allKeys(res.body);
    for (const k of ["name", "phone", "phoneE164", "email", "customer", "customerId", "petId", "notes"]) expect(keys.has(k)).toBe(false);
    const raw = JSON.stringify(res.body);
    for (const s of ["Ana", "+13055550100", "a@test.dev", "b@test.dev", "rec@test.dev", f.customerId, f.orgId]) expect(raw).not.toContain(s);

    // Unpublished report: the BEFORE photo is not readable through the link yet.
    expect((await trackMedia(token, before)).status).toBe(404);

    const obsPhoto = await photo(visitId, f.petId, { kind: "STEP" });
    const obs = await request(server())
      .post(`/v1/staff/visits/${visitId}/observations`)
      .set(auth(bather))
      .send({ kind: "MATTING", severity: "LOW", note: "Light matting behind the ears", mediaId: obsPhoto, clientRef: randomUUID() });
    expect(obs.status).toBe(201);
    await photo(visitId, f.petId, { kind: "AFTER", status: "PENDING" });
    const after = await toReadyFromBath(visitId);

    const ready = TrackViewSchema.parse((await track(token)).body);
    const report = ready.pets[0]!.report;
    expect(ready.pets[0]!.status).toBe("READY");
    expect(ready.pets[0]!.readyAt).not.toBeNull();
    expect(report).not.toBeNull();
    expect(report!.publishedAt).toEqual(expect.any(String));
    expect(report!.observations).toEqual([{ kind: "MATTING", severity: "LOW", note: "Light matting behind the ears", mediaId: obsPhoto }]);
    expect(report!.media.map((m) => m.id).sort()).toEqual([before, obsPhoto, after].sort());
    expect(ready.pets[0]!.steps.find((s) => s.stage === "GROOM")!.by).toBe("Gus");

    const url = await trackMedia(token, after);
    expect(url.status).toBe(200);
    expect(url.body).toEqual({ url: expect.stringContaining(after), expiresAt: expect.any(String) });
    expect((await trackMedia(token, before)).status).toBe(200);
  });

  it("a soft-deleted pet is left out of the tracking view and its photos are 404 through the link", async () => {
    const { appointmentId, visitId } = await checkedIn(f.petId);
    const after = await toReady(visitId, f.petId);
    const token = await links.linkFor(appointmentId);
    expect(TrackViewSchema.parse((await track(token)).body).pets).toHaveLength(1);
    expect((await trackMedia(token, after)).status).toBe(200);

    await ctx.prisma.pet.update({ where: { id: f.petId }, data: { deletedAt: new Date() } });
    const view = await track(token);
    expect(view.status).toBe(200);
    expect(TrackViewSchema.parse(view.body).pets).toEqual([]);
    expect(JSON.stringify(view.body)).not.toContain(visitId);
    expect((await trackMedia(token, after)).status).toBe(404);
  });

  /** From BATH IN_PROGRESS: AFTER photo, START GROOM (Gus), READY (Gus). */
  async function toReadyFromBath(visitId: string): Promise<string> {
    const after = await photo(visitId, f.petId, { kind: "AFTER" });
    expect((await step(visitId, { action: "START", stage: "GROOM", clientRef: randomUUID() }, groomer)).status).toBe(200);
    expect((await step(visitId, { action: "READY", clientRef: randomUUID() }, groomer)).status).toBe(200);
    return after;
  }

  it("Review Focus 5: a link for A never reads B; forged, changed and expired links are 401 LINK_INVALID", async () => {
    const a = await checkedIn(f.petId);
    const b = await checkedIn(rex, otherCustomerId);
    await toReady(a.visitId, f.petId);
    const afterB = await toReady(b.visitId, rex);
    const petPhotoA = await photo(null, f.petId, { kind: "PET_PHOTO" });
    const pendingA = await photo(a.visitId, f.petId, { kind: "STEP", status: "PENDING" });
    const tokenA = await links.linkFor(a.appointmentId);
    const tokenB = await links.linkFor(b.appointmentId);

    // Media of B through A's link: 404, though B's own link reads it.
    expect((await trackMedia(tokenA, afterB)).status).toBe(404);
    expect((await trackMedia(tokenB, afterB)).status).toBe(200);
    // Not a visit photo, or not READY: 404.
    expect((await trackMedia(tokenA, petPhotoA)).status).toBe(404);
    expect((await trackMedia(tokenA, pendingA)).status).toBe(404);
    expect((await trackMedia(tokenA, randomUUID())).status).toBe(404);
    expect((await request(server()).get(`/v1/track/${tokenA}/media/not-a-uuid`)).status).toBe(400);

    // A's signature on B's id cannot verify.
    const [v, , exp, sig] = tokenA.split(".");
    const forged = `${v}.${b.appointmentId}.${exp}.${sig}`;
    expectLinkInvalid(await track(forged));
    expectLinkInvalid(await trackMedia(forged, afterB));
    // A later expiry with the old signature, and a garbage token.
    expectLinkInvalid(await track(`${v}.${a.appointmentId}.${Number(exp) + 86_400}.${sig}`));
    expectLinkInvalid(await track("nope"));

    // Expired link of A: view, media and stream.
    const expired = links.sign(a.appointmentId, new Date(Date.now() - 1000));
    expectLinkInvalid(await track(expired));
    expectLinkInvalid(await trackMedia(expired, afterB));
    expectLinkInvalid(await request(server()).get(`/v1/track/${expired}/stream`));

    // The owner's own link of B shows only B.
    const viewB = TrackViewSchema.parse((await track(tokenB)).body);
    expect(viewB.pets.map((p) => p.visitId)).toEqual([b.visitId]);
    expect(JSON.stringify(viewB)).not.toContain(a.visitId);
  });

  it("an appointment of another organization, HELD, or CANCELLED before check-in is 404 with a valid signature", async () => {
    const other = await seedFixture(ctx.prisma, { slug: "other-salon" });
    const foreign = await ctx.prisma.appointment.create({
      data: { organizationId: other.orgId, locationId: other.locationId, customerId: other.customerId, status: "BOOKED", source: "RECEPTION", bookingMode: "DROP_OFF", dropOffAt: new Date(anchor) },
    });
    const exp = new Date(Date.now() + 86_400_000);
    const tokenForeign = links.sign(foreign.id, exp);
    expect((await track(tokenForeign)).status).toBe(404);
    expect((await request(server()).get(`/v1/track/${tokenForeign}/stream`)).status).toBe(404);
    await expect(links.linkFor(foreign.id)).rejects.toMatchObject({ status: 404 });
    // linkForOrg: the explicit organization decides; another organization's appointment is null, not 404.
    expect(await links.linkForOrg(f.orgId, foreign.id)).toBeNull();
    const foreignToken = await links.linkForOrg(other.orgId, foreign.id);
    expect(foreignToken).not.toBeNull();
    expect(links.verify(foreignToken!)?.appointmentId).toBe(foreign.id);
    expect(await links.linkForOrg(f.orgId, randomUUID())).toBeNull();

    const cancelled = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor, status: "CANCELLED" });
    expect((await track(links.sign(cancelled.appointmentId, exp))).status).toBe(404);

    const held = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: rex }], { startAt: anchor + 6 * HOUR });
    await ctx.prisma.appointment.update({ where: { id: held.appointmentId }, data: { status: "HELD", holdExpiresAt: new Date(Date.now() + 600_000) } });
    expect((await track(links.sign(held.appointmentId, exp))).status).toBe(404);

    // A booked (not yet checked-in) appointment is trackable; a deleted customer's is not.
    const booked = await seedTodayAppt(ctx.prisma, f, groomId, [{ petId: f.petId }], { startAt: anchor + 3 * HOUR });
    const bookedView = await track(links.sign(booked.appointmentId, exp));
    expect(bookedView.status).toBe(200);
    expect(bookedView.body.pets[0].steps).toEqual([]);
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: new Date() } });
    expect((await track(links.sign(booked.appointmentId, exp))).status).toBe(404);
  });

  it("linkFor: expiry is the end of the appointment's local day + 7 days", async () => {
    const { appointmentId } = await checkedIn(f.petId);
    const token = await links.linkFor(appointmentId);
    const expected = links.expiryFor(new Date(anchor), TZ);
    expect(token.split(".")[2]).toBe(String(Math.floor(expected.getTime() / 1000)));
    expect(links.verify(token)).toEqual({ appointmentId, exp: new Date(Math.floor(expected.getTime() / 1000) * 1000) });
  });

  it("stream: A's link receives A's step event (no routing fields) and never B's", async () => {
    const a = await checkedIn(f.petId);
    const b = await checkedIn(rex, otherCustomerId);
    const tokenA = await links.linkFor(a.appointmentId);
    const s = await openStream(`/v1/track/${tokenA}/stream`);
    expect(s.status).toBe(200);
    await until(async () => (await subscribers(apptChannel(f.orgId, a.appointmentId))) === 1, "the A channel subscription");

    expect((await step(b.visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    expect((await step(a.visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    await until(() => sseEvents(s.body()).some((e) => e.data.visitId === a.visitId), "A's event");

    const events = sseEvents(s.body()).filter((e) => e.type !== "ping");
    expect(events.every((e) => e.data.appointmentId === a.appointmentId)).toBe(true);
    expect(s.body()).not.toContain(b.visitId);
    expect(s.body()).not.toContain(f.orgId);
    for (const key of ["orgId", "staffIds", "locationId", "date", "event"]) expect(events[0]!.data).not.toHaveProperty(key);
    expect(events[0]).toMatchObject({ type: "visit", data: { visitId: a.visitId, step: "BATH", stepStatus: "IN_PROGRESS" } });
  });

  it("stream: a link that expires in about a second ends the stream at its expiry (the client must reconnect with a valid link)", async () => {
    const a = await checkedIn(f.petId);
    // Two seconds from now, rounded down to the second by the token format: 1-2 s left.
    const token = links.sign(a.appointmentId, new Date(Date.now() + 2_000));
    const s = await openStream(`/v1/track/${token}/stream`);
    expect(s.status).toBe(200);
    expect(s.ended()).toBe(false);
    await until(() => s.ended(), "the stream to end at the link expiry");
    // Reconnecting with the now expired link is refused.
    expect((await request(server()).get(`/v1/track/${token}/stream`)).status).toBe(401);
  });

  it("owner tracking: own appointment view and stream; another customer's appointment is 404", async () => {
    const a = await checkedIn(f.petId);
    const b = await checkedIn(rex, otherCustomerId);

    const mine = await request(server()).get(`/v1/me/appointments/${a.appointmentId}/tracking`).set(auth(customer));
    expect(mine.status).toBe(200);
    const byLink = await track(await links.linkFor(a.appointmentId));
    expect(TrackViewSchema.parse(mine.body)).toEqual(TrackViewSchema.parse(byLink.body));

    expect((await request(server()).get(`/v1/me/appointments/${b.appointmentId}/tracking`).set(auth(customer))).status).toBe(404);
    expect((await request(server()).get(`/v1/me/appointments/${b.appointmentId}/tracking/stream`).set(auth(customer))).status).toBe(404);
    expect((await request(server()).get(`/v1/me/appointments/${a.appointmentId}/tracking`)).status).toBe(401);
    expect((await request(server()).get(`/v1/me/appointments/${a.appointmentId}/tracking`).set(auth(reception))).status).toBe(403);

    const s = await openStream(`/v1/me/appointments/${a.appointmentId}/tracking/stream`, customer);
    expect(s.status).toBe(200);
    await until(async () => (await subscribers(apptChannel(f.orgId, a.appointmentId))) === 1, "the A channel subscription");
    expect((await step(a.visitId, { action: "START", stage: "BATH", clientRef: randomUUID() }, bather)).status).toBe(200);
    await until(() => sseEvents(s.body()).some((e) => e.data.visitId === a.visitId), "A's event");
    const event = sseEvents(s.body()).find((e) => e.type === "visit")!;
    for (const key of ["orgId", "staffIds", "locationId", "date"]) expect(event.data).not.toHaveProperty(key);

    // A deleted customer's token is 401.
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: new Date() } });
    expect((await request(server()).get(`/v1/me/appointments/${a.appointmentId}/tracking`).set(auth(customer))).status).toBe(401);
  });

  it("rate limits the public routes to 120 requests per IP per minute", async () => {
    for (let i = 0; i < 120; i++) expect((await track("nope")).status).toBe(401);
    const res = await track("nope");
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("RATE_LIMITED");
  });
});
