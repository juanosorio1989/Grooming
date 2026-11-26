import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaService } from "../../../src/media/media.service.js";
import { StorageService, mediaObjectKey } from "../../../src/media/storage.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createPetVisit, createStaff, seedFixture, type Fixture } from "../helpers.js";
import { customerToken, staffToken } from "../tokens.js";

const fixture = (name: string) => readFileSync(join(__dirname, "../../fixtures/media", name));
const JPG = fixture("photo.jpg");
const GPS_JPG = fixture("gps.jpg");
const PNG = fixture("photo.png");
const TXT = fixture("not-image.txt");

type Body = Record<string, unknown>;

describe("media uploads (real S3)", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let storage: StorageService;
  let customer: string;
  let owner: string;
  let ownerId: string;
  let reception: string;
  let otherPetId: string;

  const call = (method: "get" | "post", path: string, t: string | null) => {
    const req = request(ctx.app.getHttpServer())[method](path);
    return t ? req.set("Authorization", `Bearer ${t}`) : req;
  };
  const create = (t: string | null, body: Body) => call("post", "/v1/media/uploads", t).send(body);
  const complete = (t: string | null, id: string) => call("post", `/v1/media/${id}/complete`, t).send();
  const urlOf = (t: string | null, id: string) => call("get", `/v1/media/${id}/url`, t);
  const put = (res: { body: { uploadUrl: string; uploadHeaders: Record<string, string> } }, data: Buffer) =>
    fetch(res.body.uploadUrl, { method: "PUT", headers: res.body.uploadHeaders, body: new Uint8Array(data) });
  const petPhoto = (data: Buffer, over: Body = {}): Body => ({ kind: "PET_PHOTO", petId: f.petId, contentType: "image/jpeg", bytes: data.length, ...over });
  const visitStatus = (id: string, status: "BOOKED" | "RECEIVED" | "IN_PROGRESS" | "READY" | "PICKED_UP") =>
    ctx.prisma.petVisit.update({ where: { id }, data: { status } });

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    storage = ctx.app.get(StorageService);
    customer = await customerToken(ctx.app, { sub: f.customerId, org: f.orgId });
    ownerId = (await createStaff(ctx.prisma, f, { email: "owner@test.dev", role: "OWNER" })).id;
    owner = await staffToken(ctx.app, { sub: ownerId, org: f.orgId, role: "OWNER" });
    const rec = await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" });
    reception = await staffToken(ctx.app, { sub: rec.id, org: f.orgId, role: "RECEPTION" });
    const c2 = await ctx.prisma.customer.create({ data: { organizationId: f.orgId, phoneE164: "+13055550200", name: "Bea", locale: "en", createdVia: "ONLINE" } });
    otherPetId = (await ctx.prisma.pet.create({ data: { organizationId: f.orgId, customerId: c2.id, name: "Zed", species: "CAT", breed: "Siamese" } })).id;
  });
  afterEach(async () => {
    await ctx?.close();
  });

  it("customer uploads a pet photo: 201 → PUT → complete READY → GET url serves the same bytes", async () => {
    const res = await create(customer, petPhoto(JPG));
    expect(res.status).toBe(201);
    expect(res.body.media).toMatchObject({ kind: "PET_PHOTO", status: "PENDING", petId: f.petId, visitId: null, contentType: "image/jpeg", bytes: null });
    expect(res.body.uploadHeaders).toEqual({ "Content-Type": "image/jpeg" });
    const expires = Date.parse(res.body.expiresAt) - Date.now();
    expect(expires).toBeGreaterThan(290_000);
    expect(expires).toBeLessThanOrEqual(300_000);
    const signed = new URL(res.body.uploadUrl).searchParams.get("X-Amz-SignedHeaders") ?? "";
    expect(signed.split(";")).toEqual(expect.arrayContaining(["content-length", "content-type", "host"]));
    const row = await ctx.prisma.media.findUniqueOrThrow({ where: { id: res.body.media.id } });
    expect(row.objectKey).toBe(`org/${f.orgId}/pets/${f.petId}/${row.id}`);
    expect(row).toMatchObject({ uploadedByType: "CUSTOMER", uploadedById: f.customerId, status: "PENDING" });

    expect((await urlOf(customer, row.id)).status).toBe(404); // PENDING is not readable
    expect((await put(res, JPG)).status).toBe(200);
    const done = await complete(customer, row.id);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ id: row.id, status: "READY", bytes: JPG.length });
    expect((await complete(customer, row.id)).body).toEqual(done.body); // already READY → unchanged

    const u = await urlOf(customer, row.id);
    expect(u.status).toBe(200);
    const getExpires = Date.parse(u.body.expiresAt) - Date.now();
    expect(getExpires).toBeGreaterThan(590_000);
    expect(getExpires).toBeLessThanOrEqual(600_000);
    const got = await fetch(u.body.url);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(JPG)).toBe(true);
    // staff of the org can read it too; the object itself is private
    expect((await urlOf(reception, row.id)).status).toBe(200);
    const anon = await fetch(u.body.url.split("?")[0]!);
    expect(anon.status).toBeGreaterThanOrEqual(400);
    await storage.deleteMany([row.objectKey]);
  });

  it("a PUT with a different size or content type than declared is refused by the signature", async () => {
    const res = await create(customer, petPhoto(JPG));
    const bigger = Buffer.concat([JPG, Buffer.from([0])]);
    expect((await fetch(res.body.uploadUrl, { method: "PUT", headers: res.body.uploadHeaders, body: new Uint8Array(bigger) })).ok).toBe(false);
    expect((await fetch(res.body.uploadUrl, { method: "PUT", headers: { "Content-Type": "image/png" }, body: new Uint8Array(JPG) })).ok).toBe(false);
    expect(await storage.head(mediaObjectKey(f.orgId, f.petId, res.body.media.id))).toBeNull();
  });

  it("anonymous → 401 on every route; customer BEFORE → 403; another customer's pet → 404", async () => {
    expect((await create(null, petPhoto(JPG))).status).toBe(401);
    expect((await complete(null, randomUUID())).status).toBe(401);
    expect((await urlOf(null, randomUUID())).status).toBe(401);
    const visit = await createPetVisit(ctx.prisma, f);
    const before = await create(customer, petPhoto(JPG, { kind: "BEFORE", visitId: visit.id }));
    expect(before.status).toBe(403);
    expect((await create(customer, petPhoto(JPG, { petId: otherPetId }))).status).toBe(404);
    expect((await create(customer, petPhoto(JPG, { petId: randomUUID() }))).status).toBe(404);
    expect((await create(customer, petPhoto(JPG, { contentType: "image/gif" }))).status).toBe(400);
    expect(await ctx.prisma.media.count()).toBe(0);
  });

  it("a deleted customer's token is 401", async () => {
    await ctx.prisma.customer.update({ where: { id: f.customerId }, data: { deletedAt: new Date() } });
    expect((await create(customer, petPhoto(JPG))).status).toBe(401);
  });

  it("complete on a PNG declared as image/jpeg → 400 MEDIA_INVALID type, row and object gone", async () => {
    const res = await create(customer, petPhoto(PNG));
    expect((await put(res, PNG)).status).toBe(200);
    const key = mediaObjectKey(f.orgId, f.petId, res.body.media.id);
    expect(await storage.head(key)).not.toBeNull();
    const done = await complete(customer, res.body.media.id);
    expect(done.status).toBe(400);
    expect(done.body).toMatchObject({ code: "MEDIA_INVALID", detail: "type" });
    expect(await ctx.prisma.media.findUnique({ where: { id: res.body.media.id } })).toBeNull();
    expect(await storage.head(key)).toBeNull();
  });

  it("complete on a text file declared as image/png → 400 type", async () => {
    const res = await create(customer, petPhoto(TXT, { contentType: "image/png" }));
    expect((await put(res, TXT)).status).toBe(200);
    const done = await complete(customer, res.body.media.id);
    expect(done.body).toMatchObject({ status: 400, code: "MEDIA_INVALID", detail: "type" });
    expect(await ctx.prisma.media.count()).toBe(0);
  });

  it("complete on gps.jpg → 400 MEDIA_INVALID gps, row and object gone", async () => {
    const res = await create(customer, petPhoto(GPS_JPG));
    expect((await put(res, GPS_JPG)).status).toBe(200);
    const done = await complete(customer, res.body.media.id);
    expect(done.status).toBe(400);
    expect(done.body).toMatchObject({ code: "MEDIA_INVALID", detail: "gps" });
    expect(await ctx.prisma.media.count()).toBe(0);
    expect(await storage.head(mediaObjectKey(f.orgId, f.petId, res.body.media.id))).toBeNull();
  });

  it("an object whose size differs from the declared bytes → 400 size, row and object gone", async () => {
    const res = await create(customer, petPhoto(JPG));
    const id = res.body.media.id as string;
    const key = mediaObjectKey(f.orgId, f.petId, id);
    // Simulates a store that does not enforce the signed Content-Length: the server writes a bigger object.
    const other = await storage.presignPut(key, "image/jpeg", JPG.length + 10);
    expect((await fetch(other.url, { method: "PUT", headers: other.headers, body: new Uint8Array(Buffer.concat([JPG, Buffer.alloc(10)])) })).status).toBe(200);
    const done = await complete(customer, id);
    expect(done.body).toMatchObject({ status: 400, code: "MEDIA_INVALID", detail: "size" });
    expect(await ctx.prisma.media.count()).toBe(0);
    expect(await storage.head(key)).toBeNull();
  });

  it("complete before the PUT → 400 upload not found, row still PENDING", async () => {
    const res = await create(customer, petPhoto(JPG));
    const done = await complete(customer, res.body.media.id);
    expect(done.status).toBe(400);
    expect(done.body).toMatchObject({ code: "MEDIA_INVALID", detail: "upload not found" });
    expect((await ctx.prisma.media.findUniqueOrThrow({ where: { id: res.body.media.id } })).status).toBe("PENDING");
  });

  it("complete or url by someone else → 404 (another staff user, another customer, unknown id)", async () => {
    const res = await create(owner, petPhoto(JPG));
    expect(res.status).toBe(201);
    expect((await complete(reception, res.body.media.id)).status).toBe(404);
    expect((await complete(customer, res.body.media.id)).status).toBe(404);
    expect((await complete(owner, randomUUID())).status).toBe(404);
    await put(res, JPG);
    expect((await complete(owner, res.body.media.id)).status).toBe(200);
    const c2Token = await customerToken(ctx.app, { sub: (await ctx.prisma.pet.findUniqueOrThrow({ where: { id: otherPetId } })).customerId, org: f.orgId });
    expect((await urlOf(c2Token, res.body.media.id)).status).toBe(404);
    expect((await urlOf(customer, res.body.media.id)).status).toBe(200); // the pet's owner
  });

  it("visit kinds: AFTER for a different pet's visit → 400; AFTER on BOOKED → 400; BEFORE on BOOKED → 201; unknown visit → 404", async () => {
    const visit = await createPetVisit(ctx.prisma, f);
    const wrongPet = await create(reception, petPhoto(JPG, { kind: "AFTER", petId: otherPetId, visitId: visit.id }));
    expect(wrongPet.status).toBe(400);
    expect(wrongPet.body.code).toBe("MEDIA_INVALID");
    const after = await create(reception, petPhoto(JPG, { kind: "AFTER", visitId: visit.id }));
    expect(after.status).toBe(400);
    expect(after.body.code).toBe("MEDIA_INVALID");
    const before = await create(reception, petPhoto(JPG, { kind: "BEFORE", visitId: visit.id }));
    expect(before.status).toBe(201);
    expect(before.body.media).toMatchObject({ kind: "BEFORE", visitId: visit.id });
    expect((await create(reception, petPhoto(JPG, { kind: "STEP", visitId: randomUUID() }))).status).toBe(404);

    await visitStatus(visit.id, "IN_PROGRESS");
    expect((await create(reception, petPhoto(JPG, { kind: "STEP", visitId: visit.id }))).status).toBe(201);
    await visitStatus(visit.id, "READY");
    expect((await create(reception, petPhoto(JPG, { kind: "AFTER", visitId: visit.id }))).status).toBe(201);
    expect((await create(reception, petPhoto(JPG, { kind: "BEFORE", visitId: visit.id }))).status).toBe(400);
    await visitStatus(visit.id, "PICKED_UP");
    expect((await create(reception, petPhoto(JPG, { kind: "AFTER", visitId: visit.id }))).status).toBe(400);
  });

  it("EMPLOYEE: needs today's segment on the pet and a segment on the visit (else 404)", async () => {
    const employee = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
    const visitA = await createPetVisit(ctx.prisma, f);
    const visitB = await createPetVisit(ctx.prisma, f);
    await visitStatus(visitA.id, "IN_PROGRESS");
    await visitStatus(visitB.id, "IN_PROGRESS");
    // No segment at all: the pet itself is invisible.
    expect((await create(employee, petPhoto(JPG, { kind: "STEP", visitId: visitA.id }))).status).toBe(404);
    expect((await create(employee, petPhoto(JPG))).status).toBe(404);
    // A segment today on visit A only.
    const now = new Date();
    await ctx.prisma.appointmentSegment.create({
      data: {
        organizationId: f.orgId,
        appointmentId: visitA.appointmentId,
        petVisitId: visitA.id,
        stage: "BATH",
        serviceId: f.serviceId,
        staffUserId: f.staffA,
        startsAt: now,
        endsAt: new Date(now.getTime() + 30 * 60_000),
        blockEndsAt: new Date(now.getTime() + 30 * 60_000),
        durationMin: 30,
        priceCents: 4000,
        occupies: true,
      },
    });
    expect((await create(employee, petPhoto(JPG, { kind: "STEP", visitId: visitA.id }))).status).toBe(201);
    expect((await create(employee, petPhoto(JPG, { kind: "STEP", visitId: visitB.id }))).status).toBe(404);
    expect((await create(employee, petPhoto(JPG))).status).toBe(201);
    const other = await staffToken(ctx.app, { sub: f.staffB, org: f.orgId, role: "EMPLOYEE" });
    expect((await create(other, petPhoto(JPG, { kind: "STEP", visitId: visitA.id }))).status).toBe(404);
  });

  it("same clientRef twice → 200 with the same media and a fresh URL; READY replay has no URL; other uploader or other body → 409", async () => {
    const clientRef = randomUUID();
    const first = await create(owner, petPhoto(JPG, { clientRef }));
    expect(first.status).toBe(201);
    const again = await create(owner, petPhoto(JPG, { clientRef }));
    expect(again.status).toBe(200);
    expect(again.body.media.id).toBe(first.body.media.id);
    expect(again.body.uploadUrl).toEqual(expect.any(String));
    expect((await create(reception, petPhoto(JPG, { clientRef }))).status).toBe(409);
    expect((await create(owner, petPhoto(PNG, { clientRef, contentType: "image/png" }))).status).toBe(409);
    await put(again, JPG);
    expect((await complete(owner, first.body.media.id)).status).toBe(200);
    const ready = await create(owner, petPhoto(JPG, { clientRef }));
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ media: { id: first.body.media.id, status: "READY", bytes: JPG.length }, uploadUrl: null, uploadHeaders: {}, expiresAt: null });
    expect(await ctx.prisma.media.count()).toBe(1);
  });

  it("rate limits: the 21st customer upload in a day → 429; replays do not count", async () => {
    const clientRef = randomUUID();
    expect((await create(customer, petPhoto(JPG, { clientRef }))).status).toBe(201);
    for (let i = 0; i < 5; i++) expect((await create(customer, petPhoto(JPG, { clientRef }))).status).toBe(200);
    for (let i = 1; i < 20; i++) expect((await create(customer, petPhoto(JPG))).status).toBe(201);
    const over = await create(customer, petPhoto(JPG));
    expect(over.status).toBe(429);
    expect(over.body.code).toBe("RATE_LIMITED");
    expect(await ctx.redis.ttl(`rl:media:customer:${f.customerId}`)).toBeGreaterThan(86_000);
    expect(await ctx.prisma.media.count()).toBe(20);
    // Staff have their own hourly budget.
    expect((await create(owner, petPhoto(JPG))).status).toBe(201);
    const ttl = await ctx.redis.ttl(`rl:media:staff:${ownerId}`);
    expect(ttl).toBeGreaterThan(3500);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it("assertAttachable: READY media of the same pet, visit and kind passes; anything else → 400 MEDIA_INVALID", async () => {
    const svc = ctx.app.get(MediaService);
    const visit = await createPetVisit(ctx.prisma, f);
    await visitStatus(visit.id, "IN_PROGRESS");
    const res = await create(owner, petPhoto(JPG, { kind: "STEP", visitId: visit.id }));
    const id = res.body.media.id as string;
    const check = (want: Parameters<MediaService["assertAttachable"]>[3], mediaId = id) =>
      ctx.prisma.$transaction((tx) => svc.assertAttachable(tx, f.orgId, mediaId, want));
    const ok = { petId: f.petId, visitId: visit.id, kinds: ["STEP" as const, "AFTER" as const] };
    await expect(check(ok)).rejects.toMatchObject({ response: { code: "MEDIA_INVALID" } }); // still PENDING
    await put(res, JPG);
    await complete(owner, id);
    await expect(check(ok)).resolves.toBeUndefined();
    await expect(check({ petId: f.petId, kinds: ["STEP"] })).resolves.toBeUndefined();
    await expect(check({ ...ok, petId: otherPetId })).rejects.toMatchObject({ status: 400 });
    await expect(check({ ...ok, visitId: randomUUID() })).rejects.toMatchObject({ status: 400 });
    await expect(check({ ...ok, kinds: ["AFTER"] })).rejects.toMatchObject({ status: 400 });
    await expect(check(ok, randomUUID())).rejects.toMatchObject({ status: 400 });
    await expect(ctx.prisma.$transaction((tx) => svc.assertAttachable(tx, randomUUID(), id, ok))).rejects.toMatchObject({ status: 400 });
  });
});
