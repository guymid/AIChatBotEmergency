import fs from "node:fs";
import path from "node:path";
import maxmind, { type CityResponse, type Reader } from "maxmind";
import { clientIp } from "@/lib/guard/client";
import { emergencyNumbersFor, type EmergencyNumbers } from "./emergency";

/**
 * The visitor's general area, used to adapt checks and answers.
 *
 * Detection, in order (the IP is never sent to a third party and never stored):
 *  1. geo headers set by the hosting proxy (Vercel, Cloudflare, CloudFront);
 *  2. the offline DB-IP City Lite database (data/geo/, `npm run geo:download`; CC BY 4.0);
 *  3. nothing: local/private addresses have no location (GEO_DEV_IP simulates one in development).
 * Coordinates are rounded to 0.1° (~10 km): a general area, not a position.
 * The visitor can change or switch off the area in the UI; their choice is sent with each message.
 */
export type Area = {
  countryCode: string;
  country: string;
  region: string | null;
  city: string | null;
  lat: number | null;
  lon: number | null;
  source: "proxy" | "ip" | "user";
};

export type AreaInfo = { area: Area | null; emergency: EmergencyNumbers | null; reason?: string };

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
export const countryName = (code: string) => {
  try {
    return regionNames.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
};

const round = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

/** One-line description for prompts and the UI. */
export function describeArea(a: Area): string {
  const place = [a.city, a.region].filter(Boolean).join(", ");
  return place ? `${place}, ${a.country}` : a.country;
}

// ── Offline database ─────────────────────────────────────────────────────────
export const geoDbPath = () => path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.GEO_DB_PATH || "data/geo/dbip-city-lite.mmdb");
const g = globalThis as unknown as { __geoReader?: Promise<Reader<CityResponse> | null> };

function reader(): Promise<Reader<CityResponse> | null> {
  g.__geoReader ??= (async () => {
    const file = geoDbPath();
    if (!fs.existsSync(file)) {
      console.warn(`[geo] no IP database at ${file}: run \`npm run geo:download\` to enable area detection`);
      return null;
    }
    return maxmind.open<CityResponse>(file, { watchForUpdates: false });
  })().catch((e) => {
    console.warn(`[geo] could not open the IP database: ${(e as Error).message}`);
    return null;
  });
  return g.__geoReader;
}

export const geoDbAvailable = () => fs.existsSync(geoDbPath());

const PRIVATE = /^(local|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(127|10|192\.168)\.)/i;

export async function lookupIp(ip: string): Promise<Area | null> {
  if (!ip || PRIVATE.test(ip) || !maxmind.validate(ip)) return null;
  const r = (await reader())?.get(ip);
  const code = r?.country?.iso_code;
  if (!code) return null;
  return {
    countryCode: code,
    // Standard English name ("Netherlands", not DB-IP's "The Netherlands"): it is what the feeds use.
    country: countryName(code),
    region: r.subdivisions?.[0]?.names?.en ?? null,
    city: r.city?.names?.en ?? null,
    lat: round(r.location?.latitude),
    lon: round(r.location?.longitude),
    source: "ip",
  };
}

function fromProxyHeaders(h: Headers): Area | null {
  const code = (h.get("x-vercel-ip-country") || h.get("cf-ipcountry") || h.get("cloudfront-viewer-country") || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
  const dec = (v: string | null) => {
    try {
      return v ? decodeURIComponent(v) : null;
    } catch {
      return v;
    }
  };
  const lat = Number(h.get("x-vercel-ip-latitude") ?? h.get("cf-iplatitude") ?? NaN);
  const lon = Number(h.get("x-vercel-ip-longitude") ?? h.get("cf-iplongitude") ?? NaN);
  return {
    countryCode: code,
    country: countryName(code),
    region: dec(h.get("x-vercel-ip-country-region") ?? h.get("cf-region")),
    city: dec(h.get("x-vercel-ip-city") ?? h.get("cf-ipcity")),
    lat: round(lat),
    lon: round(lon),
    source: "proxy",
  };
}

/** The visitor's area from the request (no user choice applied). */
export async function areaFromRequest(req: Request): Promise<AreaInfo> {
  if (process.env.GEO_DISABLED === "true") return { area: null, emergency: null, reason: "area detection is switched off (GEO_DISABLED)" };
  const proxied = fromProxyHeaders(req.headers);
  if (proxied) return { area: proxied, emergency: emergencyNumbersFor(proxied.countryCode) };
  let ip = clientIp(req);
  if (PRIVATE.test(ip) && process.env.GEO_DEV_IP) ip = process.env.GEO_DEV_IP; // development only
  if (PRIVATE.test(ip)) return { area: null, emergency: null, reason: "local connection: no public IP to locate" };
  if (!(await reader())) return { area: null, emergency: null, reason: "no IP database installed (npm run geo:download)" };
  const area = await lookupIp(ip);
  return area ? { area, emergency: emergencyNumbersFor(area.countryCode) } : { area: null, emergency: null, reason: "IP address not in the database" };
}

/** An area the visitor chose (or confirmed) in the UI, as sent by the client. */
export function userArea(input: { countryCode: string; region?: string | null; city?: string | null; lat?: number | null; lon?: number | null; source?: string }): Area {
  const code = input.countryCode.toUpperCase();
  const clean = (s?: string | null) => (s ? s.replace(/[^\p{L}\p{N} .,'()-]/gu, "").slice(0, 80) || null : null);
  return {
    countryCode: code,
    country: countryName(code),
    region: clean(input.region),
    city: clean(input.city),
    lat: round(input.lat),
    lon: round(input.lon),
    source: input.source === "ip" || input.source === "proxy" ? input.source : "user",
  };
}
