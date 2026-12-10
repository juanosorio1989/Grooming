import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import type { Locale, OtpStartResponse, OtpVerifyResponse } from "@grooming/contracts";
import { AuditService } from "../../audit/audit.service.js";
import { ENV, type Env } from "../../config/env.js";
import { BrowserBindingStore, type LinkTicketData } from "../google/browser-binding.store.js";
import { GoogleAuthService } from "../google/google-auth.service.js";
import { IdentityLinkService, type LinkOutcome } from "../google/identity-link.service.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import { RateLimitService } from "../../rate-limit/rate-limit.service.js";
import { TenancyService } from "../../tenancy/tenancy.service.js";
import { requestMeta } from "../request-meta.js";
import { SessionService } from "../session.service.js";
import {
  OTP_PROVIDER,
  OtpInvalidRecipientError,
  OtpProviderRateLimitedError,
  type OtpChannel,
  type OtpProvider,
} from "./otp-provider.js";

/** Rate limits: [limit, window seconds]. */
const START_PER_PHONE = [3, 600] as const;
const START_PER_IP = [10, 3600] as const;
const VERIFY_PER_PHONE = [5, 600] as const;

const US_ONLY = "Only US phone numbers are supported";
const INVALID_US = "Enter a valid US phone number";
/** NANP: +1, area code and exchange each start with 2-9. Non-US NANP ranges are left to Twilio Geo Permissions and Fraud Guard. */
const NANP = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/**
 * Customer login by phone: `start` sends a code over `env.OTP_CHANNELS` in order
 * (default SMS only; each failing channel falls back to the next),
 * `verify` checks it, finds or creates the customer and starts a session.
 * Phones appear in Redis keys only as `hashKeyPart(phone)`. Verifying a phone
 * is not consent to messages: no `notification_consent` rows are written here.
 * With a Google link ticket (feature on), a valid code consumes the ticket and
 * links the Google account in the same transaction that finds or creates the
 * customer; a wrong code leaves the ticket untouched.
 */
