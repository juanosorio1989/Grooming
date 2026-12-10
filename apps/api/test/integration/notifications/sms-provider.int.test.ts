import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIntegrationApp } from "../app.js";
import { FakeSmsProvider } from "../../../src/notifications/fake-sms.provider.js";
import { SMS_PROVIDER, type SmsProvider } from "../../../src/notifications/sms-provider.js";

describe("NotificationsModule wiring", () => {
  let ctx: Awaited<ReturnType<typeof createIntegrationApp>>;
  beforeAll(async () => {
    ctx = await createIntegrationApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it("SMS_PROVIDER resolves to the fake provider in tests, reachable with app.get", async () => {
    const sms = ctx.app.get<SmsProvider>(SMS_PROVIDER);
    expect(sms).toBeInstanceOf(FakeSmsProvider);
    expect(sms.name).toBe("fake");
    const fake = sms as FakeSmsProvider;
    fake.reset();
    await sms.send("+13055550100", "hello", null);
    expect(fake.sent).toHaveLength(1);
    fake.reset();
  });
});
