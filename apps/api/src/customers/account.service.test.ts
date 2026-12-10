import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { AccountService } from "./account.service.js";

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("boom", { code, clientVersion: "6", ...(meta ? { meta } : {}) });

/** Ruling R24: `DELETE /me` retries its transaction once when Postgres aborts it (deadlock or serialization failure). */
describe("AccountService.delete transaction retry", () => {
  const claims = { sub: "c1" } as never;
  const make = ($transaction: (...a: unknown[]) => Promise<unknown>) =>
    new AccountService(
      { $transaction } as never,
      { getOrgId: async () => "org" } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

  it.each([
    ["40P01 (deadlock)", known("P2010", { code: "40P01" })],
    ["40001 (serialization)", known("P2010", { code: "40001" })],
  ])("retries once after %s", async (_label, err) => {
    const tx = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce(undefined);
    await expect(make(tx).delete(claims, null)).resolves.toBeUndefined();
    expect(tx).toHaveBeenCalledTimes(2);
  });

  it("a second conflict is thrown (answered 409 CONFLICT by the problem filter)", async () => {
    const err = known("P2010", { code: "40P01" });
    const tx = vi.fn().mockRejectedValue(err);
    await expect(make(tx).delete(claims, null)).rejects.toBe(err);
    expect(tx).toHaveBeenCalledTimes(2);
  });

  it("any other error is not retried", async () => {
    const boom = new Error("connection reset");
    const tx = vi.fn().mockRejectedValue(boom);
    await expect(make(tx).delete(claims, null)).rejects.toBe(boom);
    expect(tx).toHaveBeenCalledTimes(1);
  });
});
