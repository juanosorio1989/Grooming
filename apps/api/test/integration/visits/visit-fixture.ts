import type { BookingMode, CoatType, PrismaClient, SizeClass } from "@prisma/client";
import type { Fixture } from "../helpers.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

export interface SeedPet {
  petId: string;
  sizeClass?: SizeClass;
  coat?: CoatType;
  /** Drop-off kennel for this pet (a KENNEL segment from the start to the end of its work + 60 min). */
  kennel?: string;
}

export interface Seeded {
  appointmentId: string;
  visitIds: string[];
  /** Start of the first work segment (ms). */
  start: number;
}

export interface SeedApptOpts {
  mode?: BookingMode;
  dayOffset?: number;
  status?: "BOOKED" | "CANCELLED";
  /** Start of the first work segment (ms); defaults to now. `dayOffset` is added to it. */
  startAt?: number;
  /** [bather, groomer]; defaults to [f.staffA, f.staffB]. */
  staff?: [string, string];
}

/** A GROOM service with M (90 min, 5000) and L (120 min, 7000) prices, plus M (60 min, 4500) and L (75 min, 6000) prices for the fixture BATH service. Returns the GROOM service id. */
export async function seedGroomService(prisma: PrismaClient, f: Fixture): Promise<string> {
  const groom = await prisma.service.create({
    data: {
      organizationId: f.orgId,
      name: { en: "Groom", es: "Corte" },
      species: "DOG",
      stage: "GROOM",
      isMain: true,
      requiredSkill: "GROOMER",
      bufferAfterMin: 0,
    },
  });
  const price = (serviceId: string, sizeClass: SizeClass, durationMin: number, priceCents: number) => ({
    organizationId: f.orgId,
    serviceId,
    sizeClass,
    coatType: null,
    durationMin,
    priceCents,
  });
  await prisma.servicePrice.createMany({
    data: [price(f.serviceId, "M", 60, 4500), price(f.serviceId, "L", 75, 6000), price(groom.id, "M", 90, 5000), price(groom.id, "L", 120, 7000)],
  });
  return groom.id;
}

/**
 * An appointment today (real clock): pet i has BATH (bather, tub 1) at start + i*150 min for 60 min,
 * then GROOM (groomer) for 90 min; a drop-off pet with `kennel` also has a KENNEL segment
 * [start, its last work end + 60 min). Services and quotes use the M prices (9500).
 */
export async function seedTodayAppt(prisma: PrismaClient, f: Fixture, groomId: string, pets: SeedPet[], opts: SeedApptOpts = {}): Promise<Seeded> {
  const mode = opts.mode ?? "WAIT";
  const [bather, groomer] = opts.staff ?? [f.staffA, f.staffB];
  const start = (opts.startAt ?? Date.now()) + (opts.dayOffset ?? 0) * 24 * HOUR;
  const appt = await prisma.appointment.create({
    data: {
      organizationId: f.orgId,
      locationId: f.locationId,
      customerId: f.customerId,
      status: opts.status ?? "BOOKED",
      source: "RECEPTION",
      bookingMode: mode,
      dropOffAt: mode === "DROP_OFF" ? new Date(start) : null,
    },
  });
  const visitIds: string[] = [];
  for (const [i, p] of pets.entries()) {
    const base = start + i * 150 * MIN;
    const workEnd = base + 150 * MIN;
    const visit = await prisma.petVisit.create({
      data: {
        organizationId: f.orgId,
        appointmentId: appt.id,
        petId: p.petId,
        position: i,
        status: opts.status ?? "BOOKED",
        sizeClassAtBooking: p.sizeClass ?? "M",
        coatTypeAtBooking: p.coat ?? "CURLY",
        kennelResourceId: p.kennel ?? null,
        priceCentsQuoted: 9500,
      },
    });
    visitIds.push(visit.id);
    await prisma.petVisitService.createMany({
      data: [
        { organizationId: f.orgId, petVisitId: visit.id, serviceId: f.serviceId, priceCents: 4500, durationMin: 60 },
        { organizationId: f.orgId, petVisitId: visit.id, serviceId: groomId, priceCents: 5000, durationMin: 90 },
      ],
    });
    const seg = (
      stage: "BATH" | "GROOM" | "KENNEL",
      from: number,
      to: number,
      extra: { staffUserId?: string; resourceId?: string; serviceId?: string; priceCents: number },
    ) => ({
      organizationId: f.orgId,
      appointmentId: appt.id,
      petVisitId: visit.id,
      stage,
      startsAt: new Date(from),
      endsAt: new Date(to),
      blockEndsAt: new Date(to),
      durationMin: Math.round((to - from) / MIN),
      occupies: opts.status !== "CANCELLED",
      ...extra,
    });
    await prisma.appointmentSegment.createMany({
      data: [
        seg("BATH", base, base + 60 * MIN, { staffUserId: bather, serviceId: f.serviceId, priceCents: 4500 }),
        seg("GROOM", base + 60 * MIN, workEnd, { staffUserId: groomer, serviceId: groomId, priceCents: 5000 }),
        ...(p.kennel ? [seg("KENNEL", start, workEnd + 60 * MIN, { resourceId: p.kennel, priceCents: 0 })] : []),
      ],
    });
  }
  return { appointmentId: appt.id, visitIds, start };
}
