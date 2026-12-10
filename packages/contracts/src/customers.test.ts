import { describe, expect, it } from "vitest";
import { ConsentSourceSchema } from "./account";
import { CustomerCreateSchema, CustomerPatchSchema, MePatchSchema } from "./customers";

describe("smsConsent on customer writes", () => {
  const create = { name: "Ana", phone: "+13055550100", locale: "es" };

  it("CustomerCreateSchema takes an optional boolean", () => {
    expect(CustomerCreateSchema.safeParse(create).success).toBe(true);
    expect(CustomerCreateSchema.safeParse({ ...create, smsConsent: true }).success).toBe(true);
    expect(CustomerCreateSchema.safeParse({ ...create, smsConsent: "true" }).success).toBe(false);
  });

  it("CustomerPatchSchema and MePatchSchema take an optional boolean", () => {
    for (const schema of [CustomerPatchSchema, MePatchSchema]) {
      expect(schema.safeParse({ smsConsent: false }).success).toBe(true);
      expect(schema.safeParse({ smsConsent: null }).success).toBe(false);
    }
  });
});

describe("ConsentSourceSchema", () => {
  it("matches the Prisma ConsentSource enum, INBOUND_START included", () => {
    expect(ConsentSourceSchema.options).toEqual(["BOOKING_FORM", "PROFILE", "RECEPTION", "INBOUND_STOP", "INBOUND_START"]);
  });
});