@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    @Inject(OTP_PROVIDER) private readonly provider: OtpProvider,
    @Inject(ENV) private readonly env: Env,
    private readonly rateLimit: RateLimitService,
    private readonly tenancy: TenancyService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
    private readonly google: GoogleAuthService,
    private readonly bindings: BrowserBindingStore,
    private readonly identityLink: IdentityLinkService,
  ) {}

  async start(req: { phone: string; locale: Locale }, ip: string): Promise<OtpStartResponse> {
    assertUsPhone(req.phone);
    await this.rateLimit.enforce(`otp:start:phone:${this.rateLimit.hashKeyPart(req.phone)}`, ...START_PER_PHONE);
    await this.rateLimit.enforce(`otp:start:ip:${this.rateLimit.hashKeyPart(ip)}`, ...START_PER_IP);
    const channels: readonly OtpChannel[] = this.env.OTP_CHANNELS;
    for (const channel of channels) {
      try {
        await this.provider.start(req.phone, channel, req.locale);
        return { channel };
      } catch (err) {
        // Provider errors carry only a status by contract; never log the phone or the code.
        this.logger.warn(`OTP start over ${channel} failed: ${err instanceof Error ? err.message : "unknown error"}`);
        // A 400 on WhatsApp may be a channel-config error (e.g. Twilio 60223, no sender), not a bad number:
        // it falls back like an unavailable channel. Only a 400 from SMS is a bad-number answer.
        if (err instanceof OtpInvalidRecipientError && channel === "sms") throw phoneError(INVALID_US);
        if (err instanceof OtpProviderRateLimitedError) throw rateLimited();
      }
    }
    throw new ServiceUnavailableException();
  }

  async verify(
    req: { phone: string; code: string; locale?: Locale; linkTicket?: string },
    httpReq: Request,
    res: Response,
  ): Promise<OtpVerifyResponse> {
    assertUsPhone(req.phone);
    await this.rateLimit.enforce(`otp:verify:phone:${this.rateLimit.hashKeyPart(req.phone)}`, ...VERIFY_PER_PHONE);
    if (!(await this.checkCode(req.phone, req.code))) throw new BadRequestException({ code: "OTP_INVALID" });

    const orgId = await this.tenancy.getOrgId();
    // A valid code always consumes the ticket, whatever happens next.
    const linkTicket = this.google.enabled ? req.linkTicket : undefined;
    let ticket: LinkTicketData | null = null;
    if (linkTicket !== undefined) {
      const data = await this.bindings.consumeTicket(linkTicket, httpReq, res);
      ticket = data && data.orgId === orgId ? data : null;
    }

    const now = new Date();
    const locale = req.locale ?? (await this.defaultLocale(orgId));
    const ip = requestMeta(httpReq).ip;
    const { customer, outcome } = await this.prisma.$transaction(async (tx) => {
      // Customer first (the branch-wide lock order); whether it existed before this verify is
      // decided here, under its row lock, never from a read before the transaction.
      const customer = await this.lockOrCreateCustomer(tx, { orgId, phone: req.phone, locale, now });
      let outcome: LinkOutcome | null = null;
      if (ticket) {
        outcome = await this.identityLink.linkInTx(tx, {
          orgId,
          customerId: customer.id,
          sub: ticket.sub,
          email: ticket.email,
          name: ticket.name,
          // A customer created in this verify gets no link notice.
          notify: customer.existed,
          actorIp: ip,
        });
      }
      return { customer, outcome };
    });
    const isNew = customer.name === null;

    await this.audit.record({
      orgId,
      actorType: "CUSTOMER",
      actorId: customer.id,
      action: "auth.customer.login",
      entity: "customer",
      entityId: customer.id,
      after: { isNew },
      ip,
    });
    const tokens = await this.sessions.start({ type: "CUSTOMER", id: customer.id }, httpReq, res);
    if (linkTicket === undefined) return { ...tokens, isNew };
    return { ...tokens, isNew, identityLinked: outcome === "LINKED" || outcome === "ALREADY_LINKED" };
  }

  /**
   * Locks the customer with this phone `FOR UPDATE`, creating it when missing. `existed` is false only
   * when this call inserted the row. A concurrent insert of the same phone makes the INSERT wait for
   * that transaction; once it commits, the row is locked here and counts as existing. 401 for a
   * soft-deleted customer that still holds the phone (plan 04 anonymization frees it).
   */
  private async lockOrCreateCustomer(
    tx: Prisma.TransactionClient,
    a: { orgId: string; phone: string; locale: string; now: Date },
  ): Promise<{ id: string; name: string | null; existed: boolean }> {
    const lock = async () =>
      (
        await tx.$queryRaw<{ id: string; name: string | null; deleted_at: Date | null }[]>`
          SELECT id::text AS id, name, deleted_at FROM customer
          WHERE organization_id = ${a.orgId}::uuid AND phone_e164 = ${a.phone}
          FOR UPDATE`
      )[0];
    let row = await lock();
    let existed = true;
    if (!row) {
      // ON CONFLICT DO NOTHING: a lost race gives count 0 instead of a P2002, which would abort the transaction.
      const { count } = await tx.customer.createMany({
        data: [{ organizationId: a.orgId, phoneE164: a.phone, locale: a.locale, createdVia: "ONLINE", phoneVerifiedAt: a.now }],
        skipDuplicates: true,
      });
      existed = count === 0;
      row = await lock();
      if (!row) throw new Error("customer row missing after insert");
    }
    if (row.deleted_at) throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    if (existed) await tx.customer.update({ where: { id: row.id }, data: { phoneVerifiedAt: a.now } });
    return { id: row.id, name: row.name, existed };
  }

  /** Provider rate limit → 429; any other provider failure → 503. */
  private async checkCode(phone: string, code: string): Promise<boolean> {
    try {
      return await this.provider.check(phone, code);
    } catch (err) {
      this.logger.warn(`OTP check failed: ${err instanceof Error ? err.message : "unknown error"}`);
      if (err instanceof OtpProviderRateLimitedError) throw rateLimited();
      throw new ServiceUnavailableException();
    }
  }

  private async defaultLocale(orgId: string): Promise<string> {
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { defaultLocale: true } });
    return org.defaultLocale;
  }
}

function assertUsPhone(phone: string): void {
  if (!phone.startsWith("+1")) throw phoneError(US_ONLY);
  if (!NANP.test(phone)) throw phoneError(INVALID_US);
}

function phoneError(message: string): BadRequestException {
  return new BadRequestException({ code: "VALIDATION_FAILED", message, errors: [{ path: "phone", message }] });
}

function rateLimited(): HttpException {
  return new HttpException(
    { code: "RATE_LIMITED", message: "Too many attempts, try again later" },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
