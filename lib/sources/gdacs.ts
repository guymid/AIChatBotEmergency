import type { IngestDoc, Origin } from "@/lib/rag/ingest";
import { fetchAllowed, hoursFromNow } from "./http";

/** GDACS (Global Disaster Alert and Coordination System) — global, near-real-time. */
const API = "https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH";

const EVENT_TYPES: Record<string, string> = {
  EQ: "earthquake",
  TC: "cyclone",
  FL: "flood",
  VO: "volcano",
  DR: "drought",
  WF: "wildfire",
};
// Note: adding an unsupported type (e.g. "TS") to `eventlist` makes GDACS return nothing.

type GdacsFeature = {
  geometry?: { coordinates?: number[] };
  properties: {
    eventtype: string;
    eventid: number;
    episodeid?: number;
    name: string;
    description?: string;
    htmldescription?: string;
    alertlevel: string;
    episodealertlevel?: string;
    iscurrent?: string;
    country?: string;
    fromdate?: string;
    todate?: string;
    datemodified?: string;
    affectedcountries?: { countryname?: string }[];
    severitydata?: { severitytext?: string };
    url?: { report?: string };
  };
};

export type GdacsQuery = {
  /** Days back from today. */
  days?: number;
  alertLevels?: ("Green" | "Orange" | "Red")[];
  eventTypes?: (keyof typeof EVENT_TYPES)[];
  country?: string;
  origin?: Origin;
};

export function gdacsQueryUrl(q: GdacsQuery = {}): string {
  const from = new Date(Date.now() - (q.days ?? 14) * 86_400_000).toISOString().slice(0, 10);
  const params = new URLSearchParams({
    eventlist: (q.eventTypes ?? Object.keys(EVENT_TYPES)).join(";"),
    alertlevel: (q.alertLevels ?? ["Orange", "Red"]).join(";"),
    fromdate: from,
  });
  if (q.country) params.set("country", q.country);
  // GDACS expects literal ';' separators.
  return `${API}?${params.toString().replace(/%3B/g, ";")}`;
}

const API_TIMEOUT_MS = Number(process.env.GDACS_API_TIMEOUT_MS ?? 12_000);
export const GDACS_RSS = "https://www.gdacs.org/xml/rss.xml";

/**
 * GDACS events, resilient: the SEARCH API is precise but often slow or
 * unresponsive; the RSS feed (latest ~150 events) is fast. Try the API with a
 * short timeout, then fall back to RSS with the same filters applied locally.
 */
export async function fetchGdacsEvents(q: GdacsQuery = {}): Promise<IngestDoc[]> {
  return (await fetchGdacsEventsVia(q)).docs;
}

// Circuit breaker: after an API failure, go straight to RSS for a while.
const BREAKER_MS = 5 * 60_000;
const gb = globalThis as unknown as { __gdacsApiFailedAt?: number };

export async function fetchGdacsEventsVia(q: GdacsQuery = {}): Promise<{ docs: IngestDoc[]; via: "api" | "rss"; apiError?: string }> {
  if (gb.__gdacsApiFailedAt && Date.now() - gb.__gdacsApiFailedAt < BREAKER_MS) {
    return { docs: await fetchGdacsRss(q), via: "rss", apiError: "API skipped (failed recently)" };
  }
  try {
    const docs = await fetchGdacsApi(q);
    gb.__gdacsApiFailedAt = undefined;
    return { docs, via: "api" };
  } catch (e) {
    const apiError = (e as Error).message;
    gb.__gdacsApiFailedAt = Date.now();
    console.warn(`[gdacs] API failed (${apiError}); using RSS`);
    return { docs: await fetchGdacsRss(q), via: "rss", apiError };
  }
}

type RssItem = Record<string, unknown>;
const txt = (v: unknown): string => (v == null ? "" : typeof v === "object" ? String((v as { "#text"?: unknown })["#text"] ?? "") : String(v));
const iso = (v: unknown) => {
  const d = new Date(txt(v));
  return isNaN(+d) ? null : d.toISOString();
};

