import type { AppointmentStatus, PetVisitStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { isRelevant, type RelevanceState } from "./relevance.js";

const now = new Date("2026-12-01T12:00:00Z");
const future = new Date("2026-12-02T15:00:00Z");
const past = new Date("2026-12-01T11:00:00Z");

const appt = (status: AppointmentStatus, startsAt: Date | null = future): RelevanceState => ({
  customerDeleted: false,
  appointment: { status, startsAt },
});
const visit = (status: PetVisitStatus): RelevanceState => ({ customerDeleted: false, visit: { status } });

describe("isRelevant (event table)", () => {
  it("appointment.confirmed and appointment.changed: only while BOOKED with the start still in the future", () => {
    for (const key of ["appointment.confirmed", "appointment.changed"] as const) {
      expect(isRelevant(key, appt("BOOKED"), now)).toBe(true);
      expect(isRelevant(key, appt("BOOKED", past), now)).toBe(false);
      expect(isRelevant(key, appt("BOOKED", now), now)).toBe(false);
      expect(isRelevant(key, appt("BOOKED", null), now)).toBe(false);
      expect(isRelevant(key, appt("IN_SHOP"), now)).toBe(false);
      expect(isRelevant(key, appt("CANCELLED"), now)).toBe(false);
      expect(isRelevant(key, appt("HELD"), now)).toBe(false);
    }
  });

  it("appointment.cancelled: CANCELLED with the start still in the future", () => {
    expect(isRelevant("appointment.cancelled", appt("CANCELLED", future), now)).toBe(true);
    expect(isRelevant("appointment.cancelled", appt("CANCELLED", past), now)).toBe(false);
    expect(isRelevant("appointment.cancelled", appt("CANCELLED", now), now)).toBe(false);
    expect(isRelevant("appointment.cancelled", appt("CANCELLED", null), now)).toBe(false);
    expect(isRelevant("appointment.cancelled", appt("BOOKED", future), now)).toBe(false);
  });

  it("reminders: BOOKED with the start still in the future", () => {
    for (const key of ["appointment.reminder_24h", "appointment.reminder_2h"] as const) {
      expect(isRelevant(key, appt("BOOKED", future), now)).toBe(true);
      expect(isRelevant(key, appt("BOOKED", past), now)).toBe(false);
      expect(isRelevant(key, appt("CANCELLED", future), now)).toBe(false);
    }
  });

  it("visit.received: only while the pet is in the shop (RECEIVED, IN_PROGRESS or READY)", () => {
    for (const s of ["RECEIVED", "IN_PROGRESS", "READY"] as const) {
      expect(isRelevant("visit.received", visit(s), now)).toBe(true);
    }
    for (const s of ["BOOKED", "PICKED_UP", "NO_SHOW", "CANCELLED"] as const) {
      expect(isRelevant("visit.received", visit(s), now)).toBe(false);
    }
  });

  it("visit.eta_changed: RECEIVED or IN_PROGRESS only", () => {
    expect(isRelevant("visit.eta_changed", visit("RECEIVED"), now)).toBe(true);
    expect(isRelevant("visit.eta_changed", visit("IN_PROGRESS"), now)).toBe(true);
    for (const s of ["BOOKED", "READY", "PICKED_UP", "CANCELLED", "NO_SHOW"] as const) {
      expect(isRelevant("visit.eta_changed", visit(s), now)).toBe(false);
    }
  });

  it("visit.ready: READY only", () => {
    expect(isRelevant("visit.ready", visit("READY"), now)).toBe(true);
    expect(isRelevant("visit.ready", visit("PICKED_UP"), now)).toBe(false);
    expect(isRelevant("visit.ready", visit("IN_PROGRESS"), now)).toBe(false);
  });

  it("customer.identity_linked: customer not deleted", () => {
    expect(isRelevant("customer.identity_linked", { customerDeleted: false }, now)).toBe(true);
    expect(isRelevant("customer.identity_linked", { customerDeleted: true }, now)).toBe(false);
  });

  it("a deleted customer makes every template irrelevant", () => {
    expect(isRelevant("appointment.confirmed", { ...appt("BOOKED"), customerDeleted: true }, now)).toBe(false);
    expect(isRelevant("visit.ready", { ...visit("READY"), customerDeleted: true }, now)).toBe(false);
  });

  it("missing appointment or visit state is never relevant", () => {
    expect(isRelevant("appointment.confirmed", { customerDeleted: false }, now)).toBe(false);
    expect(isRelevant("visit.ready", { customerDeleted: false }, now)).toBe(false);
  });
});
