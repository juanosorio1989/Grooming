import { describe, expect, it } from "vitest";
import { inboundKeyword } from "./twilio-webhooks.controller.js";

describe("inboundKeyword (fallback when Twilio sends no OptOutType)", () => {
  it("every opt-out keyword, any case, trimmed", () => {
    for (const w of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE", "ALTO", "PARAR", "CANCELAR"]) {
      expect(inboundKeyword({ Body: ` ${w.toLowerCase()} ` })).toBe("stop");
    }
  });

  it("opt-in keywords; anything else is null; OptOutType wins", () => {
    for (const w of ["START", "UNSTOP", "YES"]) expect(inboundKeyword({ Body: w })).toBe("start");
    expect(inboundKeyword({ Body: "HELP" })).toBeNull();
    expect(inboundKeyword({ Body: "stop please" })).toBeNull();
    expect(inboundKeyword({ Body: "START", OptOutType: "STOP" })).toBe("stop");
  });
});