export async function fetchGdacsRss(q: GdacsQuery = {}): Promise<IngestDoc[]> {
  const { XMLParser } = await import("fast-xml-parser");
  const xml = await (await fetchAllowed(GDACS_RSS)).text();
  const parsed = new XMLParser({ ignoreAttributes: true }).parse(xml);
  const raw = parsed?.rss?.channel?.item ?? [];
  const items: RssItem[] = Array.isArray(raw) ? raw : [raw];

  const since = Date.now() - (q.days ?? 14) * 86_400_000;
  const levels = new Set(q.alertLevels ?? ["Orange", "Red"]);
  const types = new Set<string>(q.eventTypes ?? Object.keys(EVENT_TYPES));

  return items.flatMap((i) => {
    const type = txt(i["gdacs:eventtype"]);
    const level = txt(i["gdacs:alertlevel"]);
    const from = iso(i["gdacs:fromdate"]);
    const modified = iso(i["gdacs:datemodified"]) ?? iso(i.pubDate);
    if (!types.has(type) || !levels.has(level as "Green")) return [];
    if ((from ?? modified) && Date.parse((modified ?? from)!) < since) return [];

    const hazard = EVENT_TYPES[type] ?? type.toLowerCase();
    const eventId = txt(i["gdacs:eventid"]);
    const eventUrl = `https://www.gdacs.org/report.aspx?eventid=${eventId}&eventtype=${type}`;
    const country = txt(i["gdacs:country"]);
    const point = i["geo:Point"] as Record<string, unknown> | undefined;
    const current = txt(i["gdacs:iscurrent"]) === "true";
    const title = txt(i.title);
    const text = [
      `${level} alert: ${title}`,
      `Hazard: ${hazard}`,
      country && `Affected area: ${country}`,
      txt(i["gdacs:severity"]).trim() && `Severity: ${txt(i["gdacs:severity"]).trim()}`,
      txt(i["gdacs:population"]).trim() && `Impact: ${txt(i["gdacs:population"]).trim()}`,
      from && `Started: ${from}${iso(i["gdacs:todate"]) ? `; last update to event: ${iso(i["gdacs:todate"])}` : ""}`,
      point && `Location: lat ${txt(point["geo:lat"])}, lon ${txt(point["geo:long"])}`,
      txt(i.description) && `Summary: ${txt(i.description)}`,
      `Status: ${current ? "current" : "past"} event. Source: GDACS RSS (gdacs.org), modified ${modified ?? "unknown"}.`,
      `GDACS report: ${eventUrl}`,
    ]
      .filter(Boolean)
      .join("\n");
    return [
      {
        source: "gdacs",
        url: eventUrl,
        title: `GDACS ${level} ${hazard} alert — ${country || title.replace(/^(Green|Orange|Red) (notification|alert) for /i, "").split(". ")[0]}`,
        text,
        origin: q.origin ?? "seed",
        hazardType: hazard,
        region: country || null,
        publishedAt: from,
        expiresAt: hoursFromNow(current ? 48 : 12),
      } satisfies IngestDoc,
    ];
  });
}

async function fetchGdacsApi(q: GdacsQuery = {}): Promise<IngestDoc[]> {
  const res = await fetchAllowed(gdacsQueryUrl(q), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const raw = await res.text();
  if (!raw.trim()) return []; // GDACS returns an empty body when nothing matches
  const json = JSON.parse(raw) as { features?: GdacsFeature[] };

  return (json.features ?? []).map(({ properties: p, geometry }) => {
    const hazard = EVENT_TYPES[p.eventtype] ?? p.eventtype.toLowerCase();
    const countries =
      p.affectedcountries?.map((c) => c.countryname).filter(Boolean).join(", ") || p.country || "";
    // One document per event (not per episode), so a newer episode replaces the old one.
    const eventUrl = `https://www.gdacs.org/report.aspx?eventid=${p.eventid}&eventtype=${p.eventtype}`;
    const report = p.url?.report ?? eventUrl;
    const [lon, lat] = geometry?.coordinates ?? [];
    const text = [
      `${p.alertlevel} alert: ${p.name || p.description}`,
      `Hazard: ${hazard}`,
      countries && `Affected area: ${countries}`,
      p.severitydata?.severitytext && `Severity: ${p.severitydata.severitytext}`,
      p.fromdate && `Started: ${p.fromdate}Z${p.todate && p.todate !== p.fromdate ? `; last update to event: ${p.todate}Z` : ""}`,
      lat !== undefined && lon !== undefined && `Location: lat ${lat}, lon ${lon}`,
      p.htmldescription && `Summary: ${p.htmldescription}`,
      `Status: ${p.iscurrent === "true" ? "current" : "past"} event. Source: GDACS (gdacs.org), data modified ${p.datemodified ?? "unknown"}Z.`,
      `GDACS report: ${report}`,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      source: "gdacs",
      url: eventUrl,
      title: `GDACS ${p.alertlevel} ${hazard} alert — ${p.name || countries}`,
      text,
      origin: q.origin ?? "seed",
      hazardType: hazard,
      region: countries || null,
      publishedAt: p.fromdate ? `${p.fromdate}Z` : null,
      // Live alerts go stale quickly; the feed refresh re-ingests current ones.
      expiresAt: hoursFromNow(p.iscurrent === "true" ? 48 : 12),
    } satisfies IngestDoc;
  });
}
