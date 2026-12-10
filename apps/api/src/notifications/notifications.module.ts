import { Module } from "@nestjs/common";
import { ENV, type Env } from "../config/env.js";
import { MailModule } from "../mail/mail.module.js";
import { ConsoleSmsProvider } from "./console-sms.provider.js";
import { FakeSmsProvider } from "./fake-sms.provider.js";
import { SMS_PROVIDER, type SmsProvider } from "./sms-provider.js";
import { TwilioSmsProvider } from "./twilio-sms.provider.js";

/** `loadEnv` already refuses `console`/`fake` in production, `fake` outside tests, and a half-configured Twilio. */
function smsProviderFactory(env: Env): SmsProvider {
  switch (env.SMS_PROVIDER) {
    case "twilio":
      return new TwilioSmsProvider(env);
    case "console":
      return new ConsoleSmsProvider();
    case "fake":
      return new FakeSmsProvider();
  }
}

/** Notification SMS (and the email channel through `MailModule`). Exports `SMS_PROVIDER`. */
@Module({
  imports: [MailModule],
  providers: [{ provide: SMS_PROVIDER, inject: [ENV], useFactory: smsProviderFactory }],
  exports: [SMS_PROVIDER],
})
export class NotificationsModule {}
