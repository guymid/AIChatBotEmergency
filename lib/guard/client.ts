import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";

/**
 * Identify the caller for rate limits and budgets without storing their IP:
 * a salted SHA-256 of the address (salt kept in the DB, so keys survive restarts).
 *
 * The address comes from the proxy headers (x-real-ip, then the first
 * x-forwarded-for entry). Deploy behind a proxy that sets them (Vercel, nginx,
 * Cloudflare…): a client talking to Node directly could forge them, which is
 * why the global daily cost cap exists as a backstop.
 */
let salt: string | null = null;

function getSalt(): string {
  if (salt) return salt;
  if (process.env.IP_HASH_SALT) return (salt = process.env.IP_HASH_SALT);
  const db = getDb();
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'ip_salt'").get() as { value: string } | undefined;
  if (row) return (salt = row.value);
  const fresh = randomBytes(16).toString("hex");
  db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('ip_salt', ?)").run(fresh);
  return (salt = (db.prepare("SELECT value FROM app_settings WHERE key = 'ip_salt'").get() as { value: string }).value);
}

export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip")?.trim();
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return real || fwd || "local";
}

export function clientKey(req: Request): string {
  return createHash("sha256").update(`${getSalt()}:${clientIp(req)}`).digest("hex").slice(0, 16);
}
