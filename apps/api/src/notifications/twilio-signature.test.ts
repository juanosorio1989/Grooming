import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { twilioSignature, verifyTwilioSignature } from "./twilio-signature.js";

// Twilio's documented example (https://www.twilio.com/docs/usage/security, "Validating signatures").
const URL = "https://example.com/myapp.php?foo=1&bar=2";
const TOKEN = "12345";
const PARAMS = { CallSid: "CA1234567890ABCDE", Caller: "+14158675310", Digits: "1234", From: "+14158675310", To: "+18005551212" };
const DOCUMENTED = "L/OH5YylLD5NRKLltdqwSvS0BnU=";

describe("twilioSignature", () => {
  it("gives Twilio's documented signature", () => {
    expect(twilioSignature(TOKEN, URL, PARAMS)).toBe(DOCUMENTED);
  });

  it("sorts keys by code unit, not insertion order", () => {
    const reversed = Object.fromEntries(Object.entries(PARAMS).reverse());
    expect(twilioSignature(TOKEN, URL, reversed)).toBe(DOCUMENTED);
    // Independent check of the byte layout: url + key + value, keys sorted.
    const data = "https://x.test/a" + "Bb" + "a1";
    expect(twilioSignature("t", "https://x.test/a", { a: "1", B: "b" })).toBe(createHmac("sha1", "t").update(data).digest("base64"));
  });
});

describe("verifyTwilioSignature", () => {
  it("accepts the documented signature", () => {
    expect(verifyTwilioSignature(TOKEN, URL, PARAMS, DOCUMENTED)).toBe(true);
  });

  it("rejects another token", () => {
    expect(verifyTwilioSignature("54321", URL, PARAMS, DOCUMENTED)).toBe(false);
  });

  it("rejects a changed param, an added param and another URL", () => {
    expect(verifyTwilioSignature(TOKEN, URL, { ...PARAMS, Digits: "1235" }, DOCUMENTED)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL, { ...PARAMS, Extra: "" }, DOCUMENTED)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, "https://example.com/myapp.php", PARAMS, DOCUMENTED)).toBe(false);
  });

  it("rejects a missing, empty or malformed signature without throwing", () => {
    expect(verifyTwilioSignature(TOKEN, URL, PARAMS, undefined)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL, PARAMS, "")).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL, PARAMS, "short")).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL, PARAMS, `${DOCUMENTED}x`)).toBe(false);
  });

  it("rejects an empty token", () => {
    expect(verifyTwilioSignature("", URL, PARAMS, twilioSignature("", URL, PARAMS))).toBe(false);
  });
});
