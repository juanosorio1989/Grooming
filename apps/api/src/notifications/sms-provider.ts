/** Nest injection token for the active `SmsProvider` (chosen by `env.SMS_PROVIDER` in `NotificationsModule`). */
export const SMS_PROVIDER = Symbol("SMS_PROVIDER");

export interface SmsSendResult {
  /** The provider's id for the message (Twilio `SM...` sid); status callbacks refer to it. */
  providerMessageId: string;
}

/**
 * Sends one transactional SMS. Implementations must never put the phone
 * number, the message body or provider credentials in logs or error messages.
 */
export interface SmsProvider {
  readonly name: "twilio" | "console" | "fake";
  /**
   * Sends `body` to `to` (E.164). `statusCallbackUrl` (or null) receives
   * delivery status updates. Throws `SmsOptedOutError`,
   * `SmsInvalidRecipientError`, `SmsRejectedError` (all final) or
   * `SmsUnavailableError` (retryable); any other error is treated as unavailable.
   */
  send(to: string, body: string, statusCallbackUrl: string | null): Promise<SmsSendResult>;
}

/** Base for typed send failures. Messages carry only an HTTP status, a Twilio code or `network`/`timeout`. */
export abstract class SmsProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The recipient replied STOP (Twilio 21610). Final: do not retry. */
export class SmsOptedOutError extends SmsProviderError {}

/** The number cannot receive this SMS (Twilio 21211, 21614, 21408). Final: do not retry. */
export class SmsInvalidRecipientError extends SmsProviderError {}

/**
 * The provider cannot take the message right now (401/403 credentials, 429, 5xx, network error, timeout). Retryable.
 * A timeout or network error after Twilio already accepted the message is retried too, so it can
 * cause one duplicate SMS (ruling R12: a duplicate costs cents; a missed message is worse).
 */
export class SmsUnavailableError extends SmsProviderError {}

/** The provider refused the request for another reason (any other 4xx). Final: do not retry. */
export class SmsRejectedError extends SmsProviderError {}
