import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleSmsProvider } from "./console-sms.provider.js";
import { FakeSmsProvider } from "./fake-sms.provider.js";
import { SmsOptedOutError, type SmsProvider } from "./sms-provider.js";

describe("FakeSmsProvider", () => {
  it("records sends and returns fake-<n> ids", async () => {
    const fake = new FakeSmsProvider();
    await expect(fake.send("+13055550100", "one", "https://cb")).resolves.toEqual({ providerMessageId: "fake-1" });
    await expect(fake.send("+13055550101", "two", null)).resolves.toEqual({ providerMessageId: "fake-2" });
    expect(fake.sent).toEqual([
      { to: "+13055550100", body: "one", statusCallbackUrl: "https://cb" },
      { to: "+13055550101", body: "two", statusCallbackUrl: null },
    ]);
  });

  it("failNext makes only the next send throw, without recording it", async () => {
    const fake = new FakeSmsProvider();
    fake.failNext(new SmsOptedOutError("Twilio Messaging send failed: 400 (21610)"));
    await expect(fake.send("+13055550100", "x", null)).rejects.toBeInstanceOf(SmsOptedOutError);
    expect(fake.sent).toEqual([]);
    await expect(fake.send("+13055550100", "x", null)).resolves.toEqual({ providerMessageId: "fake-1" });
  });

  it("reset clears sends, the counter and a pending failure", async () => {
    const fake = new FakeSmsProvider();
    await fake.send("+13055550100", "x", null);
    fake.failNext(new Error("boom"));
    fake.reset();
    expect(fake.sent).toEqual([]);
    await expect(fake.send("+13055550100", "x", null)).resolves.toEqual({ providerMessageId: "fake-1" });
  });
});

describe("ConsoleSmsProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs only the last two digits and the body length, never the number or the body", async () => {
    const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const body = "Wagcast: Rex is ready for pickup.";
    const provider: SmsProvider = new ConsoleSmsProvider();
    const result = await provider.send("+13055550142", body, "https://cb");
    expect(result.providerMessageId).toMatch(/^console-[0-9a-f-]{36}$/);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(line).toBe(`SMS to ***42: ${body.length} chars`);
    expect(line).not.toContain("3055550142");
    expect(line).not.toContain("Rex");
  });
});
