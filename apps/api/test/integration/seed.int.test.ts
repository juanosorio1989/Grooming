import type { PrismaClient } from "@prisma/client";
import { LocationSettingsSchema } from "@grooming/contracts";
import { validateSteps, type Step } from "@grooming/tracking";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { createTestClient, truncateAll } from "./helpers.js";

describe("development seed", () => {
  let prisma: PrismaClient;
  beforeEach(async () => {
    prisma ??= createTestClient();
    await truncateAll(prisma);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("fills an empty database with the demo shop", async () => {
    const s = await runSeed(prisma);
    expect(s.services).toBeGreaterThanOrEqual(15);
    expect(s).toMatchObject({ staff: 6, customers: 4, pets: 6, visits: 3, reports: 3 });
  });

  it("gives every service a NULL-coat row for each size", async () => {
    await runSeed(prisma);
    const services = await prisma.service.findMany({ include: { prices: true } });
    for (const svc of services) {
      for (const size of ["S", "M", "L", "XL"]) {
        expect(svc.prices.some((p) => p.sizeClass === size && p.coatType === null)).toBe(true);
      }
    }
  });

  it("is idempotent", async () => {
    const first = await runSeed(prisma);
    const second = await runSeed(prisma);
    expect(second).toEqual(first);
  });

  it("stores location settings that parse", async () => {
    await runSeed(prisma);
    const location = await prisma.location.findFirstOrThrow();
    expect(LocationSettingsSchema.safeParse(location.settings).success).toBe(true);
  });

  it("only assigns and schedules qualified staff", async () => {
    await runSeed(prisma);
    const links = await prisma.employeeService.findMany({
      include: { service: true, staffUser: { include: { employeeProfile: true } } },
    });
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      expect(l.staffUser.employeeProfile?.skills).toContain(l.service.requiredSkill);
    }
    const segments = await prisma.appointmentSegment.findMany({
      where: { staffUserId: { not: null }, serviceId: { not: null } },
      include: { service: true, staffUser: { include: { employeeProfile: true } } },
    });
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.staffUser?.employeeProfile?.skills).toContain(s.service?.requiredSkill);
    }
  });

  it("seeds picked-up visits with valid timelines, published reports and payments", async () => {
    await runSeed(prisma);
    const reports = await prisma.visitReport.findMany({ where: { publishedAt: { not: null } } });
    expect(reports.length).toBeGreaterThanOrEqual(3);
    for (const r of reports) {
      expect(r.summaryNote).toBeTruthy();
      expect(r.recommendations).toBeTruthy();
      expect(r.nextVisitWeeks).toBeGreaterThan(0);
    }
    const visits = await prisma.petVisit.findMany({
      where: { status: "PICKED_UP" },
      include: { steps: { orderBy: { sort: "asc" } }, appointment: { include: { paymentRecords: true } }, observations: true },
    });
    expect(visits.length).toBeGreaterThanOrEqual(3);
    for (const v of visits) {
      expect(v.appointment.status).toBe("COMPLETED");
      expect(v.steps.map((x) => x.sort)).toEqual(v.steps.map((_, i) => i));
      const steps: Step[] = v.steps.map((x) => ({
        stage: x.stage,
        sort: x.sort,
        status: x.status,
        startedAt: x.startedAt?.getTime() ?? null,
        finishedAt: x.finishedAt?.getTime() ?? null,
        performedBy: x.performedByStaffId,
        recordedBy: x.recordedByStaffId,
      }));
      expect(validateSteps(steps)).toBeNull();
      expect(v.observations.length).toBeGreaterThanOrEqual(1);
      expect(v.appointment.paymentRecords).toHaveLength(1);
      expect(v.appointment.paymentRecords[0]?.amountCents).toBe(v.priceCentsFinal);
      expect(v.appointment.paymentRecords[0]?.clientRef).toBeTruthy();
    }
    expect(await prisma.media.count()).toBe(0);
  });

  it("adds nothing on a second run", async () => {
    await runSeed(prisma);
    const count = async () => [
      await prisma.appointment.count(),
      await prisma.petVisit.count(),
      await prisma.visitStep.count(),
      await prisma.visitObservation.count(),
      await prisma.visitReport.count(),
      await prisma.paymentRecord.count(),
    ];
    const before = await count();
    await runSeed(prisma);
    expect(await count()).toEqual(before);
  });
});
