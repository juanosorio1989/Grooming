import type { Env } from "../config/env.js";
import {
  SmsInvalidRecipientError,
  SmsOptedOutError,
  SmsRejectedError,
  SmsUnavailableError,
  type SmsProvider,
  type SmsSendResult,
} from "./sms-provider.js";

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const BASE_URL = "https://api.twilio.com/2010-04-01/Accounts";
const TIMEOUT_MS = 10_000;
const LABEL = "Twilio Messaging send failed";
const OPTED_OUT_CODE = 21610;
const INVALID_RECIPIENT_CODES = new Set([21211, 21614, 21408]);

/**
 * Twilio Programmable Messaging over its REST API (no SDK), sending through a
 * Messaging Service. Error messages carry only the HTTP status and the Twilio
 * error code (or `network` / `timeout`): never the number, the body, the
 * response text or the auth token. Every request is aborted after 10 s.
 *
 * 429, 5xx, network error, timeout → `SmsUnavailableError` (retryable).
 * 401 and 403 (bad or rotated credentials, code 20003) → `SmsUnavailableError`
 * too, so a credential mistake backs off and retries instead of permanently
 * failing every queued message. Other 4xx: code 21610 → `SmsOptedOutError`; 21211, 21614, 21408 →
 * `SmsInvalidRecipientError`; anything else → `SmsRejectedError`.
 * A 2xx without a `sid` → `SmsRejectedError` (not retried, because Twilio may
 * already have queued the message).
 */
export class TwilioSmsProvider implements SmsProvider {
  readonly name = "twilio" as const;
  private readonly url: string;
  private readonly authorization: string;
  private readonly messagingServiceSid: string;

  constructor(
    env: Pick<Env, "TWILIO_ACCOUNT_SID" | "TWILIO_AUTH_TOKEN" | "TWILIO_MESSAGING_SERVICE_SID">,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_MESSAGING_SERVICE_SID: service } = env;
    if (!sid || !token || !service) throw new Error("Twilio Messaging is not configured");
    this.url = `${BASE_URL}/${encodeURIComponent(sid)}/Messages.json`;
    this.authorization = `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`;
    this.messagingServiceSid = service;
  }

  async send(to: string, body: string, statusCallbackUrl: string | null): Promise<SmsSendResult> {
    const form: Record<string, string> = { To: to, Body: body, MessagingServiceSid: this.messagingServiceSid };
    if (statusCallbackUrl) form.StatusCallback = statusCallbackUrl;

    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { Authorization: this.authorization, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      // The cause text is dropped on purpose: it may echo the host or request.
      throw new SmsUnavailableError(`${LABEL}: ${isAbort(err) ? "timeout" : "network"}`);
    }

    const json = await readJson(res);
    if (res.ok) {
      const sid = json?.sid;
      if (typeof sid === "string" && sid.length > 0) return { providerMessageId: sid };
      throw new SmsRejectedError(`${LABEL}: ${res.status} (no sid)`);
    }

    const code = typeof json?.code === "number" && Number.isInteger(json.code) ? json.code : null;
    const message = code === null ? `${LABEL}: ${res.status}` : `${LABEL}: ${res.status} (${code})`;
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
      throw new SmsUnavailableError(message);
    }
    if (res.status >= 400 && res.status < 500) {
      if (code === OPTED_OUT_CODE) throw new SmsOptedOutError(message);
      if (code !== null && INVALID_RECIPIENT_CODES.has(code)) throw new SmsInvalidRecipientError(message);
      throw new SmsRejectedError(message);
    }
    // 1xx/3xx: unexpected for this endpoint; treat as transient.
    throw new SmsUnavailableError(message);
  }
}

/** The parsed JSON object, or null when the body is empty, not JSON or not an object. */
async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}
