import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio's `X-Twilio-Signature` for a form-encoded POST: base64 HMAC-SHA1 (key = auth token) of
 * `url` followed by every POST param's key and value, keys in sorted (code unit) order.
 * https://www.twilio.com/docs/usage/security
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key]!;
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/** Constant-time check of `signature` (the header value) against `twilioSignature`. False for a missing signature or an empty token. */
export function verifyTwilioSignature(authToken: string, url: string, params: Record<string, string>, signature: string | undefined): boolean {
  if (!authToken || !signature) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params), "utf8");
  const given = Buffer.from(signature, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
