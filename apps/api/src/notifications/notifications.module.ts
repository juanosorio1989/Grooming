import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { ENV, type Env } from "../config/env.js";
import { MailModule } from "../mail/mail.module.js";
import { TrackingModule } from "../tracking/tracking.module.js";
import { ConsentService } from "./consent.service.js";
import { ConsoleSmsProvider } from "./console-sms.provider.js";
import { DispatcherWorker } from "./dispatcher.worker.js";
import { FakeSmsProvider } from "./fake-sms.provider.js";
import { ReminderWorker } from "./reminder.worker.js";
import { SenderWorker } from "./sender.worker.js";
import { SMS_PROVIDER, type SmsProvider } from "./sms-provider.js";
import { TwilioSmsProvider } from "./twilio-sms.provider.js";
import { TwilioWebhooksController } from "./twilio-webhooks.controller.js";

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

/**
 * Notification SMS (and the email channel through `MailModule`). Exports `SMS_PROVIDER` and
 * `ConsentService`; runs `DispatcherWorker` (outbox → notification_log), `ReminderWorker`
 * (BOOKED appointments → reminder rows) and `SenderWorker` (notification_log → SMS / email);
 * serves the public Twilio webhooks (`TwilioWebhooksController`: inbound STOP/START, status).
 * Imports mail, audit and tracking (for `TrackingLinkService`; tracking → media → pets → auth
 * never import this module), so the customers, booking and visits modules can import it without
 * a cycle; keep it that way (the workers import only event constants and pure helpers from those
 * folders).
 */
@Module({
  imports: [MailModule, AuditModule, TrackingModule],
  controllers: [TwilioWebhooksController],
  providers: [{ provide: SMS_PROVIDER, inject: [ENV], useFactory: smsProviderFactory }, ConsentService, DispatcherWorker, SenderWorker, ReminderWorker],
  exports: [SMS_PROVIDER, ConsentService],
})
export class NotificationsModule {}
