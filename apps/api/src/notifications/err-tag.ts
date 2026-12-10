/**
 * A log-safe tag for an error: its `name`, plus Prisma's `code` (e.g. `P2002`) or the Postgres
 * SQLSTATE in `meta.code` when present. Never the message or the stack, which can carry a phone,
 * an email or query values.
 */
export function errTag(err: unknown): string {
  if (typeof err !== "object" || err === null) return "unknown";
  const e = err as { name?: unknown; code?: unknown; meta?: { code?: unknown } };
  const name = typeof e.name === "string" && e.name !== "" ? e.name : "Error";
  const code = typeof e.code === "string" ? e.code : undefined;
  const sql = typeof e.meta?.code === "string" ? e.meta.code : undefined;
  return [name, code, sql].filter((x): x is string => x !== undefined).join(" ");
}
