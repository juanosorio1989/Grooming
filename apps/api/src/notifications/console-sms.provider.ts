import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { SmsProvider, SmsSendResult } from "./sms-provider.js";

/**
 * DEV ONLY (`loadEnv` refuses it in production): sends nothing and logs one
 * line with the last two digits of the number and the body length. It never
 * logs the full number or the body.
 */
export class ConsoleSmsProvider implements SmsProvider {
  readonly name = "console" as const;
  private readonly logger = new Logger(ConsoleSmsProvider.name);

  /** The status callback is ignored: nothing is sent, so no status will follow. */
  async send(to: string, body: string): Promise<SmsSendResult> {
    this.logger.log(`SMS to ***${to.slice(-2)}: ${body.length} chars`);
    return { providerMessageId: `console-${randomUUID()}` };
  }
}
