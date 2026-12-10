import type { Locale } from "@grooming/contracts";

export type SmsTemplateKey =
  | "appointment.confirmed"
  | "appointment.reminder_24h"
  | "appointment.reminder_2h"
  | "appointment.changed"
  | "appointment.cancelled"
  | "visit.received"
  | "visit.eta_changed"
  | "visit.ready"
  | "customer.identity_linked";

export interface TemplateVars {
  shop: string; // location.name
  timezone: string; // IANA, for formatting
  petNames?: string[]; // appointment.* (1..4)
  petName?: string; // visit.*
  startsAt?: string; // ISO, appointment.*
  readyAt?: string | null; // ISO, drop-off estimate (confirmed/changed) or new ETA (eta_changed)
  link?: string; // tracking URL; absent for cancelled and identity_linked
  googleEmail?: string; // identity_linked
  /** Reminders only: the start in ms since the epoch (`startsAt.getTime()`); used for the send-time recheck, not rendered. */
  startsAtEpoch?: number;
  /** Email recipient for the identity_linked EMAIL row; not rendered. */
  to?: string;
}

function need<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null || value === "") {
    throw new Error(`template variable missing: ${name}`);
  }
  return value;
}

function intlLocale(locale: Locale): string {
  return locale === "es" ? "es-US" : "en-US";
}

// Some ICU builds put U+202F or U+00A0 before AM/PM. Those characters force UCS-2 encoding and
// double the SMS cost, so they are normalized to a plain space.
export function normalizeSpaces(text: string): string {
  return text.replace(/[\u202F\u00A0]/g, " ");
}

// Spanish uses the singular article for 1 o'clock ("a la 1:30"), plural otherwise ("a las 2:30").
function esArticle(time: string): string {
  return /^1:/.test(time) ? "la" : "las";
}

function formatWhen(iso: string, locale: Locale, timeZone: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat(intlLocale(locale), {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone,
    }).format(new Date(iso)),
  );
}

function formatTime(iso: string, locale: Locale, timeZone: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat(intlLocale(locale), {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
    }).format(new Date(iso)),
  );
}

function joinNames(names: string[], locale: Locale): string {
  const list = need(names.length > 0 ? names : undefined, "petNames");
  if (list.length === 1) return list[0] as string;
  const and = locale === "es" ? " y " : " and ";
  return `${list.slice(0, -1).join(", ")}${and}${list[list.length - 1]}`;
}

// Adds a sentence period after a formatted date or time unless it already ends with one
// (Spanish times end in "a.m."/"p.m."). Only used on Intl output, never on user text.
const dot = (s: string): string => (s.endsWith(".") ? s : `${s}.`);

export function renderSms(key: SmsTemplateKey, locale: Locale, v: TemplateVars): string {
  const es = locale === "es";
  const shop = v.shop;
  const pets = (): string => joinNames(v.petNames ?? [], locale);
  const when = (): string => formatWhen(need(v.startsAt, "startsAt"), locale, v.timezone);
  const time = (): string => formatTime(need(v.startsAt, "startsAt"), locale, v.timezone);
  const link = (): string => need(v.link, "link");
  const ready = (): string => formatTime(need(v.readyAt, "readyAt"), locale, v.timezone);
  const readySentence = (): string =>
    v.readyAt ? (es ? ` Listo hacia ${esArticle(ready())} ${dot(ready())}` : ` Ready around ${dot(ready())}`) : "";
  const pet = (): string => need(v.petName, "petName");

  switch (key) {
    case "appointment.confirmed":
      return es
        ? `Wagcast: ${pets()} reservado en ${shop}, ${dot(when())}${readySentence()} Detalles: ${link()} Responde STOP para cancelar.`
        : `Wagcast: ${pets()} booked at ${shop}, ${dot(when())}${readySentence()} Details: ${link()} Reply STOP to opt out.`;
    case "appointment.reminder_24h":
      return es
        ? `Wagcast: Recordatorio: ${pets()} en ${shop} mañana, ${dot(when())} Detalles: ${link()}`
        : `Wagcast: Reminder: ${pets()} at ${shop} tomorrow, ${dot(when())} Details: ${link()}`;
    case "appointment.reminder_2h":
      return es
        ? `Wagcast: ¡Hasta pronto! ${pets()} en ${shop} hoy a ${esArticle(time())} ${dot(time())} Detalles: ${link()}`
        : `Wagcast: See you soon! ${pets()} at ${shop} today at ${dot(time())} Details: ${link()}`;
    case "appointment.changed":
      return es
        ? `Wagcast: Tu reserva en ${shop} cambió: ${pets()}, ${dot(when())}${readySentence()} Detalles: ${link()}`
        : `Wagcast: Your booking at ${shop} changed: ${pets()}, ${dot(when())}${readySentence()} Details: ${link()}`;
    case "appointment.cancelled":
      return es
        ? `Wagcast: Se canceló tu reserva en ${shop} para ${pets()} el ${dot(when())}`
        : `Wagcast: Your booking at ${shop} for ${pets()} on ${when()} was cancelled.`;
    case "visit.received":
      return es
        ? `Wagcast: ${pet()} ya está en ${shop}. Sigue la visita: ${link()}`
        : `Wagcast: ${pet()} is checked in at ${shop}. Follow the visit: ${link()}`;
    case "visit.eta_changed":
      return es
        ? `Wagcast: ${pet()} tardará un poco más en ${shop}. Nueva hora de recogida: hacia ${esArticle(ready())} ${dot(ready())} ${link()}`
        : `Wagcast: ${pet()} is taking a bit longer at ${shop}. New pickup time around ${dot(ready())} ${link()}`;
    case "visit.ready":
      return es
        ? `Wagcast: ¡${pet()} está listo para recoger en ${shop}! Mira el reporte: ${link()}`
        : `Wagcast: ${pet()} is ready for pickup at ${shop}! See the report card: ${link()}`;
    case "customer.identity_linked": {
      const email = need(v.googleEmail, "googleEmail");
      return es
        ? `Wagcast: Se vinculó una cuenta de Google (${email}) a tu perfil de ${shop}. ¿No fuiste tú? Entra y desvincúlala en Perfil, o responde AYUDA.`
        : `Wagcast: A Google account (${email}) was linked to your ${shop} profile. Not you? Sign in and unlink it in Profile, or reply HELP.`;
    }
  }
}

export function renderLinkNoticeEmail(
  locale: Locale,
  v: { shop: string; googleEmail: string; profileUrl: string },
): { subject: string; text: string } {
  if (locale === "es") {
    return {
      subject: `Cuenta de Google vinculada a tu perfil de ${v.shop}`,
      text: [
        `Se vinculó una cuenta de Google (${v.googleEmail}) a tu perfil de ${v.shop}. ¿No fuiste tú? Entra y desvincúlala en Perfil.`,
        `Abre tu perfil: ${v.profileUrl}`,
        "— Wagcast",
      ].join("\n\n"),
    };
  }
  return {
    subject: `Google account linked to your ${v.shop} profile`,
    text: [
      `A Google account (${v.googleEmail}) was linked to your ${v.shop} profile. Not you? Sign in and unlink it in Profile.`,
      `Open your profile: ${v.profileUrl}`,
      "— Wagcast",
    ].join("\n\n"),
  };
}
