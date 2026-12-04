import { config } from "@/lib/config";
import { getDb, nowIso } from "@/lib/db";

/**
 * Allow-list of hosts the app may ingest from. Anything written into the
 * knowledge base must come from here (poisoning guard).
 */
export const ALLOWED_HOSTS = [
  "ready.gov",
  "who.int",
  "gdacs.org",
  "reliefweb.int",
] as const;

export function isAllowedUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

export async function fetchAllowed(url: string, init: RequestInit = {}): Promise<Response> {
  if (!isAllowedUrl(url)) throw new Error(`URL not on the source allow-list: ${url}`);
  const res = await fetch(url, {
    ...init,
    headers: { "User-Agent": config.userAgent, ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(30_000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res;
}

export function recordSourceFetch(s: {
  id: string;
  name: string;
  kind: "feed" | "guide";
  url: string;
  status: string;
  itemCount: number;
}) {
  getDb()
    .prepare(
      `INSERT INTO sources (id, name, kind, url, last_fetched_at, last_status, item_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, url=excluded.url,
         last_fetched_at=excluded.last_fetched_at, last_status=excluded.last_status, item_count=excluded.item_count`,
    )
    .run(s.id, s.name, s.kind, s.url, nowIso(), s.status, s.itemCount);
}

const HAZARD_WORDS: [RegExp, string][] = [
  [/earthquake|seismic|quake/i, "earthquake"],
  [/tsunami/i, "tsunami"],
  [/cyclone|hurricane|typhoon|tropical storm/i, "cyclone"],
  [/flood|flash flood/i, "flood"],
  [/wildfire|forest fire|bushfire/i, "wildfire"],
  [/volcan|eruption/i, "volcano"],
  [/drought/i, "drought"],
  [/heat ?wave|extreme heat/i, "heat"],
  [/tornado/i, "tornado"],
  [/landslide|mudslide|debris flow/i, "landslide"],
  [/winter storm|blizzard|cold wave|snow/i, "winter-storm"],
  [/cholera|epidemic|outbreak|disease/i, "epidemic"],
];

export function inferHazard(text: string): string | null {
  for (const [re, h] of HAZARD_WORDS) if (re.test(text)) return h;
  return null;
}

export const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
