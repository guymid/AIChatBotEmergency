import { getDb } from "@/lib/db";
import type { Area } from "./area";

/**
 * Session-start check: live items (GDACS alerts, ReliefWeb reports) already in
 * the knowledge base that concern the visitor's area: in their country, or for
 * GDACS events, within NEAR_KM of their approximate position. No model calls and
 * no external requests: the feeds are refreshed on their own schedule.
 */
const NEAR_KM = Number(process.env.GEO_NEAR_KM) || 1000;

export type AreaAlert = {
  title: string;
  url: string;
  source: string;
  level: "Red" | "Orange" | "Green" | null;
  hazard: string | null;
  publishedAt: string | null;
  inCountry: boolean;
  distanceKm: number | null;
};

// Feed spellings that differ from the English (CLDR) country names.
const ALIASES: Record<string, string[]> = {
  US: ["United States", "USA"],
  GB: ["United Kingdom", "UK"],
  RU: ["Russia", "Russian Federation"],
  VN: ["Vietnam", "Viet Nam"],
  KR: ["South Korea", "Korea, Republic of", "Republic of Korea"],
  KP: ["North Korea", "Democratic People's Republic of Korea"],
  IR: ["Iran"],
  SY: ["Syria", "Syrian Arab Republic"],
  TZ: ["Tanzania"],
  CD: ["Democratic Republic of the Congo", "DR Congo", "Congo, The Democratic Republic"],
  CG: ["Congo"],
  BO: ["Bolivia"],
  VE: ["Venezuela"],
  LA: ["Laos", "Lao"],
  MM: ["Myanmar", "Burma"],
  CZ: ["Czechia", "Czech Republic"],
  TR: ["Türkiye", "Turkey"],
  CI: ["Côte d'Ivoire", "Ivory Coast"],
  PS: ["Palestine", "occupied Palestinian territory"],
  MK: ["North Macedonia"],
  MD: ["Moldova"],
};

export function countryNames(a: Area): string[] {
  return [...new Set([a.country, a.country.replace(/^The /, ""), ...(ALIASES[a.countryCode] ?? [])])];
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return Math.round(6371 * 2 * Math.asin(Math.sqrt(a)));
}

export function areaAlerts(area: Area, limit = 8): AreaAlert[] {
  const rows = getDb()
    .prepare(
      `SELECT d.title, d.url, d.source, d.region, d.hazard_type, d.published_at,
              (SELECT c.content FROM chunks c WHERE c.document_id = d.id ORDER BY c.chunk_index LIMIT 1) AS content
       FROM documents d
       WHERE d.expires_at IS NOT NULL AND d.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
         AND d.superseded_at IS NULL AND d.source IN ('gdacs','reliefweb')`,
    )
    .all() as { title: string; url: string; source: string; region: string | null; hazard_type: string | null; published_at: string | null; content: string | null }[];

  const names = countryNames(area).map((n) => n.toLowerCase());
  const out: AreaAlert[] = [];
  for (const r of rows) {
    const hay = `${r.region ?? ""} | ${r.title}`.toLowerCase();
    const inCountry = names.some((n) => hay.includes(n));
    let distanceKm: number | null = null;
    const m = r.content?.match(/Location: lat (-?\d+(?:\.\d+)?), lon (-?\d+(?:\.\d+)?)/);
    if (m && area.lat !== null && area.lon !== null) distanceKm = haversineKm(area.lat, area.lon, Number(m[1]), Number(m[2]));
    if (!inCountry && !(distanceKm !== null && distanceKm <= NEAR_KM)) continue;
    const level = (r.title.match(/\b(Red|Orange|Green)\b/)?.[1] ?? null) as AreaAlert["level"];
    out.push({ title: r.title, url: r.url, source: r.source, level, hazard: r.hazard_type, publishedAt: r.published_at, inCountry, distanceKm });
  }
  const rank = (a: AreaAlert) => (a.level === "Red" ? 0 : a.level === "Orange" ? 1 : a.level === "Green" ? 2 : 3);
  return out
    .sort((a, b) => rank(a) - rank(b) || (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9) || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
    .slice(0, limit);
}

/** Short text for the agent's prompts: what the live feeds currently hold for the area. */
export function areaAlertsSummary(area: Area): string {
  const alerts = areaAlerts(area, 5);
  if (!alerts.length) return `No active GDACS alerts or recent ReliefWeb reports for ${area.country} or within ${NEAR_KM} km in the knowledge base.`;
  return alerts
    .map((a) => `- ${a.title} (${a.source}${a.publishedAt ? `, published ${a.publishedAt.slice(0, 10)}` : ""}${a.distanceKm !== null && !a.inCountry ? `, ~${a.distanceKm} km away` : ""})`)
    .join("\n");
}
