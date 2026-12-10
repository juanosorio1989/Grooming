import { Controller, ForbiddenException, Header, HttpCode, Inject, InternalServerErrorException, Logger, Post, Req } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import type { Request } from "express";
import { Public } from "../auth/decorators.js";
import { ENV, type Env } from "../config/env.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RateLimitService } from "../rate-limit/rate-limit.service.js";
import { ConsentService } from "./consent.service.js";
import { verifyTwilioSignature } from "./twilio-signature.js";

/**
 * Per IP and per route (ruling R16): separate buckets, so a burst of status callbacks can never
 * turn an inbound STOP into a 429. Runs before the signature check, so `TRUST_PROXY` must be right.
 */
const TWILIO_PER_IP: Record<"inbound" | "status", [limit: number, windowSec: number]> = { inbound: [120, 60], status: [600, 60] };

const OPT_OUT = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE", "ALTO", "PARAR", "CANCELAR"]);
const OPT_IN = new Set(["START", "UNSTOP", "YES"]);
const E164 = /^\+[1-9]\d{6,14}$/;
const ERROR_CODE = /^\d{1,10}$/;

type Keyword = "stop" | "start" | null;

/** `OptOutType` when present (Twilio Advanced Opt-Out), else the trimmed, upper-cased body. */
export function inboundKeyword(params: Record<string, string>): Keyword {
  const word = (params.OptOutType ?? params.Body ?? "").trim().toUpperCase();
  if (OPT_OUT.has(word)) return "stop";
  if (OPT_IN.has(word)) return "start";
  return null;
}

/**
 * Public Twilio webhooks. Every request is checked against `X-Twilio-Signature` for
 * `${API_PUBLIC_URL}/v1/webhooks/twilio/<route>` with `TWILIO_AUTH_TOKEN`; a missing or bad
 * signature, or a server without both settings, gets 403 and nothing changes. Rate limited per
 * IP and route (inbound 120/min, key `twilio:ip:inbound:<hash>`; status 600/min, key
 * `twilio:ip:status:<hash>`). Logs never carry `From`, `To`, `Body`, the signature, or
 * error causes (they can hold the phone).
 */
@ApiExcludeController()
@Controller("webhooks/twilio")
export class TwilioWebhooksController {
  private readonly logger = new Logger(TwilioWebhooksController.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly consent: ConsentService,
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
  ) {}

  /** Inbound SMS to the Messaging Service: STOP / START keywords change consent for the phone in every organization. */
  @Public()
  @Post("inbound")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  async inbound(@Req() req: Request): Promise<string> {
    const params = await this.verified(req, "inbound");
    const keyword = inboundKeyword(params);
    const from = params.From ?? "";
    if (keyword && E164.test(from)) {
      const now = new Date();
      try {
        const changed = keyword === "stop" ? await this.consent.applyStop(from, now) : await this.consent.applyStart(from, now);
        this.logger.log(`inbound ${keyword}: ${changed} customer(s) changed`);
      } catch (err) {
        // Only the class name: the causes may contain the phone.
        this.logger.error(`inbound ${keyword} failed: ${err instanceof Error ? err.name : "unknown"}`);
        throw new InternalServerErrorException("Inbound webhook failed");
      }
    }
    // Twilio Advanced Opt-Out sends the STOP / START / HELP replies itself.
    return "<Response/>";
  }

  /**
   * Message status callback (set per message by the sender). Finds the row by `MessageSid`:
   * `delivered` moves SENT or FAILED to DELIVERED; `undelivered` / `failed` move SENT to FAILED
   * with `error` = `ErrorCode` (else the status). DELIVERED never moves back; QUEUED (the sender
   * owns it) and SKIPPED rows are left alone; other statuses and unknown sids are ignored.
   */
  @Public()
  @Post("status")
  @HttpCode(204)
  async status(@Req() req: Request): Promise<void> {
    const params = await this.verified(req, "status");
    const sid = params.MessageSid;
    const status = params.MessageStatus;
    if (!sid) return;
    try {
      if (status === "delivered") {
        await this.prisma.notificationLog.updateMany({
          where: { providerMessageId: sid, status: { in: ["SENT", "FAILED"] } },
          data: { status: "DELIVERED", error: null },
        });
      } else if (status === "undelivered" || status === "failed") {
        const code = params.ErrorCode;
        await this.prisma.notificationLog.updateMany({
          where: { providerMessageId: sid, status: "SENT" },
          data: { status: "FAILED", error: code && ERROR_CODE.test(code) ? code : status },
        });
      }
    } catch (err) {
      this.logger.error(`status callback failed: ${err instanceof Error ? err.name : "unknown"}`);
      throw new InternalServerErrorException("Status webhook failed");
    }
  }

  /**
   * Rate limit, then the signature over the POST params exactly as parsed (`extended: false`, see
   * `configureApp`). A repeated key (an array value) cannot be verified and is refused.
   */
  private async verified(req: Request, route: "inbound" | "status"): Promise<Record<string, string>> {
    await this.rateLimit.enforce(`twilio:ip:${route}:${this.rateLimit.hashKeyPart(req.ip ?? "unknown")}`, ...TWILIO_PER_IP[route]);
    const base = this.env.API_PUBLIC_URL;
    const token = this.env.TWILIO_AUTH_TOKEN;
    const body: unknown = req.body ?? {};
    if (!base || !token || typeof body !== "object" || body === null || Array.isArray(body)) throw new ForbiddenException();
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) {
      if (typeof v !== "string") throw new ForbiddenException();
      params[k] = v;
    }
    const signature = req.header("x-twilio-signature");
    if (!verifyTwilioSignature(token, `${base}/v1/webhooks/twilio/${route}`, params, signature)) throw new ForbiddenException();
    return params;
  }
}
