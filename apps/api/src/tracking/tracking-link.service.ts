import { createHmac, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { IdSchema } from "@grooming/contracts";
import { addDays, localDayBoundsUtc, utcToWall } from "@grooming/datetime";
import { appointmentStartsAt } from "../booking/appointment-view.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { TenancyService } from "../tenancy/tenancy.service.js";

const VERSION = "v1";
/** `v1.<uuid>.<expSec>.<43 base64url chars>` (HMAC-SHA256 is 32 bytes). */
const TOKEN_RE = /^v1\.([0-9a-fA-F-]{36})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
/** Days a link stays valid after the end of the appointment's local day. */
const VALID_DAYS_AFTER = 7;

/**
 * Signed public tracking links: `v1.<appointmentId>.<expSec>.<sig>` where
 * `sig` = base64url(HMAC-SHA256(TRACKING_LINK_SECRET, "v1.<appointmentId>.<expSec>")).
 * Read-only and scoped to one appointment. Rotating the secret invalidates every
 * link. Never log the secret or a token's signature.
 */
@Injectable()
export class TrackingLinkService {
  private readonly key: Buffer;

  constructor(
    @Inject(ENV) env: Env,
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
  ) {
    this.key = Buffer.from(env.TRACKING_LINK_SECRET, "base64");
  }

  /** `v1.<appointmentId>.<expSec>.<base64url HMAC-SHA256(TRACKING_LINK_SECRET, "v1.<id>.<expSec>")>` */
  sign(appointmentId: string, exp: Date): string {
    const payload = `${VERSION}.${appointmentId}.${Math.floor(exp.getTime() / 1000)}`;
    return `${payload}.${this.mac(payload)}`;
  }

  /** Constant-time compare; bad format, bad signature or exp ≤ now → null. `exp` = the link's expiry (whole seconds). */
  verify(token: string, now: Date = new Date()): { appointmentId: string; exp: Date } | null {
    const m = TOKEN_RE.exec(token);
    if (!m) return null;
    const [, appointmentId, expSec, sig] = m as unknown as [string, string, string, string];
    // Compare the base64url strings, not decoded bytes: Node's decoder ignores trailing bits, so
    // several strings decode to the same bytes and a byte compare would accept altered tokens.
    const expected = Buffer.from(this.mac(`${VERSION}.${appointmentId}.${expSec}`), "utf8");
    const given = Buffer.from(sig, "utf8");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    if (!IdSchema.safeParse(appointmentId).success) return null;
    const exp = Number(expSec) * 1000;
    if (exp <= now.getTime()) return null;
    return { appointmentId, exp: new Date(exp) };
  }

  /** End of the appointment's local day (location timezone) + 7 days. */
  expiryFor(appointmentStartsAt: Date, timezone: string): Date {
    const day = utcToWall(appointmentStartsAt.getTime(), timezone).date;
    return new Date(localDayBoundsUtc(addDays(day, VALID_DAYS_AFTER), timezone).end - 1);
  }

  /** sign(id, expiryFor(...)) for an appointment of the request's org. Unknown, other org or no start time → 404. */
  async linkFor(appointmentId: string): Promise<string> {
    const token = await this.linkForOrg(await this.tenancy.getOrgId(), appointmentId);
    if (token === null) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    return token;
  }

  /**
   * sign(id, expiryFor(...)) for an appointment of `orgId` (workers have no request org).
   * Unknown, other org or no start time → null.
   */
  async linkForOrg(orgId: string, appointmentId: string): Promise<string | null> {
    const appt = await this.prisma.appointment.findFirst({
      where: { id: appointmentId, organizationId: orgId },
      select: {
        id: true,
        bookingMode: true,
        dropOffAt: true,
        location: { select: { timezone: true } },
        segments: { select: { stage: true, startsAt: true, occupies: true } },
      },
    });
    const startsAt = appt ? appointmentStartsAt(appt, appt.segments) : null;
    if (!appt || !startsAt) return null;
    return this.sign(appt.id, this.expiryFor(startsAt, appt.location.timezone));
  }

  private mac(payload: string): string {
    return createHmac("sha256", this.key).update(payload).digest("base64url");
  }
}
