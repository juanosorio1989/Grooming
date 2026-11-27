import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaPurgeWorker } from "../../../src/media/media-purge.worker.js";
import { StorageService, mediaObjectKey, mediaStagingKey } from "../../../src/media/storage.service.js";
import { createIntegrationApp, resetState } from "../app.js";
import { createPetVisit, createStaff, seedFixture, type Fixture } from "../helpers.js";
import { customerToken, staffToken } from "../tokens.js";

const JPG = readFileSync(join(__dirname, "../../fixtures/media", "photo.jpg"));
const HOUR = 3600_000;

type Body = Record<string, unknown>;

describe("media lifecycle: attach, staff delete, purge worker, export links", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  let f: Fixture;
  let storage: StorageService;
  let worker: MediaPurgeWorker;
  let customer: string;
  let owner: string;
  let reception: string;
  let otherPetId: string;

  const call = (method: "get" | "post" | "patch" | "delete", path: string, t: string | null) => {
    const req = request(ctx.app.getHttpServer())[method](path);
    return t ? req.set("Authorization", `Bearer ${t}`) : req;
  };
  const put = (res: { body: { uploadUrl: string; uploadHeaders: Record<string, string> } }, data: Buffer) =>
    fetch(res.body.uploadUrl, { method: "PUT", headers: res.body.uploadHeaders, body: new Uint8Array(data) });
  const body = (kind: string, over: Body = {}): Body => ({ kind, petId: f.petId, contentType: "image/jpeg", bytes: JPG.length, ...over });
  /** create → PUT → complete; returns the media id. */
  const uploadReady = async (t: string, b: Body): Promise<string> => {
    const res = await call("post", "/v1/media/uploads", t).send(b);
    expect(res.status).toBe(201);
    expect((await put(res, JPG)).status).toBe(200);
    expect((await call("post", `/v1/media/${res.body.media.id}/complete`, t).send()).status).toBe(200);
    return res.body.media.id as string;
  };
  /** Writes an object straight to `key` through a presigned PUT. */
  const putObject = async (key: string) => {
    const p = await storage.presignPut(key, "image/jpeg", JPG.length);
    expect((await fetch(p.url, { method: "PUT", headers: p.headers, body: new Uint8Array(JPG) })).status).toBe(200);
  };
  const keyOf = async (id: string) => (await ctx.prisma.media.findUniqueOrThrow({ where: { id } })).objectKey;
  const visitAt = async (status: "RECEIVED" | "IN_PROGRESS" | "READY" | "PICKED_UP", reportPublishedAt: Date | null = null) => {
    const visit = await createPetVisit(ctx.prisma, f);
    await ctx.prisma.petVisit.update({ where: { id: visit.id }, data: { status: "IN_PROGRESS" } });
    return { ...visit, finish: () => ctx.prisma.petVisit.update({ where: { id: visit.id }, data: { status, reportPublishedAt } }) };
  };
  const segment = (visit: { id: string; appointmentId: string }, staffUserId: string) =>
    ctx.prisma.appointmentSegment.create({
      data: {
        organizationId: f.orgId,
        appointmentId: visit.appointmentId,
        petVisitId: visit.id,
        stage: "BATH",
        serviceId: f.serviceId,
        staffUserId,
        startsAt: new Date(Date.now() - 2 * HOUR),
        endsAt: new Date(Date.now() - HOUR),
        blockEndsAt: new Date(Date.now() - HOUR),
        durationMin: 60,
        priceCents: 4000,
        occupies: true,
      },
    });

  beforeEach(async () => {
    ctx = await createIntegrationApp();
    await resetState(ctx.prisma, ctx.redis);
    f = await seedFixture(ctx.prisma);
    storage = ctx.app.get(StorageService);
    worker = ctx.app.get(MediaPurgeWorker);
    customer = await customerToken(ctx.app, { sub: f.customerId, org: f.orgId });
    const o = await createStaff(ctx.prisma, f, { email: "owner@test.dev", role: "OWNER" });
    owner = await staffToken(ctx.app, { sub: o.id, org: f.orgId, role: "OWNER" });
    const r = await createStaff(ctx.prisma, f, { email: "rec@test.dev", role: "RECEPTION" });
    reception = await staffToken(ctx.app, { sub: r.id, org: f.orgId, role: "RECEPTION" });
    otherPetId = (await ctx.prisma.pet.create({ data: { organizationId: f.orgId, customerId: f.customerId, name: "Zed", species: "CAT", breed: "Siamese" } })).id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.close();
  });

  describe("pet photo and vaccine card attach", () => {
    it("owner sets photoMediaId to a READY PET_PHOTO of the pet → 200; another pet's photo, PENDING or a VACCINE_CARD → 400 MEDIA_INVALID; null clears", async () => {
      const photo = await uploadReady(customer, body("PET_PHOTO"));
      const patch = (b: Body) => call("patch", `/v1/me/pets/${f.petId}`, customer).send(b);

      const ok = await patch({ photoMediaId: photo });
      expect(ok.status).toBe(200);
      expect(ok.body.photoMediaId).toBe(photo);
      expect((await call("get", `/v1/me/pets/${f.petId}`, customer)).body.photoMediaId).toBe(photo);

      const otherPhoto = await uploadReady(customer, body("PET_PHOTO", { petId: otherPetId }));
      const pending = (await call("post", "/v1/media/uploads", customer).send(body("PET_PHOTO"))).body.media.id as string;
      const card = await uploadReady(customer, body("VACCINE_CARD"));
      for (const id of [otherPhoto, pending, card]) {
        const res = await patch({ photoMediaId: id });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("MEDIA_INVALID");
      }
      expect((await call("get", `/v1/me/pets/${f.petId}`, customer)).body.photoMediaId).toBe(photo);

      // Replacing keeps the old media (history); null clears the link only.
      const second = await uploadReady(customer, body("PET_PHOTO"));
      expect((await patch({ photoMediaId: second })).body.photoMediaId).toBe(second);
      expect(await ctx.prisma.media.findUnique({ where: { id: photo } })).not.toBeNull();
      expect((await patch({ photoMediaId: null })).body.photoMediaId).toBeNull();
      expect(await ctx.prisma.media.findUnique({ where: { id: second } })).not.toBeNull();
    });

    it("staff sets a vaccine cardMediaId to a READY VACCINE_CARD → 200; a PET_PHOTO → 400; create with a card works", async () => {
      const card = await uploadReady(reception, body("VACCINE_CARD"));
      const photo = await uploadReady(reception, body("PET_PHOTO"));
      const created = await call("post", `/v1/staff/pets/${f.petId}/vaccines`, reception).send({ type: "RABIES", expiresOn: "2027-05-01" });
      expect(created.status).toBe(201);
      expect(created.body.cardMediaId).toBeNull();
      const path = `/v1/staff/pets/${f.petId}/vaccines/${created.body.id}`;

      const ok = await call("patch", path, reception).send({ cardMediaId: card });
      expect(ok.status).toBe(200);
      expect(ok.body.cardMediaId).toBe(card);
      const bad = await call("patch", path, reception).send({ cardMediaId: photo });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("MEDIA_INVALID");
      expect((await call("patch", path, reception).send({ cardMediaId: null })).body.cardMediaId).toBeNull();

      const withCard = await call("post", `/v1/staff/pets/${f.petId}/vaccines`, owner).send({ type: "DHPP", expiresOn: "2027-05-01", cardMediaId: card });
      expect(withCard.status).toBe(201);
      expect(withCard.body.cardMediaId).toBe(card);
      const otherCard = await uploadReady(reception, body("VACCINE_CARD", { petId: otherPetId }));
      expect((await call("post", `/v1/staff/pets/${f.petId}/vaccines`, owner).send({ type: "DHPP", expiresOn: "2027-05-01", cardMediaId: otherCard })).status).toBe(400);
    });

    it("owner attaches a card to their own vaccine", async () => {
      const card = await uploadReady(customer, body("VACCINE_CARD"));
      const res = await call("post", `/v1/me/pets/${f.petId}/vaccines`, customer).send({ type: "RABIES", expiresOn: "2027-05-01", cardMediaId: card });
      expect(res.status).toBe(201);
      expect(res.body.cardMediaId).toBe(card);
    });
  });

  describe("DELETE /staff/media/:id", () => {
    it("an AFTER of a READY visit → 204: row gone, observation unlinked, one media.purge row with its key, audit media.delete", async () => {
      const visit = await visitAt("READY");
      const after = await uploadReady(reception, body("AFTER", { visitId: visit.id }));
      await visit.finish();
      const key = await keyOf(after);
      const obs = await ctx.prisma.visitObservation.create({
        data: { organizationId: f.orgId, petVisitId: visit.id, kind: "SKIN_IRRITATION", severity: "LOW", mediaId: after, recordedByStaffId: f.staffA },
      });

      const res = await call("delete", `/v1/staff/media/${after}`, reception);
      expect(res.status).toBe(204);
      expect(await ctx.prisma.media.findUnique({ where: { id: after } })).toBeNull();
      expect((await ctx.prisma.visitObservation.findUniqueOrThrow({ where: { id: obs.id } })).mediaId).toBeNull();
      const events = await ctx.prisma.outboxEvent.findMany({ where: { type: "media.purge" } });
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({ objectKeys: [key] });
      expect(events[0]!.processedAt).toBeNull();
      const audit = await ctx.prisma.auditLog.findFirst({ where: { action: "media.delete", entityId: after } });
      expect(audit).toMatchObject({ entity: "media", actorType: "STAFF" });

      // The worker then removes the object.
      expect(await storage.head(key)).not.toBeNull();
      expect(await worker.runOnce()).toEqual({ events: 1, stale: 0 });
      expect(await storage.head(key)).toBeNull();
      expect((await call("delete", `/v1/staff/media/${after}`, reception)).status).toBe(404);
    });

    it("PET_PHOTO → 400 VALIDATION_FAILED; customer token → 403/401; unknown id → 404", async () => {
      const photo = await uploadReady(customer, body("PET_PHOTO"));
      const res = await call("delete", `/v1/staff/media/${photo}`, owner);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_FAILED");
      expect(await ctx.prisma.media.findUnique({ where: { id: photo } })).not.toBeNull();
      expect((await call("delete", `/v1/staff/media/${photo}`, customer)).status).toBeGreaterThanOrEqual(401);
      expect((await call("delete", `/v1/staff/media/${photo}`, null)).status).toBe(401);
      expect((await call("delete", "/v1/staff/media/0190f0a0-0000-7000-8000-000000000000", owner)).status).toBe(404);
    });

    it("PICKED_UP and published 25 h ago → 409 REPORT_LOCKED; published 1 h ago → 204", async () => {
      const old = await visitAt("PICKED_UP", new Date(Date.now() - 25 * HOUR));
      const locked = await uploadReady(owner, body("AFTER", { visitId: old.id }));
      await old.finish();
      const res = await call("delete", `/v1/staff/media/${locked}`, owner);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("REPORT_LOCKED");
      expect(await ctx.prisma.media.findUnique({ where: { id: locked } })).not.toBeNull();
      expect(await ctx.prisma.outboxEvent.count({ where: { type: "media.purge" } })).toBe(0);

      const recent = await visitAt("PICKED_UP", new Date(Date.now() - HOUR));
      const open = await uploadReady(owner, body("STEP", { visitId: recent.id }));
      await recent.finish();
      expect((await call("delete", `/v1/staff/media/${open}`, owner)).status).toBe(204);
    });

    it("READY visit published 25 h ago → 409 REPORT_LOCKED (report-edit lock, whatever the status); unpublished PICKED_UP → 204", async () => {
      const old = await visitAt("READY", new Date(Date.now() - 25 * HOUR));
      const locked = await uploadReady(owner, body("AFTER", { visitId: old.id }));
      await old.finish();
      const res = await call("delete", `/v1/staff/media/${locked}`, owner);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("REPORT_LOCKED");
      expect(await ctx.prisma.media.findUnique({ where: { id: locked } })).not.toBeNull();

      const unpublished = await visitAt("PICKED_UP", null);
      const open = await uploadReady(owner, body("AFTER", { visitId: unpublished.id }));
      await unpublished.finish();
      expect((await call("delete", `/v1/staff/media/${open}`, owner)).status).toBe(204);
    });

    it("EMPLOYEE deletes their own upload → 204; someone else's → 403", async () => {
      const employee = await staffToken(ctx.app, { sub: f.staffA, org: f.orgId, role: "EMPLOYEE" });
      const visit = await visitAt("IN_PROGRESS");
      await segment(visit, f.staffA);
      const mine = await uploadReady(employee, body("STEP", { visitId: visit.id }));
      const theirs = await uploadReady(reception, body("STEP", { visitId: visit.id }));
      const res = await call("delete", `/v1/staff/media/${theirs}`, employee);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
      expect(await ctx.prisma.media.findUnique({ where: { id: theirs } })).not.toBeNull();
      expect((await call("delete", `/v1/staff/media/${mine}`, employee)).status).toBe(204);
    });

    it("a PENDING visit media: the purge row also names its staging key", async () => {
      const visit = await visitAt("IN_PROGRESS");
      const res = await call("post", "/v1/media/uploads", owner).send(body("STEP", { visitId: visit.id }));
      expect((await put(res, JPG)).status).toBe(200);
      const id = res.body.media.id as string;
      expect((await call("delete", `/v1/staff/media/${id}`, owner)).status).toBe(204);
      const [event] = await ctx.prisma.outboxEvent.findMany({ where: { type: "media.purge" } });
      expect(event!.payload).toEqual({ objectKeys: [mediaObjectKey(f.orgId, f.petId, id), mediaStagingKey(f.orgId, id)] });
      await worker.runOnce();
      expect(await storage.head(mediaStagingKey(f.orgId, id))).toBeNull();
    });
  });

  describe("MediaPurgeWorker.runOnce", () => {
    it("an outbox row with two keys → both objects gone, processed_at set, events: 1", async () => {
      const keys = [mediaObjectKey(f.orgId, f.petId, "a1"), mediaObjectKey(f.orgId, f.petId, "a2")];
      for (const k of keys) await putObject(k);
      const event = await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type: "media.purge", payload: { objectKeys: keys } } });

      expect(await worker.runOnce()).toEqual({ events: 1, stale: 0 });
      for (const k of keys) expect(await storage.head(k)).toBeNull();
      expect((await ctx.prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).processedAt).not.toBeNull();
      expect(await worker.runOnce()).toEqual({ events: 0, stale: 0 }); // processed rows are not picked again
    });

    it("keys outside the event's organization are never deleted", async () => {
      const other = await ctx.prisma.organization.create({ data: { name: "Other", slug: "other-salon", defaultLocale: "en" } });
      const foreign = mediaObjectKey(other.id, f.petId, "x1");
      await putObject(foreign);
      await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type: "media.purge", payload: { objectKeys: [foreign, "../etc"] } } });
      expect(await worker.runOnce()).toEqual({ events: 1, stale: 0 });
      expect(await storage.head(foreign)).not.toBeNull();
      await storage.deleteMany([foreign]);
    });

    it("PENDING older than 24 h → row and staging object deleted (stale: 1); PENDING 1 h old → kept", async () => {
      const stale = await call("post", "/v1/media/uploads", customer).send(body("PET_PHOTO"));
      expect((await put(stale, JPG)).status).toBe(200);
      const fresh = await call("post", "/v1/media/uploads", customer).send(body("PET_PHOTO"));
      await ctx.prisma.media.update({ where: { id: stale.body.media.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
      await ctx.prisma.media.update({ where: { id: fresh.body.media.id }, data: { createdAt: new Date(Date.now() - HOUR) } });
      const staging = mediaStagingKey(f.orgId, stale.body.media.id);
      expect(await storage.head(staging)).not.toBeNull();

      expect(await worker.runOnce()).toEqual({ events: 0, stale: 1 });
      expect(await ctx.prisma.media.findUnique({ where: { id: stale.body.media.id } })).toBeNull();
      expect(await storage.head(staging)).toBeNull();
      expect(await ctx.prisma.media.findUnique({ where: { id: fresh.body.media.id } })).not.toBeNull();
    });

    it("a READY row older than 24 h is never touched", async () => {
      const photo = await uploadReady(customer, body("PET_PHOTO"));
      await ctx.prisma.media.update({ where: { id: photo }, data: { createdAt: new Date(Date.now() - 48 * HOUR) } });
      expect(await worker.runOnce()).toEqual({ events: 0, stale: 0 });
      expect(await storage.head(await keyOf(photo))).not.toBeNull();
    });

    it("a storage failure leaves processed_at null (retried next tick)", async () => {
      const key = mediaObjectKey(f.orgId, f.petId, "b1");
      await putObject(key);
      const event = await ctx.prisma.outboxEvent.create({ data: { organizationId: f.orgId, type: "media.purge", payload: { objectKeys: [key] } } });
      const spy = vi.spyOn(storage, "deleteMany").mockRejectedValue(new Error("S3 down"));
      expect(await worker.runOnce()).toEqual({ events: 0, stale: 0 });
      expect((await ctx.prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).processedAt).toBeNull();
      spy.mockRestore();
      expect(await worker.runOnce()).toEqual({ events: 1, stale: 0 });
      expect(await storage.head(key)).toBeNull();
    });

    it("a stale-cleanup storage failure keeps the PENDING row", async () => {
      const stale = await call("post", "/v1/media/uploads", customer).send(body("PET_PHOTO"));
      await ctx.prisma.media.update({ where: { id: stale.body.media.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
      vi.spyOn(storage, "deleteMany").mockRejectedValue(new Error("S3 down"));
      await expect(worker.runOnce()).rejects.toThrow("S3 down");
      expect(await ctx.prisma.media.findUnique({ where: { id: stale.body.media.id } })).not.toBeNull();
    });

    it("DELETE /me then runOnce → the customer's pet photo object is gone from storage", async () => {
      const photo = await uploadReady(customer, body("PET_PHOTO"));
      expect((await call("patch", `/v1/me/pets/${f.petId}`, customer).send({ photoMediaId: photo })).status).toBe(200);
      const key = await keyOf(photo);
      expect(await storage.head(key)).not.toBeNull();
      expect((await call("delete", "/v1/me", customer)).status).toBe(204);
      expect(await worker.runOnce()).toEqual({ events: 1, stale: 0 });
      expect(await storage.head(key)).toBeNull();
    });
  });

  it("export leaves out an AFTER photo of an unpublished visit; once report_published_at is set it is listed with a url", async () => {
    const visit = await visitAt("READY");
    await segment(visit, f.staffA); // the export's appointment view needs a start time
    const after = await uploadReady(reception, body("AFTER", { visitId: visit.id }));
    await visit.finish();
    const first = await call("get", "/v1/me/export", customer);
    expect(first.status).toBe(200);
    expect(first.body.media.map((m: { id: string }) => m.id)).not.toContain(after);

    await ctx.prisma.petVisit.update({ where: { id: visit.id }, data: { reportPublishedAt: new Date() } });
    const second = await call("get", "/v1/me/export", customer);
    const item = second.body.media.find((m: { id: string }) => m.id === after);
    expect(item).toMatchObject({ id: after, kind: "AFTER", petId: f.petId, visitId: visit.id });
    const got = await fetch(item.url);
    expect(got.status).toBe(200);
  });

  it("export lists a READY photo with a url that answers 200; PENDING media are left out", async () => {
    const photo = await uploadReady(customer, body("PET_PHOTO"));
    const pending = (await call("post", "/v1/media/uploads", customer).send(body("PET_PHOTO"))).body.media.id as string;
    const res = await call("get", "/v1/me/export", customer);
    expect(res.status).toBe(200);
    const ids = res.body.media.map((m: { id: string }) => m.id);
    expect(ids).toContain(photo);
    expect(ids).not.toContain(pending);
    const item = res.body.media.find((m: { id: string }) => m.id === photo);
    expect(item).toMatchObject({ id: photo, kind: "PET_PHOTO", petId: f.petId, visitId: null });
    const expires = Date.parse(item.urlExpiresAt) - Date.now();
    expect(expires).toBeGreaterThan(590_000);
    expect(expires).toBeLessThanOrEqual(600_000);
    const got = await fetch(item.url);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(JPG)).toBe(true);
  });
});
