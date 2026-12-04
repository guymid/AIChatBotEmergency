import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import { config } from "@/lib/config";
import type { IngestDoc, Origin } from "@/lib/rag/ingest";
import { fetchAllowed, hoursFromNow, inferHazard } from "./http";

/**
 * ReliefWeb (UN OCHA) — humanitarian reports and disaster pages.
 * The v2 API needs a pre-approved appname (RELIEFWEB_APPNAME); without it we
 * fall back to the public RSS feeds.
 */
export const RELIEFWEB_RSS = {
  updates: "https://reliefweb.int/updates/rss.xml",
  disasters: "https://reliefweb.int/disasters/rss.xml",
} as const;

const REPORT_TTL_HOURS = 24 * 14;

const htmlToText = (html: string) => {
  const $ = cheerio.load(html);
  $("img,script,style").remove();
  $("p,div,li,br").each((_, n) => {
    $(n).prepend("\n");
  });
  return $.root().text().replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
};

type RssItem = {
  title?: string;
  link?: string;
  pubDate?: string;
  description?: string;
  category?: string | string[];
};

// ReliefWeb throttles repeated requests; reuse a feed for a few minutes.
const RSS_CACHE_MS = 10 * 60_000;
const g = globalThis as unknown as { __rwRss?: Map<string, { at: number; xml: string }> };
const rssCache = (g.__rwRss ??= new Map());

async function getRssXml(url: string): Promise<string> {
  const hit = rssCache.get(url);
  if (hit && Date.now() - hit.at < RSS_CACHE_MS) return hit.xml;
  const xml = await (await fetchAllowed(url)).text();
  rssCache.set(url, { at: Date.now(), xml });
  return xml;
}

export async function fetchReliefwebRss(
  feed: keyof typeof RELIEFWEB_RSS = "updates",
  origin: Origin = "seed",
): Promise<IngestDoc[]> {
  const xml = await getRssXml(RELIEFWEB_RSS[feed]);
  const parsed = new XMLParser({ ignoreAttributes: true }).parse(xml);
  const raw = parsed?.rss?.channel?.item ?? [];
  const items: RssItem[] = Array.isArray(raw) ? raw : [raw];

  return items
    .filter((i) => i.title && i.link)
    .map((i) => {
      const body = htmlToText(String(i.description ?? ""));
      const countries = body.match(/Countr(?:y|ies):\s*([^\n]+)/)?.[1]?.trim() ?? null;
      const categories = ([] as string[]).concat(i.category ?? []).join(", ");
      const published = i.pubDate ? new Date(i.pubDate).toISOString() : null;
      const text = [
        String(i.title),
        published && `Published: ${published}`,
        categories && `Tags: ${categories}`,
        body,
        `Source: ReliefWeb (reliefweb.int) — ${i.link}`,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        source: "reliefweb",
        url: String(i.link),
        title: String(i.title),
        text,
        origin,
        hazardType: inferHazard(`${i.title} ${categories}`),
        region: countries,
        publishedAt: published,
        expiresAt: hoursFromNow(feed === "disasters" ? 48 : REPORT_TTL_HOURS),
      } satisfies IngestDoc;
    });
}

type RwReport = {
  fields: {
    title: string;
    url_alias?: string;
    url?: string;
    body?: string;
    date?: { created?: string };
    country?: { name: string }[];
    source?: { shortname?: string; name: string }[];
    disaster_type?: { name: string }[];
  };
};

/** ReliefWeb API v2 (only when RELIEFWEB_APPNAME is set). */
export async function fetchReliefwebApi(opts: {
  query?: string;
  country?: string;
  limit?: number;
  origin?: Origin;
}): Promise<IngestDoc[]> {
  const appname = config.reliefwebAppname();
  if (!appname) throw new Error("RELIEFWEB_APPNAME is not set (ReliefWeb API v2 requires an approved appname)");
  const body: Record<string, unknown> = {
    limit: opts.limit ?? 20,
    preset: "latest",
    profile: "full",
    fields: { include: ["title", "body", "url_alias", "date.created", "country.name", "source.name", "disaster_type.name"] },
  };
  if (opts.query) body.query = { value: opts.query, operator: "AND" };
  if (opts.country) body.filter = { field: "country.name", value: opts.country };

  const res = await fetchAllowed(`https://api.reliefweb.int/v2/reports?appname=${encodeURIComponent(appname)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { data?: RwReport[] };
  return (json.data ?? []).map(({ fields: f }) => {
    const url = f.url_alias ?? f.url ?? "https://reliefweb.int";
    const countries = f.country?.map((c) => c.name).join(", ") ?? null;
    const types = f.disaster_type?.map((d) => d.name).join(", ") ?? "";
    return {
      source: "reliefweb",
      url,
      title: f.title,
      text: [
        f.title,
        f.date?.created && `Published: ${f.date.created}`,
        countries && `Countries: ${countries}`,
        f.source?.length && `Source: ${f.source.map((s) => s.name).join(", ")}`,
        types && `Disaster type: ${types}`,
        f.body ?? "",
        `Source: ReliefWeb — ${url}`,
      ]
        .filter(Boolean)
        .join("\n"),
      origin: opts.origin ?? "seed",
      hazardType: inferHazard(`${types} ${f.title}`),
      region: countries,
      publishedAt: f.date?.created ?? null,
      expiresAt: hoursFromNow(REPORT_TTL_HOURS),
    } satisfies IngestDoc;
  });
}

/** Latest ReliefWeb items: API if configured, RSS otherwise. */
export async function fetchReliefwebLatest(origin: Origin = "seed"): Promise<{ docs: IngestDoc[]; via: string }> {
  if (config.reliefwebAppname()) {
    return { docs: await fetchReliefwebApi({ limit: 40, origin }), via: "api-v2" };
  }
  // ReliefWeb intermittently answers 406 (throttling); keep whichever feed succeeded.
  const feeds = ["disasters", "updates"] as const;
  const results = await Promise.allSettled(feeds.map((f) => fetchReliefwebRss(f, origin)));
  const docs = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  const failed = feeds.filter((_, i) => results[i].status === "rejected");
  if (failed.length === feeds.length) {
    throw (results[0] as PromiseRejectedResult).reason;
  }
  return { docs, via: failed.length ? `rss (failed: ${failed.join(", ")})` : "rss" };
}
