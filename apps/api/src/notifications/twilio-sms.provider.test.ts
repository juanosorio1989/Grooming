import { afterEach, describe, expect, it, vi } from "vitest";
import { testEnv } from "../../test/support/test-env.js";
import {
  SmsInvalidRecipientError,
  SmsOptedOutError,
  SmsRejectedError,
  SmsUnavailableError,
} from "./sms-provider.js";
import { TwilioSmsProvider } from "./twilio-sms.provider.js";

const SID = "ACtest0000000000000000000000000000";
const TOKEN = "test-auth-token-not-real";
const MESSAGING = "MGtest0000000000000000000000000000";
const PHONE = "+13055550100";
const BODY = "Wagcast: Rex is ready for pickup.";
const CALLBACK = "https://api.example.test/webhooks/twilio/sms-status";

const env = testEnv({
  SMS_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: SID,
  TWILIO_AUTH_TOKEN: TOKEN,
  TWILIO_MESSAGING_SERVICE_SID: MESSAGING,
  API_PUBLIC_URL: "https://api.example.test",
});

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

function fakeFetch(status: number, body: unknown) {
  return vi.fn<FetchFn>(async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

function throwingFetch(err: unknown) {
  return vi.fn<FetchFn>(async () => {
    throw err;
  });
}

async function sendError(fetchFn: FetchFn): Promise<Error> {
  return (await new TwilioSmsProvider(env, fetchFn).send(PHONE, BODY, CALLBACK).catch((e: Error) => e)) as Error;
}

describe("TwilioSmsProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts form fields and basic auth to the Messages URL", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchFn = fakeFetch(201, { sid: "SM123" });
    await new TwilioSmsProvider(env, fetchFn).send(PHONE, BODY, CALLBACK);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(init.method).toBe("POST");
    const form = new URLSearchParams(String(init.body));
    expect(form.get("To")).toBe(PHONE);
    expect(form.get("Body")).toBe(BODY);
    expect(form.get("MessagingServiceSid")).toBe(MESSAGING);
    expect(form.get("StatusCallback")).toBe(CALLBACK);
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`);
    expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("omits StatusCallback when none is given", async () => {
    const fetchFn = fakeFetch(201, { sid: "SM123" });
    await new TwilioSmsProvider(env, fetchFn).send(PHONE, BODY, null);
    const form = new URLSearchParams(String(fetchFn.mock.calls[0]![1].body));
    expect(form.has("StatusCallback")).toBe(false);
    expect([...form.keys()]).toEqual(["To", "Body", "MessagingServiceSid"]);
  });

  it("returns sid", async () => {
    await expect(new TwilioSmsProvider(env, fakeFetch(201, { sid: "SMabc" })).send(PHONE, BODY, null)).resolves.toEqual({
      providerMessageId: "SMabc",
    });
  });

  it("a 2xx without a sid → SmsRejectedError (not retried: Twilio may have queued it)", async () => {
    const err = await sendError(fakeFetch(201, { status: "queued" }));
    expect(err).toBeInstanceOf(SmsRejectedError);
    expect(err.message).toBe("Twilio Messaging send failed: 201 (no sid)");
  });

  it("400 code 21610 → SmsOptedOutError", async () => {
    const err = await sendError(fakeFetch(400, { code: 21610, message: "Attempt to send to unsubscribed recipient" }));
    expect(err).toBeInstanceOf(SmsOptedOutError);
    expect(err.message).toBe("Twilio Messaging send failed: 400 (21610)");
  });

  it.each([21211, 21614, 21408])("400 code %i → SmsInvalidRecipientError", async (code) => {
    const err = await sendError(fakeFetch(400, { code, message: "detail" }));
    expect(err).toBeInstanceOf(SmsInvalidRecipientError);
    expect(err.message).toBe(`Twilio Messaging send failed: 400 (${code})`);
  });

  it("400 other code → SmsRejectedError", async () => {
    const err = await sendError(fakeFetch(400, { code: 21602, message: "Message body is required" }));
    expect(err).toBeInstanceOf(SmsRejectedError);
    expect(err.message).toBe("Twilio Messaging send failed: 400 (21602)");
  });

  it.each([
    [401, 20003],
    [403, 20003],
    [401, null],
  ])("%i (code %s, bad or rotated credentials) → SmsUnavailableError", async (status, code) => {
    const err = await sendError(fakeFetch(status, code === null ? { message: "detail" } : { code, message: "detail" }));
    expect(err).toBeInstanceOf(SmsUnavailableError);
    expect(err.message).toBe(code === null ? `Twilio Messaging send failed: ${status}` : `Twilio Messaging send failed: ${status} (${code})`);
  });

  it.each([404, 422])("%i without a known code → SmsRejectedError", async (status) => {
    const err = await sendError(fakeFetch(status, { message: "detail" }));
    expect(err).toBeInstanceOf(SmsRejectedError);
    expect(err.message).toBe(`Twilio Messaging send failed: ${status}`);
  });

  it("4xx with a non-JSON body → SmsRejectedError with only the status", async () => {
    const fetchFn = vi.fn<FetchFn>(async () => new Response("<html>bad</html>", { status: 400 }));
    const err = await sendError(fetchFn);
    expect(err).toBeInstanceOf(SmsRejectedError);
    expect(err.message).toBe("Twilio Messaging send failed: 400");
  });

  it("429 → SmsUnavailableError", async () => {
    const err = await sendError(fakeFetch(429, { code: 20429 }));
    expect(err).toBeInstanceOf(SmsUnavailableError);
    expect(err.message).toBe("Twilio Messaging send failed: 429 (20429)");
  });

  it.each([500, 503])("%i → SmsUnavailableError", async (status) => {
    const err = await sendError(fakeFetch(status, { message: "detail" }));
    expect(err).toBeInstanceOf(SmsUnavailableError);
    expect(err.message).toBe(`Twilio Messaging send failed: ${status}`);
  });

  it("network error → SmsUnavailableError", async () => {
    const err = await sendError(throwingFetch(new TypeError("fetch failed: secret-host-detail")));
    expect(err).toBeInstanceOf(SmsUnavailableError);
    expect(err.message).toBe("Twilio Messaging send failed: network");
  });

  it.each(["TimeoutError", "AbortError"])("timeout (%s) → SmsUnavailableError", async (name) => {
    const err = await sendError(throwingFetch(new DOMException("aborted", name)));
    expect(err).toBeInstanceOf(SmsUnavailableError);
    expect(err.message).toBe("Twilio Messaging send failed: timeout");
  });

  it("error messages never contain the number, the body or the token", async () => {
    const leaky = { code: 21211, message: `The 'To' number ${PHONE} is not valid: ${BODY} ${TOKEN}`, more_info: TOKEN };
    const errors = [
      await sendError(fakeFetch(400, leaky)),
      await sendError(fakeFetch(400, { ...leaky, code: 21610 })),
      await sendError(fakeFetch(400, { ...leaky, code: 99999 })),
      await sendError(fakeFetch(500, leaky)),
      await sendError(throwingFetch(new TypeError(`fetch failed ${PHONE} ${TOKEN}`))),
    ];
    for (const err of errors) {
      for (const secret of [PHONE, "3055550100", BODY, TOKEN, SID, MESSAGING, CALLBACK]) {
        expect(err.message).not.toContain(secret);
      }
      expect(err.cause).toBeUndefined();
    }
  });

  it.each(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID"] as const)(
    "constructor throws when %s is missing",
    (key) => {
      expect(() => new TwilioSmsProvider({ ...env, [key]: undefined }, fakeFetch(201, {}))).toThrow(
        "Twilio Messaging is not configured",
      );
    },
  );
});
