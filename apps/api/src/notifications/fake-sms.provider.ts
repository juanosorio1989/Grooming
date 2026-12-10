import type { SmsProvider, SmsSendResult } from "./sms-provider.js";

export interface FakeSentSms {
  to: string;
  body: string;
  statusCallbackUrl: string | null;
}

/**
 * TEST ONLY (`loadEnv` allows `SMS_PROVIDER=fake` only with `NODE_ENV=test`):
 * sends nothing and records each send in `sent`. Integration tests get the
 * instance with `app.get<FakeSmsProvider>(SMS_PROVIDER)`.
 */
export class FakeSmsProvider implements SmsProvider {
  readonly name = "fake" as const;
  readonly sent: FakeSentSms[] = [];
  private counter = 0;
  private nextError: Error | null = null;

  async send(to: string, body: string, statusCallbackUrl: string | null): Promise<SmsSendResult> {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
    this.sent.push({ to, body, statusCallbackUrl });
    this.counter += 1;
    return { providerMessageId: `fake-${this.counter}` };
  }

  /** The next `send` throws `error` (and records nothing); later sends succeed again. */
  failNext(error: Error): void {
    this.nextError = error;
  }

  /** Clears `sent`, the id counter and any pending `failNext`. */
  reset(): void {
    this.sent.length = 0;
    this.counter = 0;
    this.nextError = null;
  }
}
