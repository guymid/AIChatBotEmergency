import { z } from "zod";
import type { IngestDoc } from "@/lib/rag/ingest";
import { hybridSearch } from "@/lib/rag/search";
import { fetchGdacsEventsVia } from "@/lib/sources/gdacs";
import { fetchReliefwebApi, fetchReliefwebRss, RELIEFWEB_RSS } from "@/lib/sources/reliefweb";
import { fetchGuide } from "@/lib/sources/guides";
import { inferHazard, isAllowedUrl, hoursFromNow } from "@/lib/sources/http";
import { config } from "@/lib/config";

/**
 * Tools for the research agent. Each returns documents ("findings") that can
 * be cited in the answer and auto-ingested into the knowledge base.
 * Only allow-listed sources are reachable (poisoning guard).
 */
export type ToolResult = { docs: IngestDoc[]; note?: string };

export type ResearchTool<A extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  description: string;
  args: A;
  /** Example args shown to the model. */
  example: z.input<A>;
  run: (args: z.output<A>) => Promise<ToolResult>;
};

/** Keeps each tool's args typed from its zod schema. */
function defineTool<A extends z.ZodTypeAny>(t: ResearchTool<A>): ResearchTool {
  return t as unknown as ResearchTool;
}

type GdacsType = "EQ" | "TC" | "FL" | "VO" | "DR" | "WF";
const HAZARD_TO_GDACS: Record<string, GdacsType> = {
  earthquake: "EQ",
  cyclone: "TC",
  hurricane: "TC",
  typhoon: "TC",
  flood: "FL",
  volcano: "VO",
  drought: "DR",
  wildfire: "WF",
};

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N} ]/gu, "");

function matchesPlace(doc: IngestDoc, place: string): boolean {
  const p = norm(place);
  return norm(`${doc.region ?? ""} ${doc.title}`).includes(p);
}

const gdacsEvents = defineTool({
  name: "gdacs_events",
  description:
    "Current and recent disaster alerts worldwide from GDACS (earthquakes, tropical cyclones, floods, volcanoes, droughts, wildfires), with alert level (Green/Orange/Red), severity, affected countries and dates. Use for 'is anything happening now' questions.",
  args: z.object({
    hazard: z.string().nullish().describe("earthquake | cyclone | flood | volcano | drought | wildfire, or omit for all"),
    country: z.string().nullish().describe("country/region name to filter by, e.g. 'Philippines'"),
    days: z.coerce.number().int().min(1).max(90).catch(14).default(14),
    min_alert: z.enum(["Green", "Orange", "Red"]).catch("Green").default("Green"),
  }),
  example: { hazard: "flood", country: "Indonesia", days: 14, min_alert: "Green" },
  async run(a) {
    const type = a.hazard ? HAZARD_TO_GDACS[a.hazard.toLowerCase()] : undefined;
    const levels = a.min_alert === "Red" ? ["Red"] : a.min_alert === "Orange" ? ["Orange", "Red"] : ["Green", "Orange", "Red"];
    const res = await fetchGdacsEventsVia({
      days: a.days,
      alertLevels: levels as ("Green" | "Orange" | "Red")[],
      eventTypes: type ? [type] : undefined,
      origin: "auto-research",
    });
    let docs = res.docs;
    // GDACS's own country filter is unreliable; filter client-side.
    const total = docs.length;
    if (a.country) docs = docs.filter((d) => matchesPlace(d, a.country!));
    // Most severe and most recent first.
    const rank = (d: IngestDoc) => (d.title.includes(" Red ") ? 0 : d.title.includes(" Orange ") ? 1 : 2);
    docs.sort((x, y) => rank(x) - rank(y) || (y.publishedAt ?? "").localeCompare(x.publishedAt ?? ""));
    return {
      docs: docs.slice(0, 8),
      note: `via ${res.via === "api" ? "GDACS API" : "GDACS RSS (API unavailable; latest ~150 events only)"}: ${total} events matched type/level/date${a.country ? `, ${docs.length} in “${a.country}”` : ""}`,
    };
  },
});

