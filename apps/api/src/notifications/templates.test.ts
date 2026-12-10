import { describe, expect, it } from "vitest";
import {
  normalizeSpaces,
  renderLinkNoticeEmail,
  renderSms,
  type SmsTemplateKey,
  type TemplateVars,
} from "./templates.js";

const KEYS: SmsTemplateKey[] = [
  "appointment.confirmed",
  "appointment.reminder_24h",
  "appointment.reminder_2h",
  "appointment.changed",
  "appointment.cancelled",
  "visit.received",
  "visit.eta_changed",
  "visit.ready",
  "customer.identity_linked",
];

const v: TemplateVars = {
  shop: "Happy Paws Grooming",
  timezone: "America/New_York",
  startsAt: "2026-12-12T15:00:00Z",
  petNames: ["Max", "Luna"],
  petName: "Max",
  readyAt: "2026-12-12T18:30:00Z",
  link: "https://wagcast.com/t/v1.x.y.z",
  googleEmail: "owner@example.com",
};

describe("renderSms", () => {
  it("every key and locale starts with Wagcast: and contains the shop", () => {
    for (const key of KEYS) {
      for (const locale of ["en", "es"] as const) {
        const out = renderSms(key, locale, v);
        expect(out.startsWith("Wagcast: ")).toBe(true);
        expect(out).toContain(v.shop);
      }
    }
  });

  it("confirmed EN renders exactly", () => {
    expect(renderSms("appointment.confirmed", "en", { ...v, readyAt: null })).toBe(
      "Wagcast: Max and Luna booked at Happy Paws Grooming, Sat, Dec 12, 10:00 AM. Details: https://wagcast.com/t/v1.x.y.z Reply STOP to opt out.",
    );
  });

  it("confirmed ES ends with Responde STOP para cancelar.", () => {
    expect(renderSms("appointment.confirmed", "es", v).endsWith("Responde STOP para cancelar.")).toBe(true);
  });

  it("confirmed with readyAt adds Ready around 1:30 PM", () => {
    expect(renderSms("appointment.confirmed", "en", v)).toContain("Ready around 1:30 PM.");
  });

  it("cancelled has no link", () => {
    const out = renderSms("appointment.cancelled", "en", v);
    expect(out).not.toContain("http");
    expect(out).toContain("Max and Luna");
  });

  it("identity_linked contains the googleEmail and no link", () => {
    for (const locale of ["en", "es"] as const) {
      const out = renderSms("customer.identity_linked", locale, v);
      expect(out).toContain("owner@example.com");
      expect(out).not.toContain("http");
    }
  });

  it("joins three pet names with commas and a final and/y", () => {
    const vars = { ...v, petNames: ["Max", "Luna", "Rex"] };
    expect(renderSms("appointment.reminder_24h", "en", vars)).toContain("Max, Luna and Rex");
    expect(renderSms("appointment.reminder_24h", "es", vars)).toContain("Max, Luna y Rex");
  });

  it("reminder_2h ES renders exactly", () => {
    expect(renderSms("appointment.reminder_2h", "es", v)).toBe(
      "Wagcast: ¡Hasta pronto! Max y Luna en Happy Paws Grooming hoy a las 10:00 a.m. Detalles: https://wagcast.com/t/v1.x.y.z",
    );
  });

  it("Spanish uses the singular article at 1 o'clock", () => {
    const oneOclock = { ...v, startsAt: "2026-12-12T18:00:00Z" };
    expect(renderSms("appointment.reminder_2h", "es", oneOclock)).toContain("hoy a la 1:00 p.m.");
    expect(renderSms("appointment.confirmed", "es", v)).toContain("Listo hacia la 1:30 p.m.");
    expect(renderSms("visit.eta_changed", "es", v)).toContain("hacia la 1:30 p.m.");
    expect(renderSms("appointment.changed", "es", { ...v, readyAt: "2026-12-12T19:30:00Z" })).toContain(
      "Listo hacia las 2:30 p.m.",
    );
  });

  it("throws when a required variable is missing", () => {
    expect(() => renderSms("visit.ready", "en", { ...v, link: undefined })).toThrow("template variable missing: link");
  });

  it("normalizeSpaces replaces U+202F and U+00A0 with a plain space", () => {
    expect(normalizeSpaces("10:00\u202FAM 1:30\u00A0PM")).toBe("10:00 AM 1:30 PM");
  });

  it("cancelled ES renders exactly (time ends the sentence)", () => {
    expect(renderSms("appointment.cancelled", "es", v)).toBe(
      "Wagcast: Se canceló tu reserva en Happy Paws Grooming para Max y Luna el sáb, 12 de dic, 10:00 a.m.",
    );
  });

  it("no ES key renders a doubled period after a.m./p.m.", () => {
    for (const key of KEYS) {
      expect(renderSms(key, "es", v)).not.toMatch(/[ap]\.m\.\./);
    }
  });

  it("never rewrites user text: a shop named Dogs... stays Dogs...", () => {
    for (const key of KEYS) {
      for (const locale of ["en", "es"] as const) {
        expect(renderSms(key, locale, { ...v, shop: "Dogs..." })).toContain("Dogs...");
      }
    }
  });

  it("lengths stay within budget", () => {
    const long: TemplateVars = {
      ...v,
      link: `https://wagcast.com/t/${"x".repeat(98)}`,
      petNames: ["A".repeat(12), "B".repeat(12), "C".repeat(12), "D".repeat(12)],
      petName: "E".repeat(12),
    };
    expect(long.link?.length).toBe(120);
    for (const key of KEYS) {
      expect(renderSms(key, "en", long).length).toBeLessThanOrEqual(320);
      // ES cap is 320 like EN: accents force UCS-2 (67 chars per segment), so 300 and 320 both fit in 5 segments.
      expect(renderSms(key, "es", long).length).toBeLessThanOrEqual(320);
    }
  });
});

describe("renderLinkNoticeEmail", () => {
  const input = { shop: "Happy Paws Grooming", googleEmail: "owner@example.com", profileUrl: "https://wagcast.com/me/profile" };

  it("ES subject", () => {
    expect(renderLinkNoticeEmail("es", input).subject).toBe(
      "Cuenta de Google vinculada a tu perfil de Happy Paws Grooming",
    );
  });

  it("EN text has no prefix or HELP clause and ends with the signature", () => {
    const { subject, text } = renderLinkNoticeEmail("en", input);
    expect(subject).toBe("Google account linked to your Happy Paws Grooming profile");
    expect(text).not.toContain("Wagcast:");
    expect(text).not.toContain("HELP");
    expect(text).toContain("Open your profile: https://wagcast.com/me/profile");
    expect(text.endsWith("— Wagcast")).toBe(true);
  });
});