const reliefwebReports = defineTool({
  name: "reliefweb_reports",
  description:
    "Humanitarian situation reports, flash updates and disaster pages from ReliefWeb (UN OCHA): impacts, response, displacement, aid. Use for details on a specific disaster or country.",
  args: z.object({
    query: z.string().min(2).describe("keywords, e.g. 'cyclone Mozambique' or 'cholera Sudan'"),
    country: z.string().nullish(),
  }),
  example: { query: "flood Pakistan", country: "Pakistan" },
  async run(a) {
    if (config.reliefwebAppname()) {
      const docs = await fetchReliefwebApi({ query: a.query, country: a.country ?? undefined, limit: 8, origin: "auto-research" });
      return { docs, note: `ReliefWeb API: ${docs.length} reports` };
    }
    // Without an API appname: latest RSS items, filtered by keyword.
    const feeds = await Promise.allSettled([fetchReliefwebRss("disasters", "auto-research"), fetchReliefwebRss("updates", "auto-research")]);
    const all = feeds.flatMap((f) => (f.status === "fulfilled" ? f.value : []));
    const failed = feeds.filter((f) => f.status === "rejected").length;
    if (!all.length && failed) throw new Error("ReliefWeb RSS unavailable (throttled or down)");
    const terms = norm(`${a.query} ${a.country ?? ""}`).split(/\s+/).filter((t) => t.length > 2);
    const scored = all
      .map((d) => {
        const hay = norm(`${d.title} ${d.region ?? ""} ${d.text.slice(0, 1500)}`);
        return { d, score: terms.filter((t) => hay.includes(t)).length };
      })
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score);
    return {
      docs: scored.slice(0, 6).map((x) => x.d),
      note: `ReliefWeb RSS (latest ${all.length} items${failed ? `, ${failed} feed failed` : ""}); ${scored.length} matched. Set RELIEFWEB_APPNAME for full search.`,
    };
  },
});

const fetchPage = defineTool({
  name: "fetch_page",
  description: `Read a web page from an allow-listed official source (${["ready.gov", "who.int", "gdacs.org", "reliefweb.int"].join(", ")}), e.g. a URL found in an earlier result.`,
  args: z.object({ url: z.string().url() }),
  example: { url: "https://www.ready.gov/floods" },
  async run(a) {
    if (!isAllowedUrl(a.url)) throw new Error(`not an allow-listed source: ${a.url}`);
    const doc = await fetchGuide({ url: a.url, hazard: null });
    if (doc.text.length < 200) throw new Error("page had no readable text (it may need JavaScript)");
    const live = /gdacs\.org|reliefweb\.int\/(report|disaster)/.test(a.url);
    return {
      docs: [
        {
          ...doc,
          origin: "auto-research",
          hazardType: inferHazard(`${doc.title} ${doc.text.slice(0, 500)}`),
          expiresAt: live ? hoursFromNow(24 * 7) : null,
        },
      ],
    };
  },
});

const searchKb = defineTool({
  name: "search_knowledge_base",
  description:
    "Search the assistant's existing knowledge base (preparedness guides + previously ingested alerts/reports) with different wording. Cheap; try this first if the original search may have used poor terms.",
  args: z.object({ query: z.string().min(2) }),
  example: { query: "volcanic ash health protection" },
  async run(a) {
    const r = await hybridSearch(a.query, { k: 4 });
    return {
      docs: r.hits.map((h) => ({
        source: h.source,
        url: h.url,
        title: h.title,
        text: h.content,
        origin: h.origin as IngestDoc["origin"],
        hazardType: h.hazardType,
        region: h.region,
        publishedAt: h.publishedAt,
        expiresAt: h.expiresAt,
      })),
      note: "already in the knowledge base (not re-ingested)",
    };
  },
});

export const RESEARCH_TOOLS: ResearchTool[] = [searchKb, gdacsEvents, reliefwebReports, fetchPage];
export const toolByName = new Map(RESEARCH_TOOLS.map((t) => [t.name, t]));
export { RELIEFWEB_RSS };
